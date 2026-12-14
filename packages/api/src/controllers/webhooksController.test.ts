import { submitBatch } from "backend-lib/src/apps/batch";
import { upsertEmailProvider } from "backend-lib/src/messaging/email";
import {
  EmailProviderType,
  EventType,
  InternalEventType,
  Workspace,
} from "backend-lib/src/types";
import { findManyEventsWithCount } from "backend-lib/src/userEvents";
import { createWorkspace } from "backend-lib/src/workspaces";
import { createHmac, randomUUID } from "crypto";
import fastify, { FastifyInstance } from "fastify";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";

import { buildFastifyAppOpts } from "../buildApp";
import webhookController from "./webhooksController";

// The documented wire contract, since the SDK is a backend-lib dependency.
function signatureHeaders(body: string, secret: string) {
  const id = randomUUID();
  const timestamp = new Date().toISOString();
  const digest = createHmac("sha256", secret)
    .update(`${id}.${timestamp}.${body}`)
    .digest("hex");
  return {
    "content-type": "application/json",
    "x-webhook-id": id,
    "x-webhook-ts": timestamp,
    "x-webhook-sig": `sha256=${digest}`,
  };
}

async function buildApp() {
  const app = fastify(buildFastifyAppOpts());
  await app.register(async (f: FastifyInstance) => {
    await f.register(webhookController, { prefix: "/webhooks" });
  });
  await app.ready();
  return app;
}

describe("webhookController", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeEach(async () => {
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
  });

  describe("GET /mailkube", () => {
    it("answers the verification challenge", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/webhooks/mailkube?hub.mode=subscribe&hub.challenge=abc",
      });

      expect(response.statusCode).toBe(200);
      expect(response.body).toBe("abc");
      expect(response.headers["content-type"]).toMatch(/^text\/plain/);
    });
  });

  describe("POST /mailkube", () => {
    const webhookKey = "a".repeat(64);
    let workspace: Workspace;
    let messageId: string;

    function deliveredBody() {
      return JSON.stringify({
        type: "email.delivered",
        created_at: "2026-06-30T12:00:00.123456+00:00",
        data: {
          email_id: randomUUID(),
          from: "Support <support@example.com>",
          to: ["user@example.com"],
          subject: "Hello",
          domain: "example.com",
          tags: [
            { name: "workspaceId", value: workspace.id.replace(/-/g, "") },
            { name: "messageId", value: messageId.replace(/-/g, "") },
          ],
          delivery: {
            recipient: "user@example.com",
            timestamp: "2026-06-30T12:00:01.000Z",
          },
        },
      });
    }

    async function deliveries() {
      const { events } = await findManyEventsWithCount({
        workspaceId: workspace.id,
        event: [InternalEventType.EmailDelivered],
      });
      return events;
    }

    beforeEach(async () => {
      workspace = await createWorkspace({
        id: randomUUID(),
        name: `workspace-${randomUUID()}`,
        updatedAt: new Date(),
        createdAt: new Date(),
      }).then(unwrap);
      messageId = randomUUID();
      await upsertEmailProvider({
        workspaceId: workspace.id,
        config: {
          type: EmailProviderType.Mailkube,
          apiKey: "mk_test",
          webhookKey,
        },
      });
      await submitBatch({
        workspaceId: workspace.id,
        data: {
          batch: [
            {
              type: EventType.Track,
              event: InternalEventType.MessageSent,
              userId: "user@example.com",
              messageId,
            },
          ],
        },
      });
    });

    it("refuses a bad signature and records nothing", async () => {
      const body = deliveredBody();
      const response = await app.inject({
        method: "POST",
        url: "/webhooks/mailkube",
        headers: signatureHeaders(body, "b".repeat(64)),
        payload: body,
      });

      expect(response.statusCode).toBe(401);
      expect(await deliveries()).toEqual([]);
    });

    it("acknowledges an event without tags", async () => {
      const body = JSON.stringify({
        type: "domain.status",
        created_at: "2026-06-30T12:00:00.123456+00:00",
        data: {
          domain: "example.com",
          status: "ACTIVE",
          onboarding_state: "COMPLETED",
          previous: { status: "PENDING", onboarding_state: "DNS" },
        },
      });
      const response = await app.inject({
        method: "POST",
        url: "/webhooks/mailkube",
        headers: signatureHeaders(body, webhookKey),
        payload: body,
      });

      expect(response.statusCode).toBe(200);
      expect(await deliveries()).toEqual([]);
    });

    it("records a signed delivery for the user", async () => {
      const body = deliveredBody();
      const response = await app.inject({
        method: "POST",
        url: "/webhooks/mailkube",
        headers: signatureHeaders(body, webhookKey),
        payload: body,
      });

      expect(response.statusCode).toBe(200);
      const events = await deliveries();
      expect(events).toHaveLength(1);
      expect(events[0]?.user_id).toBe("user@example.com");
    });
  });
});
