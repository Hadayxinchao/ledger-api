import { createPool } from "./db/pool.js";
import { buildApp } from "./http/app.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

const db = createPool(url, Number(process.env.DB_POOL_SIZE ?? 10));
const app = buildApp(db, { logger: { level: process.env.LOG_LEVEL ?? "info" } });

const shutdown = async (signal: string) => {
  app.log.info({ signal }, "shutting down");
  await app.close();
  await db.end();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 3000) });
