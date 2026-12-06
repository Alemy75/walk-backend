import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Queryable } from "../db/db.js";
import { ApiError } from "./errors.js";
import { createUser, type UserRow } from "./users.js";

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export async function createSession(q: Queryable, userId: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await q.query("INSERT INTO sessions (token_hash, user_id) VALUES ($1, $2)", [hash(token), userId]);
  return token;
}

export async function userIdForToken(q: Queryable, token: string): Promise<string> {
  const rows = await q.query<{ user_id: string }>("SELECT user_id FROM sessions WHERE token_hash = $1", [hash(token)]);
  const row = rows[0];
  if (!row) throw new ApiError("unauthorized", "invalid session");
  return row.user_id;
}

export async function findOrCreateByDevice(
  q: Queryable,
  deviceId: string,
  timezone: string,
): Promise<{ user: UserRow; isNew: boolean }> {
  const rows = await q.query<UserRow>("SELECT * FROM users WHERE device_id = $1", [deviceId]);
  if (rows[0]) return { user: rows[0], isNew: false };
  return { user: await createUser(q, { deviceId }, timezone), isNew: true };
}

export async function findOrCreateByApple(
  q: Queryable,
  appleSub: string,
  timezone: string,
): Promise<{ user: UserRow; isNew: boolean }> {
  const rows = await q.query<UserRow>("SELECT * FROM users WHERE apple_sub = $1", [appleSub]);
  if (rows[0]) return { user: rows[0], isNew: false };
  return { user: await createUser(q, { appleSub }, timezone), isNew: true };
}

/** Verifies a Sign in with Apple identity token and returns the stable user id (`sub`). */
export type AppleVerifier = (identityToken: string) => Promise<string>;

export function appleVerifier(bundleId: string): AppleVerifier {
  const jwks = createRemoteJWKSet(new URL("https://appleid.apple.com/auth/keys"));
  return async (identityToken) => {
    try {
      const { payload } = await jwtVerify(identityToken, jwks, {
        issuer: "https://appleid.apple.com",
        audience: bundleId,
      });
      if (!payload.sub) throw new Error("no sub");
      return payload.sub;
    } catch {
      throw new ApiError("unauthorized", "invalid Apple identity token");
    }
  };
}
