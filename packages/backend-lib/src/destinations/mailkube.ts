import {
  ApiError,
  ConflictError,
  ConnectionError,
  ErrorName,
  Mailkube,
  MailkubeError,
  RateLimitError,
  type SendEmailParams,
  ServerError,
  type Tag,
  verify,
  type WebhookEvent,
} from "@mailkube/mailkube-node";
import { SourceType } from "isomorphic-lib/src/constants";
import { err, ok, Result } from "neverthrow";
import * as R from "remeda";
import { v5 as uuidv5 } from "uuid";

import { submitBatch } from "../apps/batch";
import config from "../config";
import { MESSAGE_METADATA_FIELDS } from "../constants";
import logger from "../logger";
import {
  BatchAppData,
  BatchTrackData,
  EmailProviderType,
  EventType,
  InternalEventType,
} from "../types";
import { findUserByMessageId } from "../userEvents";

export type MailkubeRequiredData = Omit<SendEmailParams, "signal">;

export interface MailkubeSendError {
  name: string;
  message: string;
}

export interface MailkubeSendResult {
  // Absent when a retry finds the send already accepted.
  id?: string;
}

// Mailkube tag values allow [A-Za-z0-9_-] and 32 characters, and must not
// carry personal data, so userId stays out: the webhook finds the user from
// the message instead.
const TAG_FIELDS = MESSAGE_METADATA_FIELDS.filter((f) => f !== "userId");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COMPACT_UUID = /^[0-9a-f]{32}$/;
const TAG_VALUE = /^[A-Za-z0-9_-]{1,32}$/;
// An Idempotency-Key is a header value of at most 256 characters.
const IDEMPOTENCY_KEY = /^[\x20-\x7e]{1,256}$/;

export function toMailkubeTags(tags: Record<string, string>): Tag[] {
  return TAG_FIELDS.flatMap((name) => {
    const value = tags[name];
    if (value === undefined) {
      return [];
    }
    if (UUID.test(value)) {
      return { name, value: value.replace(/-/g, "") };
    }
    // A 32 hex digit value would decode as a UUID, so it is dropped.
    return TAG_VALUE.test(value) && !COMPACT_UUID.test(value)
      ? { name, value }
      : [];
  });
}

export function fromMailkubeTags(tags: Tag[] = []): Record<string, string> {
  const result: Record<string, string> = {};
  for (const { name, value } of tags) {
    result[name] = COMPACT_UUID.test(value)
      ? [
          value.slice(0, 8),
          value.slice(8, 12),
          value.slice(12, 16),
          value.slice(16, 20),
          value.slice(20),
        ].join("-")
      : value;
  }
  return result;
}

export function toMailkubeIdempotencyKey(
  messageId: string | undefined,
): string | undefined {
  return messageId && IDEMPOTENCY_KEY.test(messageId) ? messageId : undefined;
}

export async function sendMail({
  apiKey,
  mailData,
}: {
  apiKey: string;
  mailData: MailkubeRequiredData;
}): Promise<Result<MailkubeSendResult, MailkubeSendError>> {
  const { appVersion } = config();
  try {
    const client = new Mailkube({
      apiKey,
      userAgentSuffix: appVersion ? `dittofeed/${appVersion}` : "dittofeed",
    });
    const email = await client.emails.send(mailData);
    return ok({ id: email.id });
  } catch (e) {
    // Mailkube keeps a key only for an accepted send, so this conflict means
    // an earlier attempt of this message already went out.
    if (
      e instanceof ConflictError &&
      e.errorName === ErrorName.InvalidIdempotentRequest
    ) {
      logger().info(
        { idempotencyKey: mailData.idempotencyKey, requestId: e.requestId },
        "Mailkube send already accepted",
      );
      return ok({});
    }
    // Thrown so the activity retries: a throttled, failed, unreached or
    // still in-flight send can succeed later.
    if (
      e instanceof RateLimitError ||
      e instanceof ServerError ||
      e instanceof ConnectionError ||
      (e instanceof ConflictError &&
        e.errorName === ErrorName.ConcurrentIdempotentRequests)
    ) {
      logger().info(
        {
          err: e,
          idempotencyKey: mailData.idempotencyKey,
          from: mailData.from,
        },
        "Retryable error sending Mailkube email",
      );
      throw e;
    }
    if (e instanceof ApiError) {
      const name = e.errorName || `http_${e.statusCode}`;
      logger().error(
        {
          errorName: name,
          statusCode: e.statusCode,
          requestId: e.requestId,
          from: mailData.from,
          subject: mailData.subject,
        },
        "Mailkube API returned an error",
      );
      return err({ name, message: e.message });
    }
    if (e instanceof MailkubeError) {
      return err({ name: e.name, message: e.message });
    }
    throw e;
  }
}

export interface MailkubeWebhookHeaders {
  "x-webhook-id": string;
  "x-webhook-ts": string;
  "x-webhook-sig": string;
}

export async function verifyMailkubeEvent({
  rawBody,
  headers,
  webhookKey,
}: {
  rawBody: string;
  headers: MailkubeWebhookHeaders;
  webhookKey: string;
}): Promise<Result<WebhookEvent, Error>> {
  try {
    return ok(await verify(rawBody, { ...headers }, webhookKey));
  } catch (e) {
    return err(e instanceof Error ? e : new Error(String(e)));
  }
}

export async function mailkubeEventToDF({
  workspaceId,
  event,
}: {
  workspaceId: string;
  event: WebhookEvent;
}): Promise<Result<BatchTrackData, Error>> {
  let eventName: InternalEventType;
  let timestamp: string;
  // Delivery outcomes are per recipient; null for opens and clicks.
  let recipients: string[] | null;

  switch (event.type) {
    case "email.delivered":
      eventName = InternalEventType.EmailDelivered;
      timestamp = event.data.delivery.timestamp;
      recipients = [event.data.delivery.recipient];
      break;
    case "email.bounced":
      eventName = InternalEventType.EmailBounced;
      timestamp = event.data.bounce.timestamp;
      recipients = [event.data.bounce.recipient];
      break;
    case "email.complained":
      eventName = InternalEventType.EmailMarkedSpam;
      timestamp = event.data.complaint.timestamp;
      recipients = [event.data.complaint.recipient];
      break;
    case "email.suppressed":
      eventName = InternalEventType.EmailDropped;
      timestamp = event.data.suppression.timestamp;
      recipients = event.data.suppression.recipients;
      break;
    case "email.opened":
      eventName = InternalEventType.EmailOpened;
      timestamp = event.data.open.timestamp;
      recipients = null;
      break;
    case "email.clicked":
      eventName = InternalEventType.EmailClicked;
      timestamp = event.data.click.timestamp;
      recipients = null;
      break;
    default:
      return err(
        new Error(
          `Unhandled Mailkube event type: ${
            event.type === "unknown" ? event.eventType : event.type
          }`,
        ),
      );
  }

  const { data } = event;
  const email = data.to[0];
  // An outcome for a cc or bcc address is not the user's.
  if (
    recipients &&
    !recipients.some((r) => r.toLowerCase() === email?.toLowerCase())
  ) {
    return err(new Error("Mailkube event is not for the primary recipient."));
  }

  const tags = fromMailkubeTags(data.tags);
  const { messageId } = tags;
  if (!messageId) {
    return err(new Error("Missing messageId tag on Mailkube event."));
  }
  const user = await findUserByMessageId({ messageId, workspaceId });
  if (!user) {
    return err(new Error("No user found for Mailkube event's message."));
  }

  const properties: Record<string, string> = R.pick(
    tags,
    MESSAGE_METADATA_FIELDS,
  );
  if (email) {
    properties.email = email;
  }
  return ok({
    ...user,
    type: EventType.Track,
    event: eventName,
    messageId: uuidv5(`${event.type}:${data.emailId}`, workspaceId),
    timestamp: new Date(timestamp).toISOString(),
    properties,
  });
}

export async function submitMailkubeEvents({
  workspaceId,
  events,
}: {
  workspaceId: string;
  events: WebhookEvent[];
}) {
  const results = await Promise.all(
    events.map((event) => mailkubeEventToDF({ workspaceId, event })),
  );
  const data: BatchAppData = {
    context: {
      source: SourceType.Webhook,
      provider: EmailProviderType.Mailkube,
    },
    batch: results.flatMap((result) =>
      result
        .mapErr((error) => {
          logger().info(
            { err: error, workspaceId },
            "Skipped Mailkube webhook event.",
          );
          return error;
        })
        .unwrapOr([]),
    ),
  };
  await submitBatch({
    workspaceId,
    data,
  });
}
