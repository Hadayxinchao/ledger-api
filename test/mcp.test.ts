import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/http/app.js";
import { Ledger } from "../src/ledger/ledger.js";
import { LedgerApiClient } from "../src/mcp/client.js";
import { createLedgerMcpServer } from "../src/mcp/server.js";
import { createWallet, fundedWallet, resetData, testPool, transfer } from "./helpers.js";

const db = testPool();
const ledger = new Ledger(db);
const app = buildApp(db, { apiKeys: ["mcp-key"] });
let client: Client;

beforeAll(async () => {
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as AddressInfo;
  const server = createLedgerMcpServer(new LedgerApiClient(`http://127.0.0.1:${port}`, "mcp-key"));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});
beforeEach(() => resetData(db));
afterAll(async () => {
  await client.close();
  await app.close();
  await db.end();
});

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const res = (await client.callTool({ name, arguments: args })) as {
    content: { type: string; text: string }[];
    isError?: boolean;
  };
  return { isError: res.isError ?? false, text: res.content[0]!.text, json: () => JSON.parse(res.content[0]!.text) };
};

describe("ledger MCP server", () => {
  it("exposes only read-only tools", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "find_accounts",
      "get_account",
      "get_transaction",
      "list_account_entries",
      "list_webhook_deliveries",
      "reconciliation_status",
    ]);
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
  });

  it("answers balance and history questions from real data", async () => {
    const { wallet } = await fundedWallet(ledger, 1_000n);
    const merchant = await createWallet(ledger);
    const { transaction } = await transfer(ledger, wallet, merchant, 250n);

    const found = (await call("find_accounts", { codePrefix: wallet.code })).json();
    expect(found.accounts.map((a: { id: string }) => a.id)).toEqual([wallet.id]);

    expect((await call("get_account", { accountId: wallet.id })).json().balance).toBe("750");

    const entries = (await call("list_account_entries", { accountId: wallet.id, limit: 1 })).json();
    expect(entries.entries[0].transactionId).toBe(transaction.id);
    expect(entries.nextCursor).not.toBeNull();

    const tx = (await call("get_transaction", { transactionId: transaction.id })).json();
    expect(tx.entries).toHaveLength(2);

    const recon = (await call("reconciliation_status")).json();
    expect(recon.live.ok).toBe(true);
  });

  it("returns API errors as tool errors instead of throwing", async () => {
    const res = await call("get_account", { accountId: crypto.randomUUID() });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/^not_found:/);
  });

  it("validates tool input before calling the API", async () => {
    const res = await call("get_account", { accountId: "not-a-uuid" });
    expect(res.isError).toBe(true);
  });
});
