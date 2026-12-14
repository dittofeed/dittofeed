import {
  ConflictError,
  ConnectionError,
  parseEvent,
  RateLimitError,
  ServerError,
  sign,
  type Tag,
} from "@mailkube/mailkube-node";
import { randomUUID } from "crypto";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { Result } from "neverthrow";

import { submitBatch } from "../../test/testEvents";
import { EventType, InternalEventType, Workspace } from "../types";
import { findManyEventsWithCount } from "../userEvents";
import { createWorkspace } from "../workspaces";
import {
  fromMailkubeTags,
  MailkubeRequiredData,
  sendMail,
  submitMailkubeEvents,
  toMailkubeIdempotencyKey,
  toMailkubeTags,
  verifyMailkubeEvent,
} from "./mailkube";

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function unwrapErr<T, E>(result: Result<T, E>): E {
  if (result.isOk()) {
    throw new Error("Expected an error result");
  }
  return result.error;
}

type FetchSpy = jest.SpyInstance<
  ReturnType<typeof fetch>,
  Parameters<typeof fetch>
>;

function requestOf(fetchSpy: FetchSpy): {
  url: string;
  method: string | undefined;
  headers: Headers;
  body: unknown;
} {
  const [url, init] = fetchSpy.mock.calls[0] ?? [];
  return {
    url: String(url),
    method: init?.method,
    headers: new Headers(init?.headers),
    body: JSON.parse(String(init?.body)),
  };
}

const mailData: MailkubeRequiredData = {
  from: "Support <support@example.com>",
  to: "user@example.com",
  subject: "Hello",
  html: "<p>Hello</p>",
  replyTo: "reply@example.com",
  cc: ["cc@example.com"],
  bcc: ["bcc@example.com"],
  headers: { "List-Unsubscribe": "<https://example.com/unsubscribe>" },
  attachments: [
    {
      filename: "test.txt",
      content: "SGVsbG8gV29ybGQ=",
      contentType: "text/plain",
    },
  ],
  tags: [{ name: "runId", value: "run-id-1" }],
};

describe("mailkube", () => {
  let fetchSpy: FetchSpy;

  beforeEach(() => {
    fetchSpy = jest.spyOn(global, "fetch");
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  describe("sendMail", () => {
    describe("when the API accepts the send", () => {
      it("posts the message and returns the email id", async () => {
        const id = randomUUID();
        const idempotencyKey = randomUUID();
        fetchSpy.mockResolvedValue(
          jsonResponse(200, { id, message_id: "<abc@example.com>" }),
        );

        const result = await sendMail({
          apiKey: "mk_test",
          mailData: { ...mailData, idempotencyKey },
        });

        expect(unwrap(result)).toEqual({ id });
        const request = requestOf(fetchSpy);
        expect(request.url).toBe("https://api.mailkube.com/mta/v1/emails");
        expect(request.method).toBe("POST");
        expect(request.headers.get("Authorization")).toBe("Bearer mk_test");
        expect(request.headers.get("User-Agent")).toMatch(
          /^mailkube-node\/\S+ dittofeed(\/\S+)?$/,
        );
        expect(request.headers.get("Idempotency-Key")).toBe(idempotencyKey);
        expect(request.body).toEqual({
          from: "Support <support@example.com>",
          to: "user@example.com",
          subject: "Hello",
          html: "<p>Hello</p>",
          reply_to: "reply@example.com",
          cc: ["cc@example.com"],
          bcc: ["bcc@example.com"],
          headers: {
            "List-Unsubscribe": "<https://example.com/unsubscribe>",
          },
          attachments: [
            {
              filename: "test.txt",
              content: "SGVsbG8gV29ybGQ=",
              content_type: "text/plain",
            },
          ],
          tags: [{ name: "runId", value: "run-id-1" }],
        });
      });

      it("sends no Idempotency-Key without a key", async () => {
        fetchSpy.mockResolvedValue(jsonResponse(200, { id: randomUUID() }));

        await sendMail({ apiKey: "mk_test", mailData });

        expect(requestOf(fetchSpy).headers.has("Idempotency-Key")).toBe(false);
      });
    });

    describe("when the API refuses the send", () => {
      it.each([
        [422, "validation_error", "The from address is invalid."],
        [403, "invalid_api_key", "The API key is invalid."],
      ])(
        "returns the %s error name as a failure",
        async (status, name, message) => {
          fetchSpy.mockResolvedValue(
            jsonResponse(status, { name, message, statusCode: status }),
          );

          const result = await sendMail({ apiKey: "mk_test", mailData });

          expect(unwrapErr(result)).toEqual({ name, message });
        },
      );

      it("names an error without an envelope after its status", async () => {
        fetchSpy.mockResolvedValue(
          new Response("<html>Request Entity Too Large</html>", {
            status: 413,
          }),
        );

        const result = await sendMail({ apiKey: "mk_test", mailData });

        expect(unwrapErr(result).name).toBe("http_413");
      });

      it("returns a malformed API key as a failure", async () => {
        const result = await sendMail({ apiKey: "mk_te\nst", mailData });

        expect(unwrapErr(result).name).toBe("MailkubeError");
        expect(fetchSpy).not.toHaveBeenCalled();
      });
    });

    describe("when the send can succeed on a retry", () => {
      it.each([
        [
          "a rate limit",
          () =>
            jsonResponse(
              429,
              {
                name: "rate_limit_exceeded",
                message: "Too many requests.",
                statusCode: 429,
              },
              { "retry-after": "1" },
            ),
          RateLimitError,
        ],
        [
          "a server error",
          () =>
            jsonResponse(500, {
              name: "application_error",
              message: "Internal error.",
              statusCode: 500,
            }),
          ServerError,
        ],
        [
          "an in-flight idempotent request",
          () =>
            jsonResponse(409, {
              name: "concurrent_idempotent_requests",
              message: "A request with this key is in progress.",
              statusCode: 409,
            }),
          ConflictError,
        ],
      ])("throws on %s", async (_label, response, errorClass) => {
        fetchSpy.mockResolvedValue(response());

        await expect(
          sendMail({
            apiKey: "mk_test",
            mailData: { ...mailData, idempotencyKey: randomUUID() },
          }),
        ).rejects.toBeInstanceOf(errorClass);
      });

      it("throws on a network failure", async () => {
        fetchSpy.mockRejectedValue(new TypeError("fetch failed"));

        await expect(
          sendMail({ apiKey: "mk_test", mailData }),
        ).rejects.toBeInstanceOf(ConnectionError);
      });
    });

    describe("when a retry repeats an accepted send", () => {
      it("returns a replayed send as sent", async () => {
        const id = randomUUID();
        fetchSpy.mockResolvedValue(
          jsonResponse(200, { id }, { "Idempotent-Replayed": "true" }),
        );

        const result = await sendMail({
          apiKey: "mk_test",
          mailData: { ...mailData, idempotencyKey: randomUUID() },
        });

        expect(unwrap(result)).toEqual({ id });
      });

      it("returns a key conflict as sent", async () => {
        fetchSpy.mockResolvedValue(
          jsonResponse(409, {
            name: "invalid_idempotent_request",
            message: "This key was used with a different request.",
            statusCode: 409,
          }),
        );

        const result = await sendMail({
          apiKey: "mk_test",
          mailData: { ...mailData, idempotencyKey: randomUUID() },
        });

        expect(unwrap(result)).toEqual({});
      });
    });
  });

  describe("toMailkubeTags", () => {
    const workspaceId = randomUUID();
    const messageId = randomUUID();
    const tags = {
      workspaceId,
      messageId,
      runId: "run-id-1",
      userId: "user-1",
      channel: "Email",
      triggeringMessageId: randomUUID(),
      journeyId: "user@example.com",
      nodeId: "n".repeat(33),
      broadcastId: randomUUID().toUpperCase(),
      templateId: "0123456789abcdef0123456789abcdef",
    };

    it("keeps only the metadata fields that fit a tag", () => {
      expect(toMailkubeTags(tags)).toEqual([
        { name: "workspaceId", value: workspaceId.replace(/-/g, "") },
        { name: "runId", value: "run-id-1" },
        { name: "messageId", value: messageId.replace(/-/g, "") },
      ]);
    });

    it("round trips the kept fields", () => {
      expect(fromMailkubeTags(toMailkubeTags(tags))).toEqual({
        workspaceId,
        runId: "run-id-1",
        messageId,
      });
    });
  });

  describe("toMailkubeIdempotencyKey", () => {
    it("keeps a message id", () => {
      const messageId = randomUUID();
      expect(toMailkubeIdempotencyKey(messageId)).toBe(messageId);
    });

    it.each([
      ["missing", undefined],
      ["with a line break", "message\nid"],
      ["not ASCII", "message-id-é"],
      ["longer than 256 characters", "m".repeat(257)],
    ])("drops a message id %s", (_label, messageId) => {
      expect(toMailkubeIdempotencyKey(messageId)).toBeUndefined();
    });
  });

  describe("verifyMailkubeEvent", () => {
    const webhookKey = "a".repeat(64);
    const rawBody = JSON.stringify({
      type: "domain.status",
      created_at: "2026-06-30T12:00:00.123456+00:00",
      data: {
        domain: "example.com",
        status: "ACTIVE",
        onboarding_state: "COMPLETED",
        previous: { status: "PENDING", onboarding_state: "DNS" },
      },
    });

    async function headersFor(
      body: string,
      secret: string,
      timestamp = new Date().toISOString(),
    ) {
      const id = randomUUID();
      return {
        "x-webhook-id": id,
        "x-webhook-ts": timestamp,
        "x-webhook-sig": await sign(id, timestamp, body, secret),
      };
    }

    it("returns the event of a signed body", async () => {
      const result = await verifyMailkubeEvent({
        rawBody,
        headers: await headersFor(rawBody, webhookKey),
        webhookKey,
      });

      expect(unwrap(result).type).toBe("domain.status");
    });

    it.each([
      ["a wrong secret", () => headersFor(rawBody, "b".repeat(64)), rawBody],
      [
        "a changed body",
        () => headersFor(rawBody, webhookKey),
        rawBody.replace("ACTIVE", "FAILED"),
      ],
      [
        "a stale timestamp",
        () =>
          headersFor(
            rawBody,
            webhookKey,
            new Date(Date.now() - 600_000).toISOString(),
          ),
        rawBody,
      ],
    ])("refuses %s", async (_label, headers, body) => {
      const result = await verifyMailkubeEvent({
        rawBody: body,
        headers: await headers(),
        webhookKey,
      });

      expect(result.isErr()).toBe(true);
    });
  });

  describe("submitMailkubeEvents", () => {
    let workspace: Workspace;
    let messageId: string;
    let journeyId: string;
    let templateId: string;
    let emailId: string;
    let tags: Tag[];

    beforeEach(async () => {
      workspace = await createWorkspace({
        id: randomUUID(),
        name: `workspace-${randomUUID()}`,
        updatedAt: new Date(),
        createdAt: new Date(),
      }).then(unwrap);
      messageId = randomUUID();
      journeyId = randomUUID();
      templateId = randomUUID();
      emailId = randomUUID();
      tags = toMailkubeTags({
        workspaceId: workspace.id,
        messageId,
        journeyId,
        templateId,
        userId: "user@example.com",
      });
    });

    function wireEvent(
      type: string,
      detail: Record<string, unknown>,
      overrides: { to?: string[]; tags?: Tag[] } = {},
    ) {
      return {
        type,
        created_at: "2026-06-30T12:00:00.123456+00:00",
        data: {
          email_id: emailId,
          from: "Support <support@example.com>",
          to: overrides.to ?? ["user@example.com"],
          subject: "Hello",
          domain: "example.com",
          tags: overrides.tags ?? tags,
          ...detail,
        },
      };
    }

    const timestamp = "2026-06-30T12:00:01.000Z";
    const delivery = { recipient: "user@example.com", timestamp };
    const failure = { ...delivery, code: 550, reason: "5.1.1 user unknown" };

    function receive(...payloads: unknown[]) {
      return submitMailkubeEvents({
        workspaceId: workspace.id,
        events: payloads.map((p) => parseEvent(JSON.stringify(p))),
      });
    }

    async function recorded() {
      const { events } = await findManyEventsWithCount({
        workspaceId: workspace.id,
      });
      const sent: string = InternalEventType.MessageSent;
      return events.filter((e) => e.event !== sent);
    }

    describe("when the message was sent to a known user", () => {
      beforeEach(async () => {
        await submitBatch({
          workspaceId: workspace.id,
          now: Date.now(),
          data: [
            {
              type: EventType.Track,
              event: InternalEventType.MessageSent,
              messageId,
              userId: "user@example.com",
              offsetMs: 0,
            },
          ],
        });
      });

      it("records each mapped event for the user", async () => {
        await receive(
          wireEvent("email.delivered", { delivery }),
          wireEvent("email.bounced", { bounce: failure }),
          wireEvent("email.complained", {
            complaint: {
              recipient: "user@example.com",
              timestamp,
              feedback_type: "abuse",
              provider: "example.net",
            },
          }),
          wireEvent("email.suppressed", {
            suppression: { recipients: ["USER@example.com"], timestamp },
          }),
          wireEvent("email.opened", { open: { timestamp } }),
          wireEvent("email.clicked", {
            click: { link: "https://example.com", timestamp },
          }),
        );

        const events = await recorded();
        expect(events.map((e) => e.event).sort()).toEqual(
          [
            InternalEventType.EmailDelivered,
            InternalEventType.EmailBounced,
            InternalEventType.EmailMarkedSpam,
            InternalEventType.EmailDropped,
            InternalEventType.EmailOpened,
            InternalEventType.EmailClicked,
          ].sort(),
        );
        for (const event of events) {
          expect(event.user_id).toBe("user@example.com");
          const properties: unknown = JSON.parse(event.properties);
          expect(properties).toEqual({
            email: "user@example.com",
            workspaceId: workspace.id,
            messageId,
            journeyId,
            templateId,
          });
        }
      });

      it.each([
        [
          "a delayed delivery",
          () => wireEvent("email.delivery_delayed", { delay: failure }),
        ],
        ["a send handoff", () => wireEvent("email.sent", { sent: delivery })],
        ["an unknown event", () => wireEvent("email.future", {})],
        [
          "an event without tags",
          () => wireEvent("email.delivered", { delivery }, { tags: [] }),
        ],
        [
          "an event for an unknown message",
          () =>
            wireEvent(
              "email.delivered",
              { delivery },
              {
                tags: toMailkubeTags({
                  workspaceId: workspace.id,
                  messageId: randomUUID(),
                }),
              },
            ),
        ],
        [
          "a bounce for a cc address",
          () =>
            wireEvent(
              "email.bounced",
              { bounce: { ...failure, recipient: "cc@example.com" } },
              { to: ["user@example.com", "cc@example.com"] },
            ),
        ],
        [
          "a delivery without recipients",
          () => wireEvent("email.delivered", { delivery }, { to: [] }),
        ],
      ])("records nothing for %s", async (_label, payload) => {
        await receive(payload());

        expect(await recorded()).toEqual([]);
      });
    });

    describe("when the message was sent to an anonymous user", () => {
      beforeEach(async () => {
        await submitBatch({
          workspaceId: workspace.id,
          now: Date.now(),
          data: [
            {
              type: EventType.Track,
              event: InternalEventType.MessageSent,
              messageId,
              anonymousId: "anonymous-1",
              offsetMs: 0,
            },
          ],
        });
      });

      it("records the event for the anonymous id", async () => {
        await receive(wireEvent("email.delivered", { delivery }));

        const events = await recorded();
        expect(events).toHaveLength(1);
        expect(events[0]?.event).toBe(InternalEventType.EmailDelivered);
        expect(events[0]?.anonymous_id).toBe("anonymous-1");
      });
    });
  });
});
