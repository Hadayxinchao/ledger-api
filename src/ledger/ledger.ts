import { createHash } from "node:crypto";
import { withTransaction, type Db, type Tx } from "../db/pool.js";
import { LedgerError } from "./errors.js";
import type {
  Account,
  BalanceMismatch,
  Direction,
  Entry,
  NewAccount,
  NewEntry,
  NewTransaction,
  PostResult,
  Transaction,
  TrialBalanceLine,
} from "./types.js";

const MAX_ENTRIES = 100;

export class Ledger {
  constructor(private readonly db: Db) {}

  async createAccount(input: NewAccount): Promise<Account> {
    try {
      const { rows } = await this.db.query(
        `insert into accounts (code, name, currency, normal_balance, allow_negative)
         values ($1, $2, $3, $4, $5)
         returning *`,
        [input.code, input.name, input.currency, input.normalBalance, input.allowNegative ?? false],
      );
      return toAccount(rows[0]);
    } catch (err) {
      if (isUniqueViolation(err, "accounts_code_key")) {
        throw new LedgerError("duplicate_account_code", `account code "${input.code}" already exists`);
      }
      throw err;
    }
  }

  async getAccount(id: string): Promise<Account> {
    const { rows } = await this.db.query("select * from accounts where id = $1", [id]);
    if (!rows[0]) throw new LedgerError("not_found", `account ${id} not found`);
    return toAccount(rows[0]);
  }

  /** Accounts whose code starts with `codePrefix` (all accounts if omitted), ordered by code. */
  async listAccounts(opts: { codePrefix?: string; limit: number }): Promise<Account[]> {
    const { rows } = await this.db.query(
      `select * from accounts
       where $1::text is null or starts_with(code, $1::text)
       order by code
       limit $2`,
      [opts.codePrefix ?? null, opts.limit],
    );
    return rows.map(toAccount);
  }

  /** Newest first, keyset-paginated by entry id (stable under concurrent inserts). */
  async listEntries(
    accountId: string,
    opts: { limit: number; before?: string },
  ): Promise<{ entries: Entry[]; nextCursor: string | null }> {
    await this.getAccount(accountId);
    const { rows } = await this.db.query(
      `select * from entries
       where account_id = $1 and ($2::bigint is null or id < $2::bigint)
       order by id desc
       limit $3`,
      [accountId, opts.before ?? null, opts.limit + 1],
    );
    const page = rows.slice(0, opts.limit).map(toEntry);
    const nextCursor = rows.length > opts.limit ? page[page.length - 1]!.id : null;
    return { entries: page, nextCursor };
  }

  async getTransaction(id: string): Promise<Transaction> {
    const { rows } = await this.db.query("select * from transactions where id = $1", [id]);
    if (!rows[0]) throw new LedgerError("not_found", `transaction ${id} not found`);
    return this.loadTransaction(this.db, rows[0]);
  }

  /**
   * Posts a balanced transaction exactly once per idempotency key.
   *
   * Concurrency model (READ COMMITTED):
   *  1. Claim the idempotency key with INSERT ... ON CONFLICT DO NOTHING. A concurrent request
   *     with the same key blocks here until the first one commits or rolls back.
   *  2. Lock the touched accounts with SELECT ... FOR UPDATE in id order, so two transfers in
   *     opposite directions cannot deadlock.
   *  3. Check funds against the locked balances, write entries, update cached balances.
   *  4. The deferred trigger re-checks that every currency balances at COMMIT.
   * Failed postings roll back entirely, so the key can be retried after fixing the cause.
   */
  async postTransaction(input: NewTransaction): Promise<PostResult> {
    validateShape(input.entries);
    const requestHash = hashRequest(input);

    return withTransaction(this.db, async (tx) => {
      const claimed = await tx
        .query(
          `insert into transactions (idempotency_key, request_hash, description, metadata, reverses_transaction_id)
           values ($1, $2, $3, $4, $5)
           on conflict (idempotency_key) do nothing
           returning *`,
          [
            input.idempotencyKey,
            requestHash,
            input.description ?? null,
            input.metadata ?? {},
            input.reversesTransactionId ?? null,
          ],
        )
        .catch((err) => {
          if (isUniqueViolation(err, "transactions_reverses_transaction_id_key")) {
            throw new LedgerError("invalid_state", `transaction ${input.reversesTransactionId} is already reversed`);
          }
          throw err;
        });

      if (!claimed.rows[0]) {
        const { rows } = await tx.query("select * from transactions where idempotency_key = $1", [
          input.idempotencyKey,
        ]);
        const existing = rows[0];
        if (existing.request_hash !== requestHash) {
          throw new LedgerError(
            "idempotency_key_reused",
            "this Idempotency-Key was already used with a different request body",
          );
        }
        return { transaction: await this.loadTransaction(tx, existing), replayed: true };
      }

      const txRow = claimed.rows[0];
      const accounts = await lockAccounts(tx, input.entries);
      validateAgainstAccounts(input.entries, accounts);
      const balances = applyEntries(input.entries, accounts);

      await tx.query(
        `insert into entries (transaction_id, account_id, currency, direction, amount)
         select $1, * from unnest($2::uuid[], $3::char(3)[], $4::entry_direction[], $5::bigint[])`,
        [
          txRow.id,
          input.entries.map((e) => e.accountId),
          input.entries.map((e) => e.currency),
          input.entries.map((e) => e.direction),
          input.entries.map((e) => e.amount.toString()),
        ],
      );
      await tx.query(
        `update accounts a
         set balance = v.balance, version = a.version + 1
         from unnest($1::uuid[], $2::bigint[]) as v(id, balance)
         where a.id = v.id`,
        [[...balances.keys()], [...balances.values()].map(String)],
      );

      const transaction = await this.loadTransaction(tx, txRow);
      // Transactional outbox: the event commits or rolls back together with the posting.
      await tx.query(
        "insert into outbox_events (event_type, aggregate_id, payload) values ('transaction.posted', $1, $2)",
        [transaction.id, transaction],
      );
      return { transaction, replayed: false };
    });
  }

  /**
   * Posts the mirror image of a transaction: same accounts and amounts, opposite directions.
   * Funds checks still apply, so reversing a payment the merchant already spent fails with
   * insufficient_funds instead of silently overdrawing them.
   */
  async reverseTransaction(input: {
    transactionId: string;
    idempotencyKey: string;
    description?: string | null;
  }): Promise<PostResult> {
    const original = await this.getTransaction(input.transactionId);
    return this.postTransaction({
      idempotencyKey: input.idempotencyKey,
      description: input.description ?? `Reversal of ${original.id}`,
      metadata: { reversal: true },
      reversesTransactionId: original.id,
      entries: original.entries.map((e) => ({
        accountId: e.accountId,
        currency: e.currency,
        direction: e.direction === "debit" ? "credit" : "debit",
        amount: BigInt(e.amount),
      })),
    });
  }

  /** Per currency, total debits and credits over every entry. Equal totals = the books balance. */
  async trialBalance(q: Db | Tx = this.db): Promise<TrialBalanceLine[]> {
    const { rows } = await q.query(`
      select currency,
             coalesce(sum(amount) filter (where direction = 'debit'), 0)::text as debits,
             coalesce(sum(amount) filter (where direction = 'credit'), 0)::text as credits
      from entries
      group by currency
      order by currency`);
    return rows.map((r) => ({ currency: r.currency, debits: r.debits, credits: r.credits, balanced: r.debits === r.credits }));
  }

  /** Accounts whose cached balance disagrees with the sum of their entries. Should be empty. */
  async reconcile(q: Db | Tx = this.db): Promise<BalanceMismatch[]> {
    const { rows } = await q.query(`
      select a.id, a.code, a.balance as cached,
             coalesce(sum(case when e.direction::text = a.normal_balance::text
                               then e.amount else -e.amount end), 0) as computed
      from accounts a
      left join entries e on e.account_id = a.id
      group by a.id
      having a.balance <> coalesce(sum(case when e.direction::text = a.normal_balance::text
                                            then e.amount else -e.amount end), 0)
      order by a.code`);
    return rows.map((r) => ({
      accountId: r.id,
      code: r.code,
      cachedBalance: String(r.cached),
      computedBalance: String(r.computed),
    }));
  }

  private async loadTransaction(q: Db | Tx, row: Record<string, any>): Promise<Transaction> {
    const { rows } = await q.query("select * from entries where transaction_id = $1 order by id", [row.id]);
    return {
      id: row.id,
      idempotencyKey: row.idempotency_key,
      description: row.description,
      metadata: row.metadata,
      reversesTransactionId: row.reverses_transaction_id ?? null,
      createdAt: iso(row.created_at),
      entries: rows.map(toEntry),
    };
  }
}

function validateShape(entries: NewEntry[]): void {
  if (entries.length < 2 || entries.length > MAX_ENTRIES) {
    throw new LedgerError("validation_failed", `a transaction needs between 2 and ${MAX_ENTRIES} entries`);
  }
  if (entries.some((e) => e.amount <= 0n)) {
    throw new LedgerError("validation_failed", "entry amounts must be positive");
  }
  const net = new Map<string, bigint>();
  for (const e of entries) {
    net.set(e.currency, (net.get(e.currency) ?? 0n) + (e.direction === "debit" ? e.amount : -e.amount));
  }
  const unbalanced = [...net].filter(([, v]) => v !== 0n).map(([currency, v]) => ({ currency, net: String(v) }));
  if (unbalanced.length) {
    throw new LedgerError("unbalanced_transaction", "debits must equal credits in every currency", unbalanced);
  }
}

async function lockAccounts(tx: Tx, entries: NewEntry[]): Promise<Map<string, Record<string, any>>> {
  const ids = [...new Set(entries.map((e) => e.accountId))];
  const { rows } = await tx.query("select * from accounts where id = any($1::uuid[]) order by id for update", [ids]);
  const byId = new Map(rows.map((r) => [r.id as string, r]));
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length) throw new LedgerError("not_found", "unknown account(s)", { accountIds: missing });
  return byId;
}

function validateAgainstAccounts(entries: NewEntry[], accounts: Map<string, Record<string, any>>): void {
  const wrong = entries.filter((e) => accounts.get(e.accountId)!.currency !== e.currency);
  if (wrong.length) {
    throw new LedgerError(
      "currency_mismatch",
      "entry currency must match the account currency",
      wrong.map((e) => ({ accountId: e.accountId, entryCurrency: e.currency, accountCurrency: accounts.get(e.accountId)!.currency })),
    );
  }
}

/** Returns the new balance of every touched account, rejecting overdrafts. */
function applyEntries(entries: NewEntry[], accounts: Map<string, Record<string, any>>): Map<string, bigint> {
  const balances = new Map<string, bigint>();
  for (const e of entries) {
    const acc = accounts.get(e.accountId)!;
    const current = balances.get(e.accountId) ?? BigInt(acc.balance);
    const delta = e.direction === (acc.normal_balance as Direction) ? e.amount : -e.amount;
    balances.set(e.accountId, current + delta);
  }
  const overdrawn = [...balances].filter(([id, bal]) => bal < 0n && !accounts.get(id)!.allow_negative);
  if (overdrawn.length) {
    throw new LedgerError(
      "insufficient_funds",
      "posting would overdraw an account that does not allow negative balances",
      overdrawn.map(([id]) => ({ accountId: id, available: String(accounts.get(id)!.balance) })),
    );
  }
  return balances;
}

/** Canonical (key-sorted) JSON, so the same logical request always hashes the same. */
function hashRequest(input: NewTransaction): string {
  const canonical = canonicalize({
    description: input.description ?? null,
    metadata: input.metadata ?? {},
    reversesTransactionId: input.reversesTransactionId ?? null,
    entries: input.entries.map((e) => ({ ...e, amount: e.amount.toString() })),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function canonicalize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize((value as any)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function isUniqueViolation(err: unknown, constraint: string): boolean {
  const e = err as { code?: string; constraint?: string };
  return e.code === "23505" && e.constraint === constraint;
}

const iso = (d: Date | string) => new Date(d).toISOString();

function toAccount(r: Record<string, any>): Account {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    currency: r.currency,
    normalBalance: r.normal_balance,
    allowNegative: r.allow_negative,
    balance: String(r.balance),
    version: String(r.version),
    createdAt: iso(r.created_at),
  };
}

function toEntry(r: Record<string, any>): Entry {
  return {
    id: String(r.id),
    transactionId: r.transaction_id,
    accountId: r.account_id,
    currency: r.currency,
    direction: r.direction,
    amount: String(r.amount),
    createdAt: iso(r.created_at),
  };
}
