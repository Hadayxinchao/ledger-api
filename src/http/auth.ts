import { createHash, timingSafeEqual } from "node:crypto";
import type { onRequestHookHandler } from "fastify";

const digest = (s: string) => createHash("sha256").update(s).digest();

/**
 * Static bearer-token auth for service-to-service calls. Tokens are compared as SHA-256
 * digests with timingSafeEqual, so neither content nor length leaks through timing.
 */
export function requireApiKey(keys: string[], publicPaths: Set<string>): onRequestHookHandler {
  const allowed = keys.map(digest);
  return async (req, reply) => {
    if (publicPaths.has(req.url.split("?")[0]!)) return;
    const header = req.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    const presented = digest(token);
    if (!token || !allowed.some((k) => timingSafeEqual(k, presented))) {
      return reply
        .status(401)
        .header("www-authenticate", "Bearer")
        .send({ error: { code: "unauthorized", message: "missing or invalid API key" } });
    }
  };
}
