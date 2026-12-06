import type { Queryable } from "../db/db.js";
import { addDays, diffDays } from "../domain/dates.js";
import {
  ANTI_CHEAT,
  DAILY_REWARDS,
  ECONOMY,
  EXCLUSIVE_ITEM_ID,
  ITEMS_BY_ID,
  stepCoins,
  streakBonus,
  type Slot,
} from "../domain/economy.js";
import { ApiError } from "./errors.js";
import { credit, getUser, type Award } from "./users.js";

interface AwardRow {
  step_coins: number;
  goal_met: boolean;
}

/**
 * Stores daily step totals and awards coins idempotently.
 * Must run inside a transaction. Returns the coins awarded by this call.
 */
export async function syncSteps(
  q: Queryable,
  userId: string,
  today: string,
  days: { date: string; steps: number }[],
): Promise<Award[]> {
  const user = await getUser(q, userId, true);
  const awards: Award[] = [];
  const minDate = [user.registration_date, addDays(today, -ANTI_CHEAT.syncWindowDays)].sort().at(-1)!;

  // Latest value per date wins inside one request; process oldest first so streaks build up.
  const byDate = new Map<string, number>();
  for (const d of days) byDate.set(d.date, Math.max(byDate.get(d.date) ?? 0, d.steps));
  const sorted = [...byDate.entries()].sort(([a], [b]) => (a < b ? -1 : 1));

  let suspicious = false;
  for (const [date, rawSteps] of sorted) {
    if (date < minDate || date > today) continue;
    let steps = rawSteps;
    if (steps > ANTI_CHEAT.maxStepsPerDay) {
      steps = ANTI_CHEAT.maxStepsPerDay;
      suspicious = true;
    }

    const stored = await q.query<{ steps: number }>(
      `INSERT INTO daily_steps (user_id, date, steps) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, date) DO UPDATE
         SET steps = GREATEST(daily_steps.steps, EXCLUDED.steps), updated_at = now()
       RETURNING steps`,
      [userId, date, steps],
    );
    const total = stored[0]!.steps;

    const prev =
      (
        await q.query<AwardRow>("SELECT step_coins, goal_met FROM daily_awards WHERE user_id = $1 AND date = $2", [
          userId,
          date,
        ])
      )[0] ?? { step_coins: 0, goal_met: false };

    const stepDelta = stepCoins(total) - prev.step_coins;
    if (stepDelta > 0) {
      await credit(q, userId, stepDelta, "steps", date);
      awards.push({ date, kind: "steps", coins: stepDelta });
    }

    let goalBonus = 0;
    let streakB = 0;
    const goalMetNow = !prev.goal_met && total >= user.daily_goal;
    if (goalMetNow) {
      const streakBefore = await consecutiveGoalDaysBefore(q, userId, date);
      goalBonus = ECONOMY.goalBonus;
      streakB = streakBonus(streakBefore + 1);
      await credit(q, userId, goalBonus, "goal", date);
      await credit(q, userId, streakB, "streak", date);
      awards.push({ date, kind: "goal", coins: goalBonus }, { date, kind: "streak", coins: streakB });
    }

    await q.query(
      `INSERT INTO daily_awards (user_id, date, step_coins, goal_met, goal_bonus, streak_bonus)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id, date) DO UPDATE SET
         step_coins = GREATEST(daily_awards.step_coins, EXCLUDED.step_coins),
         goal_met = daily_awards.goal_met OR EXCLUDED.goal_met,
         goal_bonus = daily_awards.goal_bonus + EXCLUDED.goal_bonus,
         streak_bonus = daily_awards.streak_bonus + EXCLUDED.streak_bonus`,
      [userId, date, Math.max(stepCoins(total), prev.step_coins), prev.goal_met || goalMetNow, goalBonus, streakB],
    );
  }

  if (suspicious && !user.is_suspicious) {
    await q.query("UPDATE users SET is_suspicious = true WHERE id = $1", [userId]);
  }
  return awards;
}

async function consecutiveGoalDaysBefore(q: Queryable, userId: string, date: string): Promise<number> {
  const rows = await q.query<{ date: string }>(
    "SELECT date FROM daily_awards WHERE user_id = $1 AND goal_met AND date < $2 AND date >= $3 ORDER BY date DESC",
    [userId, date, addDays(date, -400)],
  );
  let n = 0;
  let expect = addDays(date, -1);
  for (const r of rows) {
    if (r.date !== expect) break;
    n++;
    expect = addDays(expect, -1);
  }
  return n;
}

/** "Неделя волка": one claim per local day; 7-day cycle; day 7 grants the exclusive item once. */
export async function claimDailyReward(
  q: Queryable,
  userId: string,
  today: string,
): Promise<{ award: Award; grantedItemId: string | null }> {
  const user = await getUser(q, userId, true);
  if (user.reward_last_date && diffDays(user.reward_last_date, today) <= 0) {
    throw new ApiError("already_claimed", "daily reward already claimed");
  }
  const progress = user.reward_progress >= DAILY_REWARDS.length ? 0 : user.reward_progress;
  const coins = DAILY_REWARDS[progress]!;
  const isLastDay = progress === DAILY_REWARDS.length - 1;

  let grantedItemId: string | null = null;
  if (isLastDay && !user.exclusive_claimed) {
    await q.query("INSERT INTO inventory (user_id, item_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
      userId,
      EXCLUSIVE_ITEM_ID,
    ]);
    grantedItemId = EXCLUSIVE_ITEM_ID;
  }
  await q.query(
    `UPDATE users SET reward_progress = $2, reward_last_date = $3,
       exclusive_claimed = exclusive_claimed OR $4 WHERE id = $1`,
    [userId, progress + 1, today, grantedItemId !== null],
  );
  await credit(q, userId, coins, "daily_reward", today);
  return { award: { date: today, kind: "daily_reward", coins }, grantedItemId };
}

export async function buyItem(q: Queryable, userId: string, itemId: string): Promise<void> {
  const item = ITEMS_BY_ID.get(itemId);
  if (!item) throw new ApiError("not_found", "item not found");
  if (item.exclusive) throw new ApiError("forbidden", "exclusive item cannot be bought");
  const user = await getUser(q, userId, true);
  const owned = await q.query("SELECT 1 FROM inventory WHERE user_id = $1 AND item_id = $2", [userId, itemId]);
  if (owned.length) throw new ApiError("already_owned", "item already owned");
  if (user.balance < item.price) throw new ApiError("insufficient_funds", "not enough coins");
  await credit(q, userId, -item.price, "purchase", itemId);
  await q.query("INSERT INTO inventory (user_id, item_id) VALUES ($1, $2)", [userId, itemId]);
}

export async function equipItem(q: Queryable, userId: string, slot: Slot, itemId: string | null): Promise<void> {
  if (itemId === null) {
    await q.query("DELETE FROM equipped WHERE user_id = $1 AND slot = $2", [userId, slot]);
    return;
  }
  const item = ITEMS_BY_ID.get(itemId);
  if (!item || item.slot !== slot) throw new ApiError("validation", "item does not fit this slot");
  const owned = await q.query("SELECT 1 FROM inventory WHERE user_id = $1 AND item_id = $2", [userId, itemId]);
  if (!owned.length) throw new ApiError("not_owned", "item not owned");
  await q.query(
    `INSERT INTO equipped (user_id, slot, item_id) VALUES ($1, $2, $3)
     ON CONFLICT (user_id, slot) DO UPDATE SET item_id = EXCLUDED.item_id`,
    [userId, slot, itemId],
  );
}
