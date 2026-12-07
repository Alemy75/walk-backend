import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createPgliteDb, migrate, type Db } from "../src/db/db.js";
import { MIGRATIONS } from "../src/db/migrations.js";
import { addDays, localDate } from "../src/domain/dates.js";
import { buildApp } from "../src/http/app.js";
import { claimDailyReward } from "../src/services/game.js";
import { ApiError } from "../src/services/errors.js";

let db: Db;
let app: FastifyInstance;
const today = localDate("UTC");

beforeAll(async () => {
  db = await createPgliteDb();
  await migrate(db);
  app = buildApp({
    db,
    allowDeviceAuth: true,
    verifyApple: async (t) => {
      if (t === "valid-apple-token") return "apple-sub-1";
      throw new ApiError("unauthorized");
    },
  });
});

afterAll(async () => {
  await app.close();
  await db.close();
});

beforeEach(async () => {
  await db.exec("TRUNCATE users CASCADE");
});

type Json = Record<string, any>;

async function call(method: string, url: string, token?: string, body?: unknown): Promise<{ status: number; json: Json }> {
  const res = await app.inject({
    method: method as "GET",
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : {} };
}

async function signup(deviceId = `device-${Math.random()}`): Promise<{ token: string; me: Json }> {
  const res = await call("POST", "/v1/auth/device", undefined, { deviceId, timezone: "UTC" });
  expect(res.status).toBe(200);
  return { token: res.json.token, me: res.json.me };
}

/** Moves registration into the past so older days are eligible. */
async function backdateRegistration(userId: string, days: number) {
  await db.query("UPDATE users SET registration_date = $2 WHERE id = $1", [userId, addDays(today, -days)]);
}

const sync = (token: string, days: { date: string; steps: number }[]) =>
  call("POST", "/v1/steps/sync", token, { today, timezone: "UTC", days });

describe("auth", () => {
  it("creates a user with the signup bonus and logs back into the same account", async () => {
    const a = await signup("device-aaaa");
    expect(a.me.balance).toBe(20);
    expect(a.me.friendCode).toMatch(/^[A-Z2-9]{6}$/);
    const b = await call("POST", "/v1/auth/device", undefined, { deviceId: "device-aaaa" });
    expect(b.json.isNew).toBe(false);
    expect(b.json.me.id).toBe(a.me.id);
  });

  it("signs in with Apple", async () => {
    const res = await call("POST", "/v1/auth/apple", undefined, { identityToken: "valid-apple-token" });
    expect(res.status).toBe(200);
    expect(res.json.isNew).toBe(true);
    const bad = await call("POST", "/v1/auth/apple", undefined, { identityToken: "forged-token-xx" });
    expect(bad.status).toBe(401);
  });

  it("rejects requests without a valid token", async () => {
    expect((await call("GET", "/v1/me")).status).toBe(401);
    expect((await call("GET", "/v1/me", "nope")).status).toBe(401);
  });
});

describe("steps → coins", () => {
  it("awards 1 coin per 1000 steps idempotently and only for new steps", async () => {
    const { token } = await signup();
    let r = await sync(token, [{ date: today, steps: 3500 }]);
    expect(r.json.me.balance).toBe(23);
    expect(r.json.me.todaySteps).toBe(3500);

    r = await sync(token, [{ date: today, steps: 3500 }]);
    expect(r.json.awards).toEqual([]);
    expect(r.json.me.balance).toBe(23);

    r = await sync(token, [{ date: today, steps: 4200 }]);
    expect(r.json.me.balance).toBe(24);

    // Lower value never decreases stored steps.
    r = await sync(token, [{ date: today, steps: 100 }]);
    expect(r.json.me.todaySteps).toBe(4200);
  });

  it("ignores days before registration and in the future", async () => {
    const { token } = await signup();
    const r = await sync(token, [
      { date: addDays(today, -3), steps: 20_000 },
      { date: addDays(today, 1), steps: 20_000 },
    ]);
    expect(r.json.awards).toEqual([]);
    expect(r.json.me.balance).toBe(20);
  });

  it("pays goal + growing streak bonus over consecutive days", async () => {
    const { token, me } = await signup();
    await backdateRegistration(me.id, 5);
    const days = [3, 2, 1, 0].map((n) => ({ date: addDays(today, -n), steps: 6000 }));
    const r = await sync(token, days);
    // 4 days × (6 step coins + 5 goal) + streak 1+2+3+4
    expect(r.json.me.balance).toBe(20 + 4 * 11 + 10);
    expect(r.json.me.streak).toBe(4);
  });

  it("clamps impossible step counts and hides the user from the global board", async () => {
    const { token } = await signup();
    const r = await sync(token, [{ date: today, steps: 500_000 }]);
    expect(r.json.me.todaySteps).toBe(100_000);
    const other = await signup();
    await sync(other.token, [{ date: today, steps: 1000 }]);
    const board = await call("GET", `/v1/leaderboard?scope=global&period=day&date=${today}`, other.token);
    expect(board.json.entries.map((e: Json) => e.steps)).toEqual([1000]);
  });

  it("rejects an implausible 'today'", async () => {
    const { token } = await signup();
    const r = await call("POST", "/v1/steps/sync", token, { today: "2001-01-01", timezone: "UTC", days: [] });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe("validation");
  });
});

describe("daily reward", () => {
  it("can be claimed once per day", async () => {
    const { token } = await signup();
    const r1 = await call("POST", "/v1/rewards/daily/claim", token, { today });
    expect(r1.json.award.coins).toBe(5);
    expect(r1.json.me.dailyReward).toMatchObject({ claimedInCycle: 1, claimedToday: true });
    const r2 = await call("POST", "/v1/rewards/daily/claim", token, { today });
    expect(r2.status).toBe(409);
    expect(r2.json.error.code).toBe("already_claimed");
  });

  it("grants the exclusive item on day 7 only once, then cycles", async () => {
    const { me } = await signup();
    const start = addDays(today, -20);
    const coins: number[] = [];
    const items: (string | null)[] = [];
    for (let i = 0; i < 9; i++) {
      const res = await db.tx((q) => claimDailyReward(q, me.id, addDays(start, i * 2))); // gaps don't reset
      coins.push(res.award.coins);
      items.push(res.grantedItemId);
    }
    expect(coins).toEqual([5, 5, 10, 10, 15, 15, 25, 5, 5]);
    expect(items.filter(Boolean)).toEqual(["head_moon_bandana"]);
  });
});

describe("shop & wardrobe", () => {
  it("buys, prevents double-buy and overspending, equips owned items", async () => {
    const { token } = await signup();
    let r = await call("POST", "/v1/shop/buy", token, { itemId: "head_cap" });
    expect(r.json.me.balance).toBe(5);
    expect(r.json.me.inventory).toEqual(["head_cap"]);

    expect((await call("POST", "/v1/shop/buy", token, { itemId: "head_cap" })).json.error.code).toBe("already_owned");
    expect((await call("POST", "/v1/shop/buy", token, { itemId: "head_crown" })).json.error.code).toBe(
      "insufficient_funds",
    );
    expect((await call("POST", "/v1/shop/buy", token, { itemId: "head_moon_bandana" })).status).toBe(403);

    expect((await call("POST", "/v1/wardrobe/equip", token, { slot: "head", itemId: "head_crown" })).json.error.code).toBe(
      "not_owned",
    );
    // Only the head slot exists; any other slot is a validation error.
    const badSlot = await call("POST", "/v1/wardrobe/equip", token, { slot: "shoes", itemId: "head_cap" });
    expect(badSlot.status).toBe(400);
    expect(badSlot.json.error.code).toBe("validation");

    r = await call("POST", "/v1/wardrobe/equip", token, { slot: "head", itemId: "head_cap" });
    expect(r.json.me.equipped).toEqual({ head: "head_cap" });
    r = await call("POST", "/v1/wardrobe/equip", token, { slot: "head", itemId: null });
    expect(r.json.me.equipped.head).toBeNull();
  });
});

describe("friends & leaderboard", () => {
  it("runs request → accept, pays both, ranks the pack", async () => {
    const a = await signup();
    const b = await signup();
    let r = await call("POST", "/v1/friends/request", a.token, { code: b.me.friendCode.toLowerCase() });
    expect(r.json.status).toBe("requested");

    let list = await call("GET", `/v1/friends?date=${today}`, b.token);
    expect(list.json.incoming.map((u: Json) => u.id)).toEqual([a.me.id]);

    r = await call("POST", `/v1/friends/${a.me.id}/accept`, b.token);
    expect(r.json.me.balance).toBe(40);
    expect((await call("GET", "/v1/me", a.token)).json.balance).toBe(40);

    await sync(a.token, [{ date: today, steps: 2000 }]);
    await sync(b.token, [{ date: today, steps: 9000 }]);

    list = await call("GET", `/v1/friends?date=${today}`, a.token);
    expect(list.json.friends).toHaveLength(1);
    expect(list.json.friends[0].todaySteps).toBe(9000);

    const board = await call("GET", `/v1/leaderboard?scope=friends&period=week&date=${today}`, a.token);
    expect(board.json.entries.map((e: Json) => [e.rank, e.steps, e.isMe])).toEqual([
      [1, 9000, false],
      [2, 2000, true],
    ]);
    expect(board.json.me).toEqual({ rank: 2, steps: 2000 });

    expect((await call("POST", "/v1/friends/request", a.token, { code: b.me.friendCode })).json.error.code).toBe(
      "already_friends",
    );
    expect((await call("DELETE", `/v1/friends/${b.me.id}`, a.token)).status).toBe(204);
    list = await call("GET", `/v1/friends?date=${today}`, a.token);
    expect(list.json.friends).toHaveLength(0);
  });

  it("auto-accepts a mutual request and refuses self-friending", async () => {
    const a = await signup();
    const b = await signup();
    await call("POST", "/v1/friends/request", a.token, { code: b.me.friendCode });
    const r = await call("POST", "/v1/friends/request", b.token, { code: a.me.friendCode });
    expect(r.json.status).toBe("accepted");
    expect((await call("POST", "/v1/friends/request", a.token, { code: a.me.friendCode })).json.error.code).toBe(
      "self_friend",
    );
  });

  it("respects hideFromGlobal", async () => {
    const a = await signup();
    const b = await signup();
    await call("PATCH", "/v1/me", b.token, { hideFromGlobal: true });
    const board = await call("GET", `/v1/leaderboard?scope=global&period=all&date=${today}`, a.token);
    expect(board.json.entries.map((e: Json) => e.user.id)).toEqual([a.me.id]);
  });
});

describe("profile", () => {
  it("updates username and goal, enforces uniqueness, deletes the account", async () => {
    const a = await signup();
    const b = await signup();
    let r = await call("PATCH", "/v1/me", a.token, { username: "Серый_Волк", dailyGoal: 8000 });
    expect(r.json).toMatchObject({ username: "Серый_Волк", dailyGoal: 8000 });
    r = await call("PATCH", "/v1/me", b.token, { username: "серый_волк" });
    expect(r.json.error.code).toBe("username_taken");
    expect((await call("PATCH", "/v1/me", b.token, { dailyGoal: 7777 })).status).toBe(400);

    expect((await call("DELETE", "/v1/me", a.token)).status).toBe(204);
    expect((await call("GET", "/v1/me", a.token)).status).toBe(401);
  });

  it("serves config with the full catalog", async () => {
    const r = await call("GET", "/v1/config");
    expect(r.json.items).toHaveLength(7);
    expect(r.json.items.every((i: Json) => i.slot === "head")).toBe(true);
    expect(r.json.wolfThresholds).toEqual({ walk: 1000, run: 5000, sleepUntilHour: 11 });
  });
});

describe("regressions", () => {
  it("pays the friend bonus once per friend, not again after remove + re-add", async () => {
    const a = await signup();
    const b = await signup();
    for (let i = 0; i < 3; i++) {
      await call("POST", "/v1/friends/request", a.token, { code: b.me.friendCode });
      await call("POST", `/v1/friends/${a.me.id}/accept`, b.token);
      await call("DELETE", `/v1/friends/${b.me.id}`, a.token);
    }
    expect((await call("GET", "/v1/me", a.token)).json.balance).toBe(40);
    expect((await call("GET", "/v1/me", b.token)).json.balance).toBe(40);
  });

  it("stamps the friend award with the user's local date", async () => {
    // Kiritimati (UTC+14) and Pago Pago (UTC-11): at any instant at least one differs from the UTC date.
    for (const tz of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
      const a = await signup();
      const b = await signup();
      await call("PATCH", "/v1/me", b.token, { timezone: tz });
      await call("POST", "/v1/friends/request", a.token, { code: b.me.friendCode });
      const r = await call("POST", `/v1/friends/${a.me.id}/accept`, b.token);
      expect(r.json.awards).toEqual([{ date: localDate(tz), kind: "friend", coins: 20 }]);
    }
  });

  it("keeps at most one friendship row per pair, whatever the direction", async () => {
    const a = await signup();
    const b = await signup();
    await call("POST", "/v1/friends/request", a.token, { code: b.me.friendCode });
    // A concurrent reverse request that slipped past the read check must be rejected by the DB.
    await expect(
      db.query("INSERT INTO friendships (requester_id, addressee_id, status) VALUES ($1, $2, 'pending')", [
        b.me.id,
        a.me.id,
      ]),
    ).rejects.toThrow();
  });

  it("reports the daily reward as claimed after moving to a time zone where it's still yesterday", async () => {
    const { token, me } = await signup();
    await backdateRegistration(me.id, 3);
    const claimedOn = addDays(today, -1);
    await db.tx((q) => claimDailyReward(q, me.id, claimedOn));
    // Flew west: the local date is now the day before the claim; claiming again is refused…
    const earlier = addDays(today, -2);
    await expect(db.tx((q) => claimDailyReward(q, me.id, earlier))).rejects.toMatchObject({ code: "already_claimed" });
    // …so the client must not be shown an available gift.
    const r = await call("GET", `/v1/me?date=${earlier}`, token);
    expect(r.json.dailyReward.claimedToday).toBe(true);
  });

  it("answers unknown routes with the standard error shape", async () => {
    const r = await call("GET", "/v1/nope");
    expect(r.status).toBe(404);
    expect(r.json.error.code).toBe("not_found");
  });
});

describe("migrations 2–3", () => {
  it("drops non-head items and collapses crossing friend requests", async () => {
    const fresh = await createPgliteDb();
    try {
      await fresh.exec(
        "CREATE TABLE schema_migrations (id integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
      );
      const m1 = MIGRATIONS.find((m) => m.id === 1)!;
      await fresh.exec(m1.sql);
      await fresh.query("INSERT INTO schema_migrations (id) VALUES (1)");
      const [u] = await fresh.query<{ id: string }>(
        "INSERT INTO users (username, friend_code, registration_date) VALUES ('w', 'AAAAAA', '2026-12-01') RETURNING id",
      );
      for (const item of ["head_cap", "head_moon_bandana", "shirt_white", "shoes_gold", "headless_thing"]) {
        await fresh.query("INSERT INTO inventory (user_id, item_id) VALUES ($1, $2)", [u!.id, item]);
      }
      await fresh.query(
        "INSERT INTO equipped (user_id, slot, item_id) VALUES ($1, 'head', 'head_cap'), ($1, 'shirt', 'shirt_white'), ($1, 'shoes', 'shoes_gold')",
        [u!.id],
      );
      // Crossing requests stored before migration 3: they collapse to one row.
      const [v] = await fresh.query<{ id: string }>(
        "INSERT INTO users (username, friend_code, registration_date) VALUES ('v', 'BBBBBB', '2026-12-01') RETURNING id",
      );
      await fresh.query(
        "INSERT INTO friendships (requester_id, addressee_id, status) VALUES ($1, $2, 'pending'), ($2, $1, 'accepted')",
        [u!.id, v!.id],
      );
      await migrate(fresh);
      const fr = await fresh.query<{ requester_id: string; status: string }>("SELECT requester_id, status FROM friendships");
      expect(fr).toEqual([{ requester_id: v!.id, status: "accepted" }]);
      const inv = await fresh.query<{ item_id: string }>("SELECT item_id FROM inventory ORDER BY item_id");
      expect(inv.map((r) => r.item_id)).toEqual(["head_cap", "head_moon_bandana"]);
      const eq = await fresh.query<{ slot: string }>("SELECT slot FROM equipped");
      expect(eq.map((r) => r.slot)).toEqual(["head"]);
    } finally {
      await fresh.close();
    }
  });
});
