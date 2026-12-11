import { createHmac, randomBytes } from "node:crypto";
import { withTransaction, type Db } from "../db/pool.js";
import { LedgerError } from "../ledger/errors.js";

export const EVENT_TYPES = ["transaction.posted", "reconciliation.failed"] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface WebhookEndpoint {
  id: string;
  url: string;
  eventTypes: string[];
  active: boolean;
  createdAt: string;
}

export interface WebhookDelivery {
  id: string;
  eventId: string;
  endpointId: string;
  status: "pending" | "succeeded" | "dead";
  attempts: number;
  nextAttemptAt: string;
  lastStatusCode: number | null;
  lastError: string | null;
  deliveredAt: string | null;
}

/**
 * Signature header: `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
 * Receivers recompute it over the raw body and reject stale timestamps to stop replays.
 */
export function sign(secret: string, body: string, timestamp: number): string {
  const mac = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

export class Webhooks {
  constructor(private readonly db: Db) {}

  async createEndpoint(input: { url: string; eventTypes: string[] }): Promise<WebhookEndpoint & { secret: string }> {
    const secret = `whsec_${randomBytes(24).toString("base64url")}`;
    const { rows } = await this.db.query(
      "insert into webhook_endpoints (url, secret, event_types) values ($1, $2, $3) returning *",
      [input.url, secret, input.eventTypes],
    );
    return { ...toEndpoint(rows[0]), secret };
  }

  async listEndpoints(): Promise<WebhookEndpoint[]> {
    const { rows } = await this.db.query("select * from webhook_endpoints order by created_at");
    return rows.map(toEndpoint);
  }

  async listDeliveries(opts: { status?: string; limit: number }): Promise<WebhookDelivery[]> {
    const { rows } = await this.db.query(
      `select * from webhook_deliveries
       where ($1::delivery_status is null or status = $1::delivery_status)
       order by id desc limit $2`,
      [opts.status ?? null, opts.limit],
    );
    return rows.map(toDelivery);
  }

  /** Re-queues a dead delivery, e.g. after the receiver fixed its outage. */
  async retryDelivery(id: string): Promise<WebhookDelivery> {
    return withTransaction(this.db, async (tx) => {
      const { rows } = await tx.query("select * from webhook_deliveries where id = $1 for update", [id]);
      if (!rows[0]) throw new LedgerError("not_found", `delivery ${id} not found`);
      if (rows[0].status !== "dead") {
        throw new LedgerError("invalid_state", `only dead deliveries can be retried (status is ${rows[0].status})`);
      }
      const updated = await tx.query(
        `update webhook_deliveries
         set status = 'pending', attempts = 0, next_attempt_at = now(), locked_until = null
         where id = $1 returning *`,
        [id],
      );
      return toDelivery(updated.rows[0]);
    });
  }
}

const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);

function toEndpoint(r: Record<string, any>): WebhookEndpoint {
  return { id: r.id, url: r.url, eventTypes: r.event_types, active: r.active, createdAt: iso(r.created_at)! };
}

function toDelivery(r: Record<string, any>): WebhookDelivery {
  return {
    id: String(r.id),
    eventId: String(r.event_id),
    endpointId: r.endpoint_id,
    status: r.status,
    attempts: r.attempts,
    nextAttemptAt: iso(r.next_attempt_at)!,
    lastStatusCode: r.last_status_code,
    lastError: r.last_error,
    deliveredAt: iso(r.delivered_at),
  };
}
