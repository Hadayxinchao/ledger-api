/** Minimal read-only HTTP client for the ledger API, used by the MCP server. */
export class LedgerApiClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey?: string,
  ) {}

  async get<T = unknown>(path: string, query: Record<string, string | number | undefined> = {}): Promise<T> {
    const url = new URL(path, this.baseUrl);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));

    const res = await fetch(url, {
      headers: this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {},
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } | string };
    if (!res.ok) {
      // Ledger errors are { error: { code, message } }; framework errors (e.g. unknown route) differ.
      const err = typeof body.error === "object" ? body.error : {};
      throw new LedgerApiError(res.status, err.code ?? `http_${res.status}`, err.message ?? res.statusText);
    }
    return body as T;
  }
}

export class LedgerApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
