import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { run } from "../src/cli.ts";
import { Monitor, parseConfig } from "../src/monitor.ts";
import { createPulseServer, sendAlerts } from "../src/server.ts";

const T0 = Date.parse("2026-03-14T00:00:00Z");

async function listen(server: ReturnType<typeof createServer>): Promise<string> {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("http server", () => {
  it("accepts pings, reports status and health", async () => {
    let now = T0;
    const { jobs } = parseConfig({ jobs: [{ name: "sync", every: "5m", grace: "1m" }] });
    const monitor = new Monitor(jobs, undefined, T0);
    const server = createPulseServer(monitor, { token: "s3cret", now: () => now });
    const url = await listen(server);
    const auth = { authorization: "Bearer s3cret" };
    try {
      assert.equal((await fetch(`${url}/ping/sync`)).status, 401);
      assert.equal(
        (await fetch(`${url}/ping/sync`, { headers: { authorization: "Bearer nope!!" } })).status,
        401,
      );
      assert.equal((await fetch(`${url}/ping/unknown`, { headers: auth })).status, 404);
      assert.equal(
        (await fetch(`${url}/ping/sync`, { method: "DELETE", headers: auth })).status,
        405,
      );
      const ok = await fetch(`${url}/ping/sync/`, { method: "POST", headers: auth });
      assert.deepEqual(await ok.json(), { ok: true, job: "sync", ping: "success" });
      assert.equal((await fetch(`${url}/ping/sync/start`, { headers: auth })).status, 200);

      const status = (await (await fetch(`${url}/status`, { headers: auth })).json()) as {
        jobs: { state: string }[];
      };
      assert.equal(status.jobs[0]?.state, "ok");
      assert.equal((await fetch(`${url}/status`)).status, 401);
      assert.equal((await fetch(`${url}/healthz`)).status, 200);
      now = T0 + 10 * 60_000;
      const health = await fetch(`${url}/healthz`);
      assert.equal(health.status, 503);
      assert.deepEqual(await health.json(), { ok: false, down: 1 });
      assert.equal((await fetch(`${url}/nope`)).status, 404);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it("posts alerts to webhooks and collects delivery errors", async () => {
    const received: unknown[] = [];
    const hook = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        received.push(JSON.parse(body));
        response.writeHead(request.url === "/fail" ? 500 : 204).end();
      });
    });
    const url = await listen(hook);
    try {
      const transition = {
        job: "sync",
        from: "ok",
        to: "late",
        detail: "no success for 6m",
        at: "2026-03-14T00:07:00.000Z",
      } as const;
      const errors = await sendAlerts(
        [`${url}/hook`, `${url}/fail`, "http://127.0.0.1:1/x"],
        [transition],
      );
      assert.equal(received.length, 2);
      assert.deepEqual(received[0], {
        ...transition,
        status: "down",
        text: "Job 'sync' is late: no success for 6m",
      });
      assert.equal(errors.length, 2);
      assert.match(errors[0] ?? "", /HTTP 500$/);
    } finally {
      await new Promise((done) => hook.close(done));
    }
  });
});

describe("cli", () => {
  function cli(
    argv: string[],
    cwd: string,
    extra: Partial<Parameters<typeof run>[1] & object> = {},
  ) {
    let stdout = "";
    let stderr = "";
    const done = run(argv, {
      stdout: (t) => {
        stdout += t;
      },
      stderr: (t) => {
        stderr += t;
      },
      cwd,
      env: {},
      ...extra,
    });
    return { done, out: () => stdout, err: () => stderr };
  }

  it("serves, receives a ping from the client command and checks once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "owl-pulse-cli-"));
    writeFileSync(
      join(dir, "cron-pulse.json"),
      JSON.stringify({ jobs: [{ name: "sync", every: "5m" }], token: "tok" }),
    );
    let stop = () => {};
    const until = new Promise<void>((resolve) => {
      stop = resolve;
    });
    const serve = cli(["serve", "--port", "0"], dir, { until });
    while (!serve.out().includes("listening")) await new Promise((r) => setTimeout(r, 10));
    const url = /http:\/\/\S+/.exec(serve.out())?.[0] as string;

    const denied = cli(["ping", "sync", "--url", url], dir);
    assert.equal(await denied.done, 1);
    assert.match(denied.err(), /HTTP 401/);
    const ping = cli(["ping", "sync", "--url", url], dir, { env: { OWL_CRON_PULSE_TOKEN: "tok" } });
    assert.equal(await ping.done, 0);
    assert.equal(ping.out(), "Pinged sync (success)\n");
    stop();
    assert.equal(await serve.done, 0);

    const check = cli(["check", "--json"], dir);
    assert.equal(await check.done, 0);
    assert.equal(JSON.parse(check.out()).jobs[0].state, "ok");
    const status = cli(["status"], dir);
    await status.done;
    assert.match(status.out(), /^OK {6}sync {2}last success/);
  });

  it("returns usage errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "owl-pulse-cli-"));
    assert.equal(await cli([], dir).done, 2);
    assert.equal(await cli(["status"], dir).done, 2);
    assert.equal(await cli(["ping"], dir).done, 2);
    assert.equal(await cli(["ping", "a", "maybe"], dir).done, 2);
    assert.equal(await cli(["launch"], dir).done, 2);
  });
});
