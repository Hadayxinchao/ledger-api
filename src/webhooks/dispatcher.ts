import { withTransaction, type Db } from "../db/pool.js";
import { sign } from "./webhooks.js";

export interface DispatcherOptions {
  batchSize?: number;
  /** Attempts before a delivery is marked dead. */
  maxAttempts?: number;
  /** First retry delay; doubles each attempt, capped at maxDelayMs, with full jitter. */
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** How long a claimed delivery stays owned by this worker. Must exceed requestTimeoutMs. */
  leaseMs?: number;
  requestTimeoutMs?: number;
  onResult?: (result: DeliveryResult) => void;
  now?: () => number;
}

export interface DeliveryResult {
  deliveryId: string;
  outcome: "succeeded" | "retry" | "dead";
  attempts: number;
  statusCode: number | null;
}

interface Claimed {
  id: string;
  attempts: number;
  event_id: string;
  event_type: string;
  payload: unknown;
  event_created_at: Date;
  url: string;
  secret: string;
}

export class WebhookDispatcher {
  private readonly o: Required<Omit<DispatcherOptions, "onResult">> & Pick<DispatcherOptions, "onResult">;

  constructor(
    private readonly db: Db,
    opts: DispatcherOptions = {},
  ) {
    this.o = {
      batchSize: 50,
      maxAttempts: 8,
      baseDelayMs: 5_000,
      maxDelayMs: 6 * 60 * 60 * 1000,
      leaseMs: 60_000,
      requestTimeoutMs: 10_000,
      now: Date.now,
      ...opts,
    };
  }

  /** One polling cycle. Returns how much work was done, so the worker can back off when idle. */
  async runOnce(): Promise<{ fannedOut: number; delivered: number }> {
    const fannedOut = await this.fanOut();
    const delivered = await this.deliverDue();
    return { fannedOut, delivered };
  }

  /** Turns new outbox events into one delivery per subscribed, active endpoint. */
  async fanOut(): Promise<number> {
    return withTransaction(this.db, async (tx) => {
      const { rowCount } = await tx.query(
        `with batch as (
           select id, event_type from outbox_events
           where fanned_out_at is null
           order by id
           limit $1
           for update skip locked
         ), deliveries as (
           insert into webhook_deliveries (event_id, endpoint_id)
           select b.id, w.id
           from batch b
           join webhook_endpoints w on w.active and b.event_type = any (w.event_types)
           on conflict do nothing
         )
         update outbox_events set fanned_out_at = now()
         where id in (select id from batch)`,
        [this.o.batchSize],
      );
      return rowCount ?? 0;
    });
  }

  /**
   * Claims due deliveries with FOR UPDATE SKIP LOCKED plus a lease, then sends them outside
   * any database transaction. Several workers can run side by side without sending twice.
   */
  async deliverDue(): Promise<number> {
    const claimed = await this.claim();
    await Promise.all(claimed.map((d) => this.deliver(d)));
    return claimed.length;
  }

  async claim(): Promise<Claimed[]> {
    const { rows } = await this.db.query<Claimed>(
      `with claimed as (
         update webhook_deliveries d
         set locked_until = now() + make_interval(secs => $2 / 1000.0), attempts = d.attempts + 1
         where d.id in (
           select id from webhook_deliveries
           where status = 'pending'
             and next_attempt_at <= now()
             and (locked_until is null or locked_until < now())
           order by next_attempt_at
           limit $1
           for update skip locked
         )
         returning d.id, d.attempts, d.event_id, d.endpoint_id
       )
       select c.id, c.attempts, c.event_id, e.event_type, e.payload,
              e.created_at as event_created_at, w.url, w.secret
       from claimed c
       join outbox_events e on e.id = c.event_id
       join webhook_endpoints w on w.id = c.endpoint_id`,
      [this.o.batchSize, this.o.leaseMs],
    );
    return rows;
  }

  private async deliver(d: Claimed): Promise<void> {
    const body = JSON.stringify({
      id: String(d.event_id),
      type: d.event_type,
      createdAt: new Date(d.event_created_at).toISOString(),
      data: d.payload,
    });
    const timestamp = Math.floor(this.o.now() / 1000);

    let statusCode: number | null = null;
    let error: string | null = null;
    try {
      const res = await fetch(d.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "ledger-api-webhooks/1",
          "ledger-event-id": String(d.event_id),
          "ledger-event-type": d.event_type,
          "ledger-signature": sign(d.secret, body, timestamp),
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(this.o.requestTimeoutMs),
      });
      statusCode = res.status;
      await res.body?.cancel();
      if (!res.ok) error = `HTTP ${res.status}`;
    } catch (err) {
      error = (err as Error).name === "TimeoutError" ? "timeout" : String((err as Error).message ?? err);
    }

    const attempts = Number(d.attempts);
    if (!error) {
      await this.db.query(
        `update webhook_deliveries
         set status = 'succeeded', delivered_at = now(), locked_until = null,
             last_status_code = $2, last_error = null
         where id = $1`,
        [d.id, statusCode],
      );
      this.o.onResult?.({ deliveryId: String(d.id), outcome: "succeeded", attempts, statusCode });
      return;
    }

    const dead = attempts >= this.o.maxAttempts;
    await this.db.query(
      `update webhook_deliveries
       set status = $2::delivery_status, locked_until = null, last_status_code = $3, last_error = $4,
           next_attempt_at = now() + make_interval(secs => $5 / 1000.0)
       where id = $1`,
      [d.id, dead ? "dead" : "pending", statusCode, error.slice(0, 500), dead ? 0 : this.backoffMs(attempts)],
    );
    this.o.onResult?.({ deliveryId: String(d.id), outcome: dead ? "dead" : "retry", attempts, statusCode });
  }

  /** Exponential backoff with full jitter: random(0, min(cap, base * 2^(attempt-1))). */
  backoffMs(attempt: number): number {
    const ceiling = Math.min(this.o.maxDelayMs, this.o.baseDelayMs * 2 ** (attempt - 1));
    return Math.floor(Math.random() * ceiling);
  }
}
