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
} from "@mailkube/mailkube-node";
import { err, ok, Result } from "neverthrow";

import config from "../config";
import { MESSAGE_METADATA_FIELDS } from "../constants";
import logger from "../logger";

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
