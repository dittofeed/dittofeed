import { randomUUID } from "crypto";
import { and, eq } from "drizzle-orm";
import { writeKeyToHeader } from "isomorphic-lib/src/auth";
import { toBase64 } from "isomorphic-lib/src/encode";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";

import {
  getOrCreateWriteKey,
  invalidateWriteKeyCache,
  secretsMatch,
  validateWriteKey,
} from "./auth";
import { db } from "./db";
import { secret as dbSecret, workspace as dbWorkspace } from "./db/schema";
import { Workspace } from "./types";
import { createWorkspace } from "./workspaces";

describe("validateWriteKey", () => {
  let workspace: Workspace;
  let result: Awaited<ReturnType<typeof validateWriteKey>> | undefined;
  beforeEach(async () => {
    workspace = unwrap(
      await createWorkspace({
        id: randomUUID(),
        name: randomUUID(),
        updatedAt: new Date(),
      }),
    );
  });

  describe("when write key is valid", () => {
    beforeEach(async () => {
      const writeKey = await getOrCreateWriteKey({
        workspaceId: workspace.id,
        writeKeyName: "test",
      });
      const header = writeKeyToHeader(writeKey);
      result = await validateWriteKey({ writeKey: header });
    });
    it("should return ok", () => {
      expect(result?.isOk()).toBe(true);
    });
  });
  describe("when write key is missing", () => {
    beforeEach(async () => {
      result = await validateWriteKey({
        writeKey: `Basic ${toBase64("missing:")}`,
      });
    });
    it("should return InvalidWriteKey", () => {
      expect(result?.isErr()).toBe(true);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      expect(result!._unsafeUnwrapErr()).toBe("InvalidWriteKey");
    });
  });
  describe("when write key is malformed", () => {
    beforeEach(async () => {
      result = await validateWriteKey({
        writeKey: "Basic foobar",
      });
    });
    it("should return InvalidWriteKey", () => {
      expect(result?.isErr()).toBe(true);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      expect(result!._unsafeUnwrapErr()).toBe("InvalidWriteKey");
    });
  });

  describe("when write key has the wrong value", () => {
    beforeEach(async () => {
      await getOrCreateWriteKey({
        workspaceId: workspace.id,
        writeKeyName: "test",
      });
      const secret = await db().query.secret.findFirst({
        where: and(
          eq(dbSecret.workspaceId, workspace.id),
          eq(dbSecret.name, "test"),
        ),
      });
      const secretID = `${secret?.id ?? ""}:wrong`;
      result = await validateWriteKey({
        writeKey: `Basic ${toBase64(secretID)}`,
      });
    });
    it("should return InvalidWriteKey", () => {
      expect(result?.isErr()).toBe(true);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      expect(result!._unsafeUnwrapErr()).toBe("InvalidWriteKey");
    });
  });

  describe("when the workspace is paused and the secret is wrong", () => {
    beforeEach(async () => {
      await getOrCreateWriteKey({
        workspaceId: workspace.id,
        writeKeyName: "test",
      });
      await db()
        .update(dbWorkspace)
        .set({ status: "Paused" })
        .where(eq(dbWorkspace.id, workspace.id));
      const secret = await db().query.secret.findFirst({
        where: and(
          eq(dbSecret.workspaceId, workspace.id),
          eq(dbSecret.name, "test"),
        ),
      });
      result = await validateWriteKey({
        writeKey: `Basic ${toBase64(`${secret?.id ?? ""}:wrong`)}`,
      });
    });
    it("should return InvalidWriteKey, not WorkspaceIneligible", () => {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      expect(result!._unsafeUnwrapErr()).toBe("InvalidWriteKey");
    });
  });
});

describe("secretsMatch", () => {
  it("matches equal secrets", () => {
    expect(secretsMatch("abc", "abc")).toBe(true);
  });
  it("does not match different secrets of the same length", () => {
    expect(secretsMatch("abc", "abd")).toBe(false);
  });
  it("does not match secrets of different lengths", () => {
    expect(secretsMatch("abc", "abcd")).toBe(false);
    expect(secretsMatch("abc", "")).toBe(false);
  });
});

describe("write key cache", () => {
  let workspace: Workspace;
  let header: string;
  let secretId: string;
  beforeEach(async () => {
    workspace = unwrap(
      await createWorkspace({
        id: randomUUID(),
        name: randomUUID(),
        updatedAt: new Date(),
      }),
    );
    const writeKey = await getOrCreateWriteKey({
      workspaceId: workspace.id,
      writeKeyName: "test",
    });
    header = writeKeyToHeader(writeKey);
    secretId = writeKey.secretId;
  });

  it("reads the database once for repeated calls", async () => {
    const findFirst = jest.spyOn(db().query.secret, "findFirst");
    for (let i = 0; i < 5; i++) {
      // eslint-disable-next-line no-await-in-loop
      expect((await validateWriteKey({ writeKey: header })).isOk()).toBe(true);
    }
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it("shares one query between calls that miss at the same time", async () => {
    const findFirst = jest.spyOn(db().query.secret, "findFirst");
    const results = await Promise.all(
      Array.from({ length: 20 }, () => validateWriteKey({ writeKey: header })),
    );
    expect(results.every((r) => r.isOk())).toBe(true);
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it("refuses a deleted key once its cache entry is invalidated", async () => {
    expect((await validateWriteKey({ writeKey: header })).isOk()).toBe(true);
    await db().delete(dbSecret).where(eq(dbSecret.id, secretId));
    invalidateWriteKeyCache(secretId);
    const result = await validateWriteKey({ writeKey: header });
    expect(result._unsafeUnwrapErr()).toBe("InvalidWriteKey");
  });

  it("still refuses a wrong secret when the key is cached", async () => {
    expect((await validateWriteKey({ writeKey: header })).isOk()).toBe(true);
    const result = await validateWriteKey({
      writeKey: `Basic ${toBase64(`${secretId}:wrong`)}`,
    });
    expect(result._unsafeUnwrapErr()).toBe("InvalidWriteKey");
  });
});
