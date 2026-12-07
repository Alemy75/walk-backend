import type { Queryable } from "../db/db.js";
import { isoWeek, localDate, monthRange } from "../domain/dates.js";
import { ECONOMY } from "../domain/economy.js";
import { ApiError } from "./errors.js";
import { credit, getUser, summaries, type Award, type UserSummary } from "./users.js";

interface FriendshipRow {
  requester_id: string;
  addressee_id: string;
  status: "pending" | "accepted";
}

async function pair(q: Queryable, a: string, b: string): Promise<FriendshipRow | undefined> {
  const rows = await q.query<FriendshipRow>(
    `SELECT requester_id, addressee_id, status FROM friendships
     WHERE (requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1)`,
    [a, b],
  );
  return rows[0];
}

export async function friendIds(q: Queryable, userId: string): Promise<string[]> {
  const rows = await q.query<{ id: string }>(
    `SELECT CASE WHEN requester_id = $1 THEN addressee_id ELSE requester_id END AS id
     FROM friendships WHERE status = 'accepted' AND (requester_id = $1 OR addressee_id = $1)`,
    [userId],
  );
  return rows.map((r) => r.id);
}

/**
 * Grants the friend bonus to one side if it still has bonus slots left and has never been paid
 * for this friend (removing and re-adding the same friend must not pay again).
 */
async function grantFriendBonus(q: Queryable, userId: string, friendId: string): Promise<Award | null> {
  const u = await getUser(q, userId, true);
  if (u.friend_bonus_count >= ECONOMY.friendBonusLimit) return null;
  const paid = await q.query("SELECT 1 FROM coin_ledger WHERE user_id = $1 AND reason = 'friend' AND ref = $2", [
    userId,
    friendId,
  ]);
  if (paid.length) return null;
  await q.query("UPDATE users SET friend_bonus_count = friend_bonus_count + 1 WHERE id = $1", [userId]);
  await credit(q, userId, ECONOMY.friendBonus, "friend", friendId);
  return { date: localDate(u.timezone), kind: "friend", coins: ECONOMY.friendBonus };
}

/** Locks both users in a stable order so concurrent requests/accepts within a pair serialize. */
async function lockPair(q: Queryable, a: string, b: string): Promise<void> {
  for (const id of [a, b].sort()) await getUser(q, id, true);
}

async function accept(q: Queryable, requesterId: string, addresseeId: string): Promise<Award[]> {
  const updated = await q.query(
    `UPDATE friendships SET status = 'accepted', accepted_at = now()
     WHERE requester_id = $1 AND addressee_id = $2 AND status = 'pending' RETURNING 1`,
    [requesterId, addresseeId],
  );
  // A concurrent accept got there first: nothing to pay.
  if (!updated.length) throw new ApiError("not_found", "no pending request from this user");
  // Lock in a stable order to avoid deadlocks between the two users.
  const [first, second] = [requesterId, addresseeId].sort();
  const awards: Record<string, Award | null> = {};
  awards[first!] = await grantFriendBonus(q, first!, second!);
  awards[second!] = await grantFriendBonus(q, second!, first!);
  const mine = awards[addresseeId];
  return mine ? [mine] : [];
}

export async function requestFriend(
  q: Queryable,
  userId: string,
  code: string,
): Promise<{ status: "requested" | "accepted"; awards: Award[] }> {
  const target = (
    await q.query<{ id: string }>("SELECT id FROM users WHERE friend_code = $1", [code.trim().toUpperCase()])
  )[0];
  if (!target) throw new ApiError("not_found", "no user with this code");
  if (target.id === userId) throw new ApiError("self_friend", "cannot add yourself");

  await lockPair(q, userId, target.id);
  const existing = await pair(q, userId, target.id);
  if (existing?.status === "accepted") throw new ApiError("already_friends", "already friends");
  if (existing && existing.requester_id === target.id) {
    // They already asked us — accept right away.
    const awards = await accept(q, target.id, userId);
    return { status: "accepted", awards };
  }
  if (!existing) {
    await q.query("INSERT INTO friendships (requester_id, addressee_id, status) VALUES ($1, $2, 'pending')", [
      userId,
      target.id,
    ]);
  }
  return { status: "requested", awards: [] };
}

export async function acceptFriend(q: Queryable, userId: string, requesterId: string): Promise<Award[]> {
  await lockPair(q, userId, requesterId);
  const existing = await pair(q, userId, requesterId);
  if (!existing || existing.status !== "pending" || existing.requester_id !== requesterId) {
    throw new ApiError("not_found", "no pending request from this user");
  }
  return accept(q, requesterId, userId);
}

export async function declineFriend(q: Queryable, userId: string, requesterId: string): Promise<void> {
  await q.query(
    "DELETE FROM friendships WHERE requester_id = $1 AND addressee_id = $2 AND status = 'pending'",
    [requesterId, userId],
  );
}

export async function removeFriend(q: Queryable, userId: string, otherId: string): Promise<void> {
  await q.query(
    `DELETE FROM friendships
     WHERE (requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1)`,
    [userId, otherId],
  );
}

export async function listFriends(q: Queryable, userId: string, date: string) {
  const friends = await friendIds(q, userId);
  const pending = await q.query<FriendshipRow>(
    `SELECT requester_id, addressee_id, status FROM friendships
     WHERE status = 'pending' AND (requester_id = $1 OR addressee_id = $1)`,
    [userId],
  );
  const incomingIds = pending.filter((p) => p.addressee_id === userId).map((p) => p.requester_id);
  const outgoingIds = pending.filter((p) => p.requester_id === userId).map((p) => p.addressee_id);

  const users = await summaries(q, [...friends, ...incomingIds, ...outgoingIds]);
  const steps = await q.query<{ user_id: string; steps: number }>(
    "SELECT user_id, steps FROM daily_steps WHERE date = $1 AND user_id = ANY($2::uuid[])",
    [date, friends],
  );
  const stepsBy = new Map(steps.map((s) => [s.user_id, s.steps]));
  const pick = (ids: string[]) => ids.map((id) => users.get(id)).filter((u): u is UserSummary => !!u);

  return {
    friends: pick(friends)
      .map((user) => ({ user, todaySteps: stepsBy.get(user.id) ?? 0 }))
      .sort((a, b) => b.todaySteps - a.todaySteps || a.user.username.localeCompare(b.user.username)),
    incoming: pick(incomingIds),
    outgoing: pick(outgoingIds),
  };
}

export type Period = "day" | "week" | "month" | "all";
export type Scope = "friends" | "global";

export function periodRange(period: Period, date: string): { from: string | null; to: string | null } {
  switch (period) {
    case "day":
      return { from: date, to: date };
    case "week":
      return isoWeek(date);
    case "month":
      return monthRange(date);
    case "all":
      return { from: null, to: null };
  }
}

const GLOBAL_LIMIT = 100;

export async function leaderboard(q: Queryable, userId: string, scope: Scope, period: Period, date: string) {
  const range = periodRange(period, date);
  let candidates: string[] | null = null;
  if (scope === "friends") candidates = [userId, ...(await friendIds(q, userId))];

  // Rank the eligible population (+ me, so I always get a position).
  const rows = await q.query<{ user_id: string; steps: number; rank: number }>(
    `WITH pop AS (
       SELECT u.id FROM users u
       WHERE ($1::uuid[] IS NULL AND ((NOT u.hide_from_global AND NOT u.is_suspicious) OR u.id = $4))
          OR u.id = ANY($1::uuid[])
     ),
     totals AS (
       SELECT pop.id AS user_id, COALESCE(SUM(ds.steps), 0)::int AS steps
       FROM pop
       LEFT JOIN daily_steps ds ON ds.user_id = pop.id
         AND ($2::date IS NULL OR ds.date >= $2::date)
         AND ($3::date IS NULL OR ds.date <= $3::date)
       GROUP BY pop.id
     )
     SELECT t.user_id, t.steps, (RANK() OVER (ORDER BY t.steps DESC))::int AS rank
     FROM totals t JOIN users u ON u.id = t.user_id
     ORDER BY t.steps DESC, lower(u.username) ASC`,
    [candidates, range.from, range.to, userId],
  );

  const top = scope === "global" ? rows.slice(0, GLOBAL_LIMIT) : rows;
  const meRow = rows.find((r) => r.user_id === userId);
  const users = await summaries(
    q,
    top.map((r) => r.user_id),
  );

  return {
    period: range,
    entries: top.map((r) => ({
      rank: r.rank,
      user: users.get(r.user_id)!,
      steps: r.steps,
      isMe: r.user_id === userId,
    })),
    me: meRow ? { rank: meRow.rank, steps: meRow.steps } : null,
  };
}
