import { createHash, randomUUID, timingSafeEqual } from "crypto";
import { and, eq } from "drizzle-orm";
import { createDecoder } from "fast-jwt";
import { schemaValidate } from "isomorphic-lib/src/resultHandling/schemaValidation";
import { err, ok, Result } from "neverthrow";
import { validate } from "uuid";

import { generateSecureKey } from "./crypto";
import { db } from "./db";
import {
  secret as dbSecret,
  workspace as dbWorkspace,
  writeKey as dbWriteKey,
} from "./db/schema";
import logger from "./logger";
import {
  OpenIdProfile,
  Workspace,
  WorkspaceStatusDbEnum,
  WriteKeyResource,
} from "./types";

const decoder = createDecoder();

export function decodeJwtHeader(header: string): OpenIdProfile | null {
  const bearerToken = header.replace("Bearer ", "");
  const decoded: unknown | null = bearerToken ? decoder(bearerToken) : null;

  if (!decoded) {
    return null;
  }
  const result = schemaValidate(decoded, OpenIdProfile);
  if (result.isErr()) {
    return null;
  }
  return result.value;
}

export function canWorkspaceReceiveEvents({
  workspace,
}: {
  workspace: Workspace;
}): boolean {
  return (
    workspace.status === WorkspaceStatusDbEnum.Active &&
    workspace.type !== "Parent"
  );
}

export async function canWorkspaceReceiveEventsById({
  workspaceId,
}: {
  workspaceId: string;
}): Promise<boolean> {
  const workspace = await db().query.workspace.findFirst({
    where: eq(dbWorkspace.id, workspaceId),
  });
  if (!workspace) {
    return false;
  }
  return canWorkspaceReceiveEvents({ workspace });
}

function sha256(value: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(value, "utf8").digest());
}

/**
 * Compares two secrets in constant time.
 *
 * `===` stops at the first byte that differs, so its timing tells an attacker
 * how much of a guess is right. Both values are hashed first, so the compare
 * also does not reveal the secret's length.
 */
export function secretsMatch(expected: string, actual: string): boolean {
  return timingSafeEqual(sha256(expected), sha256(actual));
}

/**
 * How long a write key lookup is reused. A deleted key, or a workspace that
 * stops receiving events, takes up to this long to be refused on other API
 * instances. The instance that deletes a key refuses it at once.
 */
export const WRITE_KEY_CACHE_TTL_MS = 30_000;
const WRITE_KEY_CACHE_MAX_ENTRIES = 10_000;

interface CachedWriteKey {
  workspaceId: string;
  // Only the hash of the secret is kept in memory.
  valueHash: Uint8Array;
  canReceiveEvents: boolean;
  expiresAt: number;
}

const writeKeyCache = new Map<string, CachedWriteKey>();
const writeKeyLoads = new Map<string, Promise<CachedWriteKey | null>>();

/** Drops a write key from this instance's cache, for example after it is deleted. */
export function invalidateWriteKeyCache(secretKeyId: string): void {
  writeKeyCache.delete(secretKeyId);
}

/**
 * Reads a write key and its workspace, from the cache when it is fresh.
 * Callers that miss at the same time share one database query. Unknown ids
 * are not cached, so random ids cannot fill the cache.
 */
async function loadWriteKey(
  secretKeyId: string,
): Promise<CachedWriteKey | null> {
  const cached = writeKeyCache.get(secretKeyId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached;
  }
  const inFlight = writeKeyLoads.get(secretKeyId);
  if (inFlight) {
    return inFlight;
  }
  const load = (async () => {
    const writeKeySecret = await db().query.secret.findFirst({
      where: eq(dbSecret.id, secretKeyId),
      with: {
        workspace: true,
      },
    });
    if (!writeKeySecret?.value) {
      writeKeyCache.delete(secretKeyId);
      return null;
    }
    const entry: CachedWriteKey = {
      workspaceId: writeKeySecret.workspaceId,
      valueHash: sha256(writeKeySecret.value),
      canReceiveEvents: canWorkspaceReceiveEvents({
        workspace: writeKeySecret.workspace,
      }),
      expiresAt: Date.now() + WRITE_KEY_CACHE_TTL_MS,
    };
    writeKeyCache.delete(secretKeyId);
    if (writeKeyCache.size >= WRITE_KEY_CACHE_MAX_ENTRIES) {
      // Map keeps insertion order, so the first key is the oldest.
      const oldest = writeKeyCache.keys().next().value;
      if (oldest !== undefined) {
        writeKeyCache.delete(oldest);
      }
    }
    writeKeyCache.set(secretKeyId, entry);
    return entry;
  })().finally(() => {
    writeKeyLoads.delete(secretKeyId);
  });
  writeKeyLoads.set(secretKeyId, load);
  return load;
}

export type ValidateWriteKeyError =
  | "InvalidWriteKey"
  | "WorkspaceInactive"
  | "WorkspaceIneligible";

/**
 *
 * @param writeKey Authorization header of the form "basic <encodedWriteKey>".
 * The write key is encoded in base64, taking the form base64(secretKeyId:secretKeyValue).
 * @returns if the writeKey is valid, returns the workspace id, otherwise returns null
 */
export async function validateWriteKey({
  writeKey,
}: {
  writeKey: string;
}): Promise<Result<string, ValidateWriteKeyError>> {
  // Extract the encodedWriteKey from the header
  const encodedWriteKey = writeKey.split(" ")[1];
  if (!encodedWriteKey) {
    return err("InvalidWriteKey");
  }

  // Decode the writeKey
  const decodedWriteKey = Buffer.from(encodedWriteKey, "base64").toString(
    "utf-8",
  );

  // Split the writeKey into secretKeyId and secretKeyValue
  const [secretKeyId, secretKeyValue] = decodedWriteKey.split(":");

  if (!secretKeyId || !validate(secretKeyId)) {
    return err("InvalidWriteKey");
  }

  const cachedKey = await loadWriteKey(secretKeyId);
  if (!cachedKey) {
    return err("InvalidWriteKey");
  }
  // Check the secret before the workspace, so a wrong secret tells the caller
  // nothing about the key id or the state of its workspace.
  if (!timingSafeEqual(cachedKey.valueHash, sha256(secretKeyValue ?? ""))) {
    return err("InvalidWriteKey");
  }
  if (!cachedKey.canReceiveEvents) {
    return err("WorkspaceIneligible");
  }
  return ok(cachedKey.workspaceId);
}

export async function getOrCreateWriteKey({
  writeKeyName,
  workspaceId,
}: {
  workspaceId: string;
  writeKeyName: string;
}): Promise<WriteKeyResource> {
  const writeKeyValue = generateSecureKey(8);
  logger().debug(
    {
      writeKeyName,
      workspaceId,
      writeKeyValue,
    },
    "creating write key",
  );
  return db().transaction(async (tx) => {
    const existingSecret = await tx.query.secret.findFirst({
      where: and(
        eq(dbSecret.workspaceId, workspaceId),
        eq(dbSecret.name, writeKeyName),
      ),
      with: {
        writeKeys: true,
      },
    });
    const existingWriteKey = existingSecret?.writeKeys[0];

    if (existingWriteKey && existingSecret.value) {
      return {
        workspaceId: existingSecret.workspaceId,
        writeKeyName: existingSecret.name,
        writeKeyValue: existingSecret.value,
        secretId: existingSecret.id,
      } satisfies WriteKeyResource;
    }

    // Try to find the secret, create if it doesn't exist
    const [secret] = await tx
      .insert(dbSecret)
      .values({
        workspaceId,
        name: writeKeyName,
        value: writeKeyValue,
      })
      .onConflictDoNothing()
      .returning();
    if (!secret) {
      throw new Error("Failed to create secret");
    }

    // Try to find the writeKey, create if it doesn't exist
    await tx
      .insert(dbWriteKey)
      .values({
        id: randomUUID(),
        secretId: secret.id,
        workspaceId,
      })
      .onConflictDoNothing();
    return {
      workspaceId,
      writeKeyName,
      writeKeyValue,
      secretId: secret.id,
    } satisfies WriteKeyResource;
  });
}

export async function getWriteKeys({
  workspaceId,
}: {
  workspaceId: string;
}): Promise<WriteKeyResource[]> {
  const writeKeys = await db().query.writeKey.findMany({
    where: eq(dbWriteKey.workspaceId, workspaceId),
    with: {
      secret: {
        columns: {
          name: true,
          value: true,
          id: true,
        },
      },
    },
  });
  return writeKeys.flatMap((writeKey) => {
    if (!writeKey.secret.value) {
      return [];
    }
    return {
      writeKeyName: writeKey.secret.name,
      writeKeyValue: writeKey.secret.value,
      secretId: writeKey.secret.id,
      workspaceId,
    };
  });
}
