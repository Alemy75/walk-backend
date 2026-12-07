import { randomInt } from "node:crypto";
import type { Queryable } from "../db/db.js";
import { addDays, localDate } from "../domain/dates.js";
import {
  DAILY_REWARDS,
  DEFAULT_DAILY_GOAL,
  ECONOMY,
  EXCLUSIVE_ITEM_ID,
  SLOTS,
  currentStreak,
  type Slot,
} from "../domain/economy.js";
import { ApiError } from "./errors.js";

export interface UserRow {
  id: string;
  username: string;
  friend_code: string;
  balance: number;
  daily_goal: number;
  timezone: string;
  hide_from_global: boolean;
  is_suspicious: boolean;
  registration_date: string;
  reward_progress: number;
  reward_last_date: string | null;
  exclusive_claimed: boolean;
  friend_bonus_count: number;
  created_at: Date;
}

export type Equipped = Record<Slot, string | null>;

export interface UserSummary {
  id: string;
  username: string;
  equipped: Equipped;
}

export interface DailyRewardState {
  /** Days claimed in the current 7-day cycle (0..7). */
  claimedInCycle: number;
  claimedToday: boolean;
  rewards: number[];
  exclusiveItemId: string;
  exclusiveClaimed: boolean;
}

export interface Me {
  id: string;
  username: string;
  friendCode: string;
  balance: number;
  dailyGoal: number;
  timezone: string;
  hideFromGlobal: boolean;
  createdAt: string;
  registrationDate: string;
  equipped: Equipped;
  inventory: string[];
  streak: number;
  todaySteps: number;
  dailyReward: DailyRewardState;
}

export interface Award {
  date: string;
  kind: "steps" | "goal" | "streak" | "daily_reward" | "signup" | "friend";
  coins: number;
}

const FRIEND_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function randomFriendCode(): string {
  let s = "";
  for (let i = 0; i < 6; i++) s += FRIEND_CODE_ALPHABET[randomInt(FRIEND_CODE_ALPHABET.length)];
  return s;
}

export const USERNAME_RE = /^[A-Za-z0-9_А-Яа-яЁё]{3,20}$/;

export async function getUser(q: Queryable, id: string, forUpdate = false): Promise<UserRow> {
  const rows = await q.query<UserRow>(`SELECT * FROM users WHERE id = $1${forUpdate ? " FOR UPDATE" : ""}`, [id]);
  const row = rows[0];
  if (!row) throw new ApiError("not_found", "user not found");
  return row;
}

/** Adds `delta` coins (may be negative) and records it in the ledger. Must run inside a tx. */
export async function credit(q: Queryable, userId: string, delta: number, reason: string, ref: string | null = null) {
  if (delta === 0) return;
  await q.query("UPDATE users SET balance = balance + $2 WHERE id = $1", [userId, delta]);
  await q.query("INSERT INTO coin_ledger (user_id, delta, reason, ref) VALUES ($1, $2, $3, $4)", [
    userId,
    delta,
    reason,
    ref,
  ]);
}

export async function createUser(
  q: Queryable,
  ident: { deviceId?: string; appleSub?: string },
  timezone: string,
): Promise<UserRow> {
  const today = localDate(timezone);
  for (let attempt = 0; attempt < 10; attempt++) {
    const username = `wolf_${randomInt(1000, 1_000_000)}`;
    const code = randomFriendCode();
    const taken = await q.query("SELECT 1 FROM users WHERE lower(username) = lower($1) OR friend_code = $2", [
      username,
      code,
    ]);
    if (taken.length) continue;
    const rows = await q.query<UserRow>(
      `INSERT INTO users (username, friend_code, device_id, apple_sub, timezone, daily_goal, registration_date)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [username, code, ident.deviceId ?? null, ident.appleSub ?? null, timezone, DEFAULT_DAILY_GOAL, today],
    );
    const user = rows[0]!;
    await credit(q, user.id, ECONOMY.signupBonus, "signup");
    return { ...user, balance: ECONOMY.signupBonus };
  }
  throw new Error("could not allocate username/friend code");
}

export async function loadEquipped(q: Queryable, userIds: string[]): Promise<Map<string, Equipped>> {
  const map = new Map<string, Equipped>();
  for (const id of userIds) map.set(id, { head: null });
  if (!userIds.length) return map;
  const rows = await q.query<{ user_id: string; slot: Slot; item_id: string }>(
    "SELECT user_id, slot, item_id FROM equipped WHERE user_id = ANY($1::uuid[])",
    [userIds],
  );
  for (const r of rows) {
    const e = map.get(r.user_id);
    if (e && (SLOTS as readonly string[]).includes(r.slot)) e[r.slot] = r.item_id;
  }
  return map;
}

export async function summaries(q: Queryable, userIds: string[]): Promise<Map<string, UserSummary>> {
  const out = new Map<string, UserSummary>();
  if (!userIds.length) return out;
  const rows = await q.query<{ id: string; username: string }>(
    "SELECT id, username FROM users WHERE id = ANY($1::uuid[])",
    [userIds],
  );
  const eq = await loadEquipped(q, userIds);
  for (const r of rows) out.set(r.id, { id: r.id, username: r.username, equipped: eq.get(r.id)! });
  return out;
}

export async function streakFor(q: Queryable, userId: string, today: string): Promise<number> {
  const rows = await q.query<{ date: string }>(
    "SELECT date FROM daily_awards WHERE user_id = $1 AND goal_met AND date <= $2 AND date >= $3 ORDER BY date DESC",
    [userId, today, addDays(today, -400)],
  );
  return currentStreak(
    rows.map((r) => r.date),
    today,
    addDays,
  );
}

export function rewardState(u: UserRow, today: string): DailyRewardState {
  return {
    claimedInCycle: u.reward_progress,
    // `>=`: after moving west the local date can be behind the last claim, and claiming is refused then.
    claimedToday: u.reward_last_date !== null && u.reward_last_date >= today,
    rewards: [...DAILY_REWARDS],
    exclusiveItemId: EXCLUSIVE_ITEM_ID,
    exclusiveClaimed: u.exclusive_claimed,
  };
}

export async function loadMe(q: Queryable, userId: string, today?: string): Promise<Me> {
  const u = await getUser(q, userId);
  const day = today ?? localDate(u.timezone);
  // Sequential on purpose: `q` may be a single transaction connection.
  const eq = await loadEquipped(q, [u.id]);
  const inv = await q.query<{ item_id: string }>(
    "SELECT item_id FROM inventory WHERE user_id = $1 ORDER BY acquired_at, item_id",
    [u.id],
  );
  const steps = await q.query<{ steps: number }>("SELECT steps FROM daily_steps WHERE user_id = $1 AND date = $2", [
    u.id,
    day,
  ]);
  const streak = await streakFor(q, u.id, day);
  return {
    id: u.id,
    username: u.username,
    friendCode: u.friend_code,
    balance: u.balance,
    dailyGoal: u.daily_goal,
    timezone: u.timezone,
    hideFromGlobal: u.hide_from_global,
    createdAt: new Date(u.created_at).toISOString(),
    registrationDate: u.registration_date,
    equipped: eq.get(u.id)!,
    inventory: inv.map((r) => r.item_id),
    streak,
    todaySteps: steps[0]?.steps ?? 0,
    dailyReward: rewardState(u, day),
  };
}

export async function updateMe(
  q: Queryable,
  userId: string,
  patch: { username?: string; dailyGoal?: number; timezone?: string; hideFromGlobal?: boolean },
): Promise<void> {
  if (patch.username !== undefined) {
    const taken = await q.query("SELECT 1 FROM users WHERE lower(username) = lower($1) AND id <> $2", [
      patch.username,
      userId,
    ]);
    if (taken.length) throw new ApiError("username_taken", "username is taken");
    await q.query("UPDATE users SET username = $2 WHERE id = $1", [userId, patch.username]);
  }
  if (patch.dailyGoal !== undefined) {
    await q.query("UPDATE users SET daily_goal = $2 WHERE id = $1", [userId, patch.dailyGoal]);
  }
  if (patch.timezone !== undefined) {
    await q.query("UPDATE users SET timezone = $2 WHERE id = $1", [userId, patch.timezone]);
  }
  if (patch.hideFromGlobal !== undefined) {
    await q.query("UPDATE users SET hide_from_global = $2 WHERE id = $1", [userId, patch.hideFromGlobal]);
  }
}

export async function deleteUser(q: Queryable, userId: string): Promise<void> {
  // Everything else cascades from users.
  await q.query("DELETE FROM users WHERE id = $1", [userId]);
}
