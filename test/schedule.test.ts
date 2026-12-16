import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatDuration, nextRun, parseCron, parseDuration } from "../src/schedule.ts";

const at = (iso: string) => Date.parse(iso);
const next = (expr: string, iso: string) =>
  new Date(nextRun(parseCron(expr), at(iso))).toISOString();

describe("durations", () => {
  it("parses and formats", () => {
    assert.equal(parseDuration("90s"), 90_000);
    assert.equal(parseDuration("1h30m"), 5_400_000);
    assert.equal(formatDuration(5_400_000), "1h30m");
    assert.equal(formatDuration(90_061_000), "1d1h");
    assert.equal(formatDuration(0), "0s");
    for (const bad of ["", "5", "5x", "-5m", "0s", "1.5h"]) assert.throws(() => parseDuration(bad));
  });
});

describe("cron", () => {
  it("computes the next run in UTC", () => {
    assert.equal(next("*/15 * * * *", "2026-03-14T10:07:30Z"), "2026-03-14T10:15:00.000Z");
    assert.equal(next("*/15 * * * *", "2026-03-14T10:15:00Z"), "2026-03-14T10:30:00.000Z");
    assert.equal(next("30 2 * * *", "2026-03-14T02:30:00Z"), "2026-03-15T02:30:00.000Z");
    assert.equal(next("0 9 * * 1-5", "2026-03-13T09:00:00Z"), "2026-03-16T09:00:00.000Z");
    assert.equal(next("0 0 1 1 *", "2026-03-14T00:00:00Z"), "2027-01-01T00:00:00.000Z");
    assert.equal(next("0 0 29 2 *", "2026-03-01T00:00:00Z"), "2028-02-29T00:00:00.000Z");
    assert.equal(next("5,35 8-9 * * *", "2026-03-14T08:35:00Z"), "2026-03-14T09:05:00.000Z");
  });

  it("treats day of month and day of week as alternatives when both are set", () => {
    assert.equal(next("0 0 15 * 0", "2026-03-14T12:00:00Z"), "2026-03-15T00:00:00.000Z");
    assert.equal(next("0 0 20 * 7", "2026-03-15T12:00:00Z"), "2026-03-20T00:00:00.000Z");
  });

  it("rejects invalid expressions", () => {
    for (const bad of [
      "* * * *",
      "60 * * * *",
      "* 24 * * *",
      "*/0 * * * *",
      "a * * * *",
      "5-1 * * * *",
    ])
      assert.throws(() => parseCron(bad), Error, bad);
    assert.throws(() => nextRun(parseCron("0 0 31 2 *"), 0), /never runs/);
  });
});
