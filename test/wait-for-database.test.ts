import { describe, expect, it } from "vitest";
import { createPool, waitForDatabase } from "../src/db/pool.js";
import { testPool } from "./helpers.js";

describe("waitForDatabase", () => {
  it("returns at once when the database is reachable", async () => {
    const db = testPool();
    try {
      await expect(waitForDatabase(db, { timeoutMs: 1_000 })).resolves.toBeUndefined();
    } finally {
      await db.end();
    }
  });

  it("retries, then gives up with the connection error after the timeout", async () => {
    // Nothing listens on port 1, so every attempt is refused.
    const db = createPool("postgres://nobody@127.0.0.1:1/none", 1);
    const messages: string[] = [];
    const started = Date.now();
    try {
      await expect(waitForDatabase(db, { timeoutMs: 1_200, log: (m) => messages.push(m) })).rejects.toThrow(/ECONNREFUSED/);
    } finally {
      await db.end();
    }
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
    expect(messages.length).toBeGreaterThanOrEqual(2);
  });
});
