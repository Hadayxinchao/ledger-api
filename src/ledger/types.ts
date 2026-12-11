export type Direction = "debit" | "credit";

export interface Account {
  id: string;
  code: string;
  name: string;
  currency: string;
  normalBalance: Direction;
  allowNegative: boolean;
  /** Minor units (e.g. cents) as a decimal string, so no precision is lost in JSON. */
  balance: string;
  version: string;
  createdAt: string;
}

export interface Entry {
  id: string;
  transactionId: string;
  accountId: string;
  currency: string;
  direction: Direction;
  amount: string;
  createdAt: string;
}

export interface Transaction {
  id: string;
  idempotencyKey: string;
  description: string | null;
  metadata: Record<string, unknown>;
  reversesTransactionId: string | null;
  createdAt: string;
  entries: Entry[];
}

export interface TrialBalanceLine {
  currency: string;
  debits: string;
  credits: string;
  balanced: boolean;
}

export interface NewAccount {
  code: string;
  name: string;
  currency: string;
  normalBalance: Direction;
  allowNegative?: boolean;
}

export interface NewEntry {
  accountId: string;
  currency: string;
  direction: Direction;
  amount: bigint;
}

export interface NewTransaction {
  idempotencyKey: string;
  description?: string | null;
  metadata?: Record<string, unknown>;
  reversesTransactionId?: string | null;
  entries: NewEntry[];
}

export interface PostResult {
  transaction: Transaction;
  /** True when the idempotency key matched an earlier, identical request. */
  replayed: boolean;
}

export interface BalanceMismatch {
  accountId: string;
  code: string;
  cachedBalance: string;
  computedBalance: string;
}
