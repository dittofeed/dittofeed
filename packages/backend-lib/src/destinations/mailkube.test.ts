import {
  ConflictError,
  ConnectionError,
  RateLimitError,
  ServerError,
} from "@mailkube/mailkube-node";
import { randomUUID } from "crypto";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { Result } from "neverthrow";

import {
  fromMailkubeTags,
  MailkubeRequiredData,
  sendMail,
  toMailkubeIdempotencyKey,
  toMailkubeTags,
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
});
