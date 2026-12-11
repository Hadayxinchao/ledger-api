import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { LedgerApiClient, LedgerApiError } from "./client.js";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/**
 * A read-only MCP server over the ledger API, so an assistant like Claude can answer
 * questions such as "why is this wallet's balance lower than yesterday?" from real data.
 *
 * It only calls GET endpoints. It cannot post, reverse, or retry anything: actions that
 * move money stay behind the API and its own auth, never behind a model's tool call.
 */
export function createLedgerMcpServer(client: LedgerApiClient): McpServer {
  const server = new McpServer({ name: "ledger", version: "0.1.0" });

  const run = async (fn: () => Promise<unknown>) => {
    try {
      return { content: [{ type: "text" as const, text: JSON.stringify(await fn(), null, 2) }] };
    } catch (err) {
      const message = err instanceof LedgerApiError ? `${err.code}: ${err.message}` : String(err);
      return { content: [{ type: "text" as const, text: message }], isError: true };
    }
  };

  server.registerTool(
    "find_accounts",
    {
      title: "Find accounts",
      description:
        "List ledger accounts whose code starts with a prefix (e.g. 'usd-wallet'). Balances are integers in minor units (cents) as strings.",
      inputSchema: {
        codePrefix: z.string().min(1).max(64).optional().describe("Account code prefix; omit to list all"),
        limit: z.number().int().min(1).max(200).default(20),
      },
      annotations: READ_ONLY,
    },
    ({ codePrefix, limit }) => run(() => client.get("/accounts", { codePrefix, limit })),
  );

  server.registerTool(
    "get_account",
    {
      title: "Get account",
      description: "Get one account with its current balance (minor units, as a string) and currency.",
      inputSchema: { accountId: z.uuid() },
      annotations: READ_ONLY,
    },
    ({ accountId }) => run(() => client.get(`/accounts/${accountId}`)),
  );

  server.registerTool(
    "list_account_entries",
    {
      title: "List account entries",
      description:
        "Ledger entries (debits and credits) for an account, newest first. Pass the returned nextCursor as `before` to page back in time.",
      inputSchema: {
        accountId: z.uuid(),
        limit: z.number().int().min(1).max(200).default(50),
        before: z.string().regex(/^\d+$/).optional(),
      },
      annotations: READ_ONLY,
    },
    ({ accountId, limit, before }) => run(() => client.get(`/accounts/${accountId}/entries`, { limit, before })),
  );

  server.registerTool(
    "get_transaction",
    {
      title: "Get transaction",
      description: "A transaction with all its entries, metadata, and the transaction it reverses (if any).",
      inputSchema: { transactionId: z.uuid() },
      annotations: READ_ONLY,
    },
    ({ transactionId }) => run(() => client.get(`/transactions/${transactionId}`)),
  );

  server.registerTool(
    "reconciliation_status",
    {
      title: "Reconciliation status",
      description:
        "Live check that every cached balance matches its entries and debits equal credits per currency, plus recent nightly runs.",
      inputSchema: { recentRuns: z.number().int().min(1).max(20).default(5) },
      annotations: READ_ONLY,
    },
    ({ recentRuns }) =>
      run(async () => ({
        live: await client.get("/reconciliation"),
        recentRuns: (await client.get<{ runs: unknown[] }>("/reconciliation/runs", { limit: recentRuns })).runs,
      })),
  );

  server.registerTool(
    "list_webhook_deliveries",
    {
      title: "List webhook deliveries",
      description: "Webhook deliveries, optionally filtered by status. Use status 'dead' to find deliveries that gave up.",
      inputSchema: {
        status: z.enum(["pending", "succeeded", "dead"]).optional(),
        limit: z.number().int().min(1).max(200).default(20),
      },
      annotations: READ_ONLY,
    },
    ({ status, limit }) => run(() => client.get("/webhook-deliveries", { status, limit })),
  );

  return server;
}

// stdio entry point, e.g. for Claude Code:
//   claude mcp add ledger -e LEDGER_API_URL=http://localhost:3000 -e LEDGER_API_KEY=... -- node dist/mcp/server.js
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const baseUrl = process.env.LEDGER_API_URL ?? "http://localhost:3000";
  const server = createLedgerMcpServer(new LedgerApiClient(baseUrl, process.env.LEDGER_API_KEY));
  await server.connect(new StdioServerTransport());
  // stdout carries the protocol; diagnostics go to stderr.
  console.error(`ledger MCP server ready (API: ${baseUrl})`);
}
