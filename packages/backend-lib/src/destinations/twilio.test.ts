/* eslint-disable import/first */
jest.mock("../apps/batch", () => ({
  submitBatch: jest.fn(() => Promise.resolve()),
}));

import { v5 as uuidv5 } from "uuid";

import { submitBatch } from "../apps/batch";
import {
  BatchTrackData,
  EventType,
  InternalEventType,
  TwilioInboundSchema,
  TwilioMessageStatus,
} from "../types";
import { submitTwilioEvents } from "./twilio";

const mockSubmitBatch = jest.mocked(submitBatch);

const workspaceId = "8f0e0a55-3f1e-4b1f-9b3b-0d2a3c4e5f60";
const userId = "test-user";

function buildEvent(
  overrides: Partial<TwilioInboundSchema> = {},
): TwilioInboundSchema {
  return {
    SmsSid: "SM11111111111111111111111111111111",
    MessagingServiceSid: "MG11111111111111111111111111111111",
    SmsStatus: TwilioMessageStatus.Delivered,
    Body: "hello",
    To: "+15551234567",
    MessageSid: "SM11111111111111111111111111111111",
    AccountSid: "AC11111111111111111111111111111111",
    From: "+15559876543",
    ApiVersion: "2010-04-01",
    ...overrides,
  };
}

function submittedTrack(): BatchTrackData {
  expect(mockSubmitBatch).toHaveBeenCalledTimes(1);
  const firstCall = mockSubmitBatch.mock.calls[0];
  if (!firstCall) {
    throw new Error("submitBatch was not called");
  }
  const [options] = firstCall;
  expect(options.data.batch).toHaveLength(1);
  const [message] = options.data.batch;
  if (!message || message.type !== EventType.Track) {
    throw new Error("submitBatch was called without a track event");
  }
  return message;
}

describe("submitTwilioEvents", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("records a delivered message as a delivery", async () => {
    const result = await submitTwilioEvents({
      workspaceId,
      userId,
      TwilioEvent: buildEvent({ SmsStatus: TwilioMessageStatus.Delivered }),
    });

    expect(result.isOk()).toBe(true);
    const message = submittedTrack();
    expect(message.event).toBe(InternalEventType.SmsDelivered);
  });

  it("records a failed message as a failure", async () => {
    const result = await submitTwilioEvents({
      workspaceId,
      userId,
      TwilioEvent: buildEvent({ SmsStatus: TwilioMessageStatus.Failed }),
    });

    expect(result.isOk()).toBe(true);
    const message = submittedTrack();
    expect(message.event).toBe(InternalEventType.SmsFailed);
  });

  it("records an undelivered message as a failure", async () => {
    // Twilio reports a handset it cannot reach as `undelivered`; it used to be
    // rejected here, which lost the event entirely.
    const event = buildEvent({ SmsStatus: TwilioMessageStatus.Undelivered });
    const result = await submitTwilioEvents({
      workspaceId,
      userId,
      TwilioEvent: event,
    });

    expect(result.isOk()).toBe(true);
    const message = submittedTrack();
    expect(message.event).toBe(InternalEventType.SmsFailed);
    expect(message.messageId).toBe(
      uuidv5(`${event.SmsStatus}:${event.MessageSid}`, workspaceId),
    );
  });

  it("rejects a status that is not a delivery outcome", async () => {
    const result = await submitTwilioEvents({
      workspaceId,
      userId,
      TwilioEvent: buildEvent({ SmsStatus: TwilioMessageStatus.Queued }),
    });

    expect(result.isErr()).toBe(true);
    result.mapErr((e) => {
      expect(e.message).toContain("Unhandled Twilio event type");
    });
    expect(mockSubmitBatch).not.toHaveBeenCalled();
  });

  it("rejects an event without a user id", async () => {
    const result = await submitTwilioEvents({
      workspaceId,
      userId: "",
      TwilioEvent: buildEvent({ SmsStatus: TwilioMessageStatus.Failed }),
    });

    expect(result.isErr()).toBe(true);
    expect(mockSubmitBatch).not.toHaveBeenCalled();
  });
});
