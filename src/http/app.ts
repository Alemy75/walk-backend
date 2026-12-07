import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { z, ZodError } from "zod";
import type { Db } from "../db/db.js";
import { isPlausibleToday, isValidDate, isValidTimeZone, localDate } from "../domain/dates.js";
import {
  DAILY_GOAL_OPTIONS,
  ECONOMY,
  ITEMS,
  SLOTS,
  WOLF_THRESHOLDS,
} from "../domain/economy.js";
import {
  createSession,
  findOrCreateByApple,
  findOrCreateByDevice,
  userIdForToken,
  type AppleVerifier,
} from "../services/auth.js";
import { ApiError } from "../services/errors.js";
import { buyItem, claimDailyReward, equipItem, syncSteps } from "../services/game.js";
import {
  acceptFriend,
  declineFriend,
  leaderboard,
  listFriends,
  removeFriend,
  requestFriend,
} from "../services/social.js";
import { USERNAME_RE, deleteUser, getUser, loadMe, updateMe } from "../services/users.js";

export interface AppOptions {
  db: Db;
  allowDeviceAuth: boolean;
  verifyApple: AppleVerifier;
  logger?: boolean;
}

const date = z.string().refine(isValidDate, "expected YYYY-MM-DD");
const today = z.string().refine((s) => isPlausibleToday(s), "today is not a plausible local date");
const timezone = z.string().max(64).refine(isValidTimeZone, "unknown time zone");
const uuid = z.uuid();

export function buildApp(opts: AppOptions): FastifyInstance {
  const { db } = opts;
  const app = Fastify({ logger: opts.logger ?? false });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
    }
    if (err instanceof ZodError) {
      const message = err.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");
      return reply.status(400).send({ error: { code: "validation", message } });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      return reply.status(status).send({ error: { code: "validation", message: (err as Error).message } });
    }
    req.log.error(err);
    return reply.status(500).send({ error: { code: "internal", message: "internal error" } });
  });

  app.setNotFoundHandler((req, reply) =>
    reply.status(404).send({ error: { code: "not_found", message: `route ${req.method} ${req.url} not found` } }),
  );

  async function auth(req: FastifyRequest): Promise<string> {
    const header = req.headers.authorization ?? "";
    const m = /^Bearer (.+)$/.exec(header);
    if (!m) throw new ApiError("unauthorized", "missing bearer token");
    return userIdForToken(db, m[1]!);
  }

  app.get("/health", async () => ({ ok: true }));

  app.get("/v1/config", async () => ({
    wolfThresholds: WOLF_THRESHOLDS,
    economy: ECONOMY,
    dailyGoalOptions: DAILY_GOAL_OPTIONS,
    items: ITEMS,
  }));

  // ---------- auth ----------

  app.post("/v1/auth/device", async (req) => {
    if (!opts.allowDeviceAuth) throw new ApiError("forbidden", "device auth is disabled");
    const body = z.object({ deviceId: z.string().min(8).max(128), timezone: timezone.optional() }).parse(req.body);
    return db.tx(async (q) => {
      const { user, isNew } = await findOrCreateByDevice(q, body.deviceId, body.timezone ?? "UTC");
      const token = await createSession(q, user.id);
      return { token, isNew, me: await loadMe(q, user.id) };
    });
  });

  app.post("/v1/auth/apple", async (req) => {
    const body = z.object({ identityToken: z.string().min(10), timezone: timezone.optional() }).parse(req.body);
    const sub = await opts.verifyApple(body.identityToken);
    return db.tx(async (q) => {
      const { user, isNew } = await findOrCreateByApple(q, sub, body.timezone ?? "UTC");
      const token = await createSession(q, user.id);
      return { token, isNew, me: await loadMe(q, user.id) };
    });
  });

  // ---------- me ----------

  app.get("/v1/me", async (req) => {
    const userId = await auth(req);
    const qs = z.object({ date: date.optional() }).parse(req.query);
    return loadMe(db, userId, qs.date);
  });

  app.patch("/v1/me", async (req) => {
    const userId = await auth(req);
    const body = z
      .object({
        username: z.string().regex(USERNAME_RE, "3–20 letters, digits or _").optional(),
        dailyGoal: z
          .number()
          .int()
          .refine((g) => (DAILY_GOAL_OPTIONS as readonly number[]).includes(g), "unsupported goal")
          .optional(),
        timezone: timezone.optional(),
        hideFromGlobal: z.boolean().optional(),
      })
      .parse(req.body);
    return db.tx(async (q) => {
      await updateMe(q, userId, body);
      return loadMe(q, userId);
    });
  });

  app.delete("/v1/me", async (req, reply) => {
    const userId = await auth(req);
    await db.tx((q) => deleteUser(q, userId));
    return reply.status(204).send();
  });

  // ---------- steps & rewards ----------

  app.post("/v1/steps/sync", async (req) => {
    const userId = await auth(req);
    const body = z
      .object({
        today,
        timezone,
        days: z
          .array(z.object({ date, steps: z.number().int().min(0).max(10_000_000) }))
          .max(14),
      })
      .parse(req.body);
    return db.tx(async (q) => {
      const user = await getUser(q, userId);
      if (user.timezone !== body.timezone) await updateMe(q, userId, { timezone: body.timezone });
      const awards = await syncSteps(q, userId, body.today, body.days);
      return { awards, me: await loadMe(q, userId, body.today) };
    });
  });

  app.post("/v1/rewards/daily/claim", async (req) => {
    const userId = await auth(req);
    const body = z.object({ today }).parse(req.body);
    return db.tx(async (q) => {
      const res = await claimDailyReward(q, userId, body.today);
      return { ...res, me: await loadMe(q, userId, body.today) };
    });
  });

  // ---------- shop & wardrobe ----------

  app.post("/v1/shop/buy", async (req) => {
    const userId = await auth(req);
    const body = z.object({ itemId: z.string().max(64) }).parse(req.body);
    return db.tx(async (q) => {
      await buyItem(q, userId, body.itemId);
      return { me: await loadMe(q, userId) };
    });
  });

  app.post("/v1/wardrobe/equip", async (req) => {
    const userId = await auth(req);
    const body = z.object({ slot: z.enum(SLOTS), itemId: z.string().max(64).nullable() }).parse(req.body);
    return db.tx(async (q) => {
      await equipItem(q, userId, body.slot, body.itemId);
      return { me: await loadMe(q, userId) };
    });
  });

  // ---------- friends ----------

  async function todayFor(userId: string, explicit?: string) {
    if (explicit) return explicit;
    return localDate((await getUser(db, userId)).timezone);
  }

  app.get("/v1/friends", async (req) => {
    const userId = await auth(req);
    const qs = z.object({ date: date.optional() }).parse(req.query);
    return listFriends(db, userId, await todayFor(userId, qs.date));
  });

  app.post("/v1/friends/request", async (req) => {
    const userId = await auth(req);
    const body = z.object({ code: z.string().min(4).max(12) }).parse(req.body);
    return db.tx(async (q) => {
      const res = await requestFriend(q, userId, body.code);
      return { status: res.status, awards: res.awards, me: await loadMe(q, userId) };
    });
  });

  app.post("/v1/friends/:userId/accept", async (req) => {
    const userId = await auth(req);
    const { userId: other } = z.object({ userId: uuid }).parse(req.params);
    return db.tx(async (q) => {
      const awards = await acceptFriend(q, userId, other);
      return { awards, me: await loadMe(q, userId) };
    });
  });

  app.post("/v1/friends/:userId/decline", async (req, reply) => {
    const userId = await auth(req);
    const { userId: other } = z.object({ userId: uuid }).parse(req.params);
    await db.tx((q) => declineFriend(q, userId, other));
    return reply.status(204).send();
  });

  app.delete("/v1/friends/:userId", async (req, reply) => {
    const userId = await auth(req);
    const { userId: other } = z.object({ userId: uuid }).parse(req.params);
    await db.tx((q) => removeFriend(q, userId, other));
    return reply.status(204).send();
  });

  // ---------- leaderboard ----------

  app.get("/v1/leaderboard", async (req) => {
    const userId = await auth(req);
    const qs = z
      .object({
        scope: z.enum(["friends", "global"]).default("friends"),
        period: z.enum(["day", "week", "month", "all"]).default("week"),
        date: date.optional(),
      })
      .parse(req.query);
    return leaderboard(db, userId, qs.scope, qs.period, await todayFor(userId, qs.date));
  });

  return app;
}
