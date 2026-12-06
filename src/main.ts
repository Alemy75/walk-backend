import { appleVerifier } from "./services/auth.js";
import { createPgDb, createPgliteDb, migrate } from "./db/db.js";
import { buildApp } from "./http/app.js";

const env = process.env;
const port = Number(env.PORT ?? 8080);
const host = env.HOST ?? "0.0.0.0";
const allowDeviceAuth = (env.ALLOW_DEVICE_AUTH ?? "true") === "true";
const bundleId = env.APPLE_BUNDLE_ID ?? "app.walkwolf.ios";

const db = env.DATABASE_URL ? createPgDb(env.DATABASE_URL) : await createPgliteDb(env.PGLITE_DIR ?? "./.data/pglite");
await migrate(db);

const app = buildApp({ db, allowDeviceAuth, verifyApple: appleVerifier(bundleId), logger: true });

const shutdown = async () => {
  await app.close();
  await db.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await app.listen({ port, host });
app.log.info(
  `walk-backend on ${host}:${port} · db=${env.DATABASE_URL ? "postgres" : "pglite"} · deviceAuth=${allowDeviceAuth}`,
);
