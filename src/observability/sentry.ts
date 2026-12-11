import * as Sentry from "@sentry/node";

let enabled = false;

/** Error reporting. A no-op unless SENTRY_DSN is set, so local runs and tests send nothing. */
export function initSentry(component: string): void {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) return;
  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? "development",
    release: process.env.APP_VERSION,
    // Errors only. Request bodies hold account ids and amounts, and headers hold API keys,
    // so none of them are attached.
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [] },
    tracesSampleRate: 0,
    initialScope: { tags: { component } },
  });
  enabled = true;
}

export function reportError(err: unknown, context: Record<string, unknown> = {}): void {
  if (enabled) Sentry.captureException(err, { extra: context });
}

export async function flushSentry(): Promise<void> {
  if (enabled) await Sentry.flush(2_000);
}
