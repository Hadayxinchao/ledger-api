export type LedgerErrorCode =
  | "validation_failed"
  | "not_found"
  | "unbalanced_transaction"
  | "currency_mismatch"
  | "insufficient_funds"
  | "idempotency_key_reused"
  | "duplicate_account_code"
  | "invalid_state";

const STATUS: Record<LedgerErrorCode, number> = {
  validation_failed: 400,
  not_found: 404,
  unbalanced_transaction: 422,
  currency_mismatch: 422,
  insufficient_funds: 422,
  idempotency_key_reused: 409,
  duplicate_account_code: 409,
  invalid_state: 409,
};

export class LedgerError extends Error {
  readonly status: number;

  constructor(
    readonly code: LedgerErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "LedgerError";
    this.status = STATUS[code];
  }
}
