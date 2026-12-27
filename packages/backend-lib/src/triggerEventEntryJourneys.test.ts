import NodeCache from "node-cache";
import { v4 as uuidv4 } from "uuid";

import { db } from "./db";
import { journey as dbJourney } from "./db/schema";
import { triggerEventEntryJourneysFactory } from "./journeys";
import { JourneyDefinition, JourneyNodeType } from "./types";
import { createWorkspace } from "./workspaces";

describe("triggerEventEntryJourneysFactory", () => {
  let workspaceId: string;
  let journeyId: string;

  beforeEach(async () => {
    workspaceId = uuidv4();
    journeyId = uuidv4();
    await createWorkspace({ id: workspaceId, name: `test-${workspaceId}` });
    const definition: JourneyDefinition = {
      entryNode: {
        type: JourneyNodeType.EventEntryNode,
        event: "Purchase",
        child: JourneyNodeType.ExitNode,
      },
      nodes: [],
      exitNode: { type: JourneyNodeType.ExitNode },
    };
    await db().insert(dbJourney).values({
      id: journeyId,
      name: "event entry",
      status: "Running",
      workspaceId,
      definition,
    });
  });

  it("sends one journey query when many events miss the cache at once", async () => {
    const findMany = jest.spyOn(db().query.journey, "findMany");
    const startKeyedJourneyImpl = jest.fn().mockResolvedValue(undefined);
    const trigger = triggerEventEntryJourneysFactory({
      journeyCache: new NodeCache(),
      startKeyedJourneyImpl,
    });

    await Promise.all(
      Array.from({ length: 50 }, () =>
        trigger({
          workspaceId,
          userId: uuidv4(),
          event: { event: "Purchase", messageId: uuidv4() },
        }),
      ),
    );

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(startKeyedJourneyImpl).toHaveBeenCalledTimes(50);
    expect(startKeyedJourneyImpl).toHaveBeenCalledWith(
      expect.objectContaining({
        journeyId,
        workspaceId,
      }),
    );
  });

  it("reads again after a failed load", async () => {
    const findMany = jest
      .spyOn(db().query.journey, "findMany")
      .mockRejectedValueOnce(new Error("connection lost"));
    const startKeyedJourneyImpl = jest.fn().mockResolvedValue(undefined);
    const trigger = triggerEventEntryJourneysFactory({
      journeyCache: new NodeCache(),
      startKeyedJourneyImpl,
    });
    const options = {
      workspaceId,
      userId: uuidv4(),
      event: { event: "Purchase", messageId: uuidv4() },
    };

    await expect(trigger(options)).rejects.toThrow("connection lost");
    await trigger(options);

    expect(findMany).toHaveBeenCalledTimes(2);
    expect(startKeyedJourneyImpl).toHaveBeenCalledTimes(1);
  });
});
