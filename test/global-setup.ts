import { createPool } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { testDatabaseUrl } from "./helpers.js";

/** Rebuilds the test schema from the migrations once per run. */
export default async function setup() {
  const db = createPool(testDatabaseUrl(), 1);
  try {
    await db.query("drop schema public cascade; create schema public;");
    await db.query("drop type if exists normal_balance, entry_direction cascade");
    await migrate(db);
  } finally {
    await db.end();
  }
}
