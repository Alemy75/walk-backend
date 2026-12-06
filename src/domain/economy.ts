/** Economy & gamification constants. Rationale: walk/docs/06-economy-and-gamification.md */

export const SLOTS = ["head", "shirt", "shoes"] as const;
export type Slot = (typeof SLOTS)[number];
export type Rarity = "common" | "rare" | "epic" | "legendary";

export interface Item {
  id: string;
  slot: Slot;
  name: string;
  rarity: Rarity;
  price: number;
  exclusive: boolean;
}

export const ECONOMY = {
  stepsPerCoin: 1000,
  maxStepCoinsPerDay: 50,
  goalBonus: 5,
  streakBonusCap: 7,
  signupBonus: 20,
  friendBonus: 20,
  friendBonusLimit: 5,
} as const;

export const ANTI_CHEAT = {
  maxStepsPerDay: 100_000,
  /** How many days back a sync may touch. */
  syncWindowDays: 7,
} as const;

export const WOLF_THRESHOLDS = { walk: 1000, run: 5000, sleepUntilHour: 11 } as const;

export const DAILY_GOAL_OPTIONS = [4000, 6000, 8000, 10000, 12000] as const;
export const DEFAULT_DAILY_GOAL = 6000;

export const DAILY_REWARDS = [5, 5, 10, 10, 15, 15, 25] as const;
export const EXCLUSIVE_ITEM_ID = "head_moon_bandana";

const item = (id: string, slot: Slot, name: string, rarity: Rarity, price: number, exclusive = false): Item => ({
  id,
  slot,
  name,
  rarity,
  price,
  exclusive,
});

export const ITEMS: readonly Item[] = [
  item("head_cap", "head", "Кепка", "common", 15),
  item("head_beanie", "head", "Шапка-бини", "common", 25),
  item("head_headband", "head", "Спортивная повязка", "rare", 50),
  item("head_cowboy", "head", "Ковбойская шляпа", "rare", 90),
  item("head_viking", "head", "Шлем викинга", "epic", 200),
  item("head_crown", "head", "Корона", "legendary", 600),
  item(EXCLUSIVE_ITEM_ID, "head", "Лунная бандана", "epic", 0, true),

  item("shirt_white", "shirt", "Белая футболка", "common", 15),
  item("shirt_striped", "shirt", "Полосатая футболка", "common", 25),
  item("shirt_hoodie", "shirt", "Худи", "rare", 60),
  item("shirt_jersey", "shirt", "Футбольная форма", "rare", 90),
  item("shirt_tuxedo", "shirt", "Смокинг", "epic", 220),
  item("shirt_gold", "shirt", "Золотой костюм", "legendary", 550),

  item("shoes_canvas", "shoes", "Кеды", "common", 15),
  item("shoes_slipons", "shoes", "Слипоны", "common", 25),
  item("shoes_runners", "shoes", "Беговые кроссовки", "rare", 60),
  item("shoes_hitops", "shoes", "Хайтопы", "rare", 90),
  item("shoes_rocket", "shoes", "Реактивные ботинки", "epic", 250),
  item("shoes_gold", "shoes", "Золотые кроссовки", "legendary", 650),
];

export const ITEMS_BY_ID = new Map(ITEMS.map((i) => [i.id, i]));

/** Coins for the raw step count of one day (before goal/streak bonuses). */
export function stepCoins(steps: number): number {
  return Math.min(Math.floor(steps / ECONOMY.stepsPerCoin), ECONOMY.maxStepCoinsPerDay);
}

/** Streak bonus for the n-th consecutive goal day (n ≥ 1). */
export function streakBonus(streakLength: number): number {
  return Math.min(Math.max(streakLength, 0), ECONOMY.streakBonusCap);
}

/**
 * Streak length ending at `today` (or at yesterday when today's goal isn't met yet).
 * `goalDates` — dates (YYYY-MM-DD) on which the goal was met, any order.
 */
export function currentStreak(goalDates: Iterable<string>, today: string, addDays: (d: string, n: number) => string): number {
  const set = new Set(goalDates);
  let cursor = set.has(today) ? today : addDays(today, -1);
  let n = 0;
  while (set.has(cursor)) {
    n++;
    cursor = addDays(cursor, -1);
  }
  return n;
}
