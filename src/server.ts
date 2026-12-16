import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isDown, type Monitor, type PingKind, type Transition } from "./monitor.ts";

export interface AlertPayload extends Transition {
  status: "down" | "recovered";
  text: string;
}

export function alertPayload(t: Transition): AlertPayload {
  const down = isDown(t.to);
  return {
    ...t,
    status: down ? "down" : "recovered",
    text: down ? `Job '${t.job}' is ${t.to}: ${t.detail}` : `Job '${t.job}' recovered (${t.to})`,
  };
}

/** Posts each transition to each webhook; returns the delivery errors. */
export async function sendAlerts(
  webhooks: string[],
  transitions: Transition[],
  fetcher: typeof fetch = fetch,
): Promise<string[]> {
  const errors: string[] = [];
  for (const transition of transitions) {
    for (const url of webhooks) {
      try {
        const response = await fetcher(url, {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": "owl-cron-pulse" },
          body: JSON.stringify(alertPayload(transition)),
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) errors.push(`${new URL(url).host}: HTTP ${response.status}`);
      } catch (error) {
        errors.push(`${new URL(url).host}: ${(error as Error).message}`);
      }
    }
  }
  return errors;
}

function authorized(request: IncomingMessage, token: string | undefined): boolean {
  if (!token) return true;
  const given = Buffer.from((request.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(`${JSON.stringify(body)}\n`);
}

export interface ServerOptions {
  token?: string;
  now?: () => number;
}

/**
 * HTTP API:
 *   GET|POST /ping/<job>[/start|/fail]   register a heartbeat
 *   GET /status                          every job with its state
 *   GET /healthz                         200 when no job is down, else 503
 */
export function createPulseServer(monitor: Monitor, options: ServerOptions = {}): Server {
  const now = options.now ?? Date.now;
  return createServer((request, response) => {
    const path =
      new URL(request.url ?? "/", "http://localhost").pathname.replace(/\/+$/, "") || "/";
    const ping = /^\/ping\/([^/]+)(?:\/(start|fail))?$/.exec(path);
    if (ping) {
      if (request.method !== "GET" && request.method !== "POST")
        return send(response, 405, { error: "method not allowed" });
      if (!authorized(request, options.token))
        return send(response, 401, { error: "unauthorized" });
      const kind = (ping[2] ?? "success") as PingKind;
      const name = decodeURIComponent(ping[1] as string);
      if (!monitor.ping(name, kind, now()))
        return send(response, 404, { error: `unknown job '${name}'` });
      return send(response, 200, { ok: true, job: name, ping: kind });
    }
    if (request.method !== "GET") return send(response, 405, { error: "method not allowed" });
    if (path === "/status") {
      if (!authorized(request, options.token))
        return send(response, 401, { error: "unauthorized" });
      return send(response, 200, { jobs: monitor.status(now()) });
    }
    if (path === "/healthz") {
      const down = monitor.status(now()).filter((s) => isDown(s.state)).length;
      return send(response, down ? 503 : 200, { ok: down === 0, down });
    }
    return send(response, 404, { error: "not found" });
  });
}
