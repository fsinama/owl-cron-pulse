import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { formatStatus, Monitor, parseConfig } from "../src/monitor.ts";

const T0 = Date.parse("2026-03-14T00:00:00Z");
const MIN = 60_000;

function monitor(stateFile?: string) {
  const { jobs } = parseConfig({
    jobs: [
      { name: "backup", cron: "0 2 * * *", grace: "10m", maxRuntime: "30m" },
      { name: "sync", every: "5m", grace: "1m" },
    ],
  });
  return new Monitor(jobs, stateFile, T0);
}

const states = (m: Monitor, now: number) =>
  Object.fromEntries(m.status(now).map((s) => [s.name, s.state]));

describe("configuration", () => {
  it("rejects invalid jobs", () => {
    const bad = [
      {},
      { jobs: [] },
      { jobs: [{ name: "a b", every: "5m" }] },
      { jobs: [{ name: "a" }] },
      { jobs: [{ name: "a", every: "5m", cron: "* * * * *" }] },
      {
        jobs: [
          { name: "a", every: "5m" },
          { name: "a", every: "5m" },
        ],
      },
      { jobs: [{ name: "a", every: "soon" }] },
      { jobs: [{ name: "a", every: "5m" }], webhooks: ["ftp://x"] },
    ];
    for (const input of bad) assert.throws(() => parseConfig(input), Error, JSON.stringify(input));
  });
});

describe("monitor", () => {
  it("moves an interval job through new, ok and late", () => {
    const m = monitor();
    assert.equal(states(m, T0).sync, "new");
    assert.equal(states(m, T0 + 6 * MIN + 1).sync, "late");
    m.ping("sync", "success", T0 + 7 * MIN);
    assert.equal(states(m, T0 + 12 * MIN).sync, "ok");
    assert.equal(states(m, T0 + 13 * MIN).sync, "ok");
    const late = m.status(T0 + 13 * MIN + 1).find((s) => s.name === "sync");
    assert.equal(late?.state, "late");
    assert.equal(late?.detail, "no success for 6m, expected 0s ago");
    assert.equal(late?.expectedBy, "2026-03-14T00:13:00.000Z");
  });

  it("follows a cron job with start, stall and failure", () => {
    const m = monitor();
    assert.equal(states(m, T0 + 130 * MIN).backup, "new");
    assert.equal(states(m, T0 + 130 * MIN + 1).backup, "late");
    m.ping("backup", "start", T0 + 120 * MIN);
    assert.equal(states(m, T0 + 125 * MIN).backup, "running");
    assert.equal(states(m, T0 + 151 * MIN).backup, "stalled");
    m.ping("backup", "fail", T0 + 152 * MIN);
    assert.equal(states(m, T0 + 153 * MIN).backup, "failed");
    m.ping("backup", "start", T0 + 154 * MIN);
    m.ping("backup", "success", T0 + 160 * MIN);
    assert.equal(states(m, T0 + 161 * MIN).backup, "ok");
    assert.equal(states(m, T0 + 26 * 60 * MIN + 10 * MIN + 1).backup, "late");
  });

  it("reports only transitions into or out of a down state, once", () => {
    const m = monitor();
    assert.deepEqual(m.check(T0), []);
    m.ping("sync", "success", T0);
    assert.deepEqual(m.check(T0 + MIN), []);
    const down = m.check(T0 + 7 * MIN);
    assert.deepEqual(
      down.map((t) => `${t.job}:${t.from}>${t.to}`),
      ["sync:ok>late"],
    );
    assert.deepEqual(m.check(T0 + 8 * MIN), []);
    m.ping("sync", "success", T0 + 9 * MIN);
    assert.deepEqual(
      m.check(T0 + 9 * MIN).map((t) => `${t.job}:${t.from}>${t.to}`),
      ["sync:late>ok"],
    );
  });

  it("persists records and ignores unknown jobs", () => {
    const file = join(mkdtempSync(join(tmpdir(), "owl-pulse-")), "state", "pulse.json");
    const first = monitor(file);
    assert.equal(first.ping("nope", "success", T0), false);
    first.ping("sync", "success", T0 + MIN);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).sync.lastSuccess, T0 + MIN);
    assert.equal(monitor(file).record("sync")?.lastSuccess, T0 + MIN);
  });

  it("formats a status table", () => {
    const m = monitor();
    m.ping("sync", "success", T0);
    assert.equal(
      formatStatus(m.status(T0 + 2 * MIN)),
      "NEW     backup  waiting for the first ping\nOK      sync    last success 2m ago\n",
    );
  });
});
