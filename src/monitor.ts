import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  type CronExpression,
  formatDuration,
  nextRun,
  parseCron,
  parseDuration,
} from "./schedule.ts";

export const VERSION = "0.1.0";

export type JobState = "new" | "ok" | "running" | "late" | "stalled" | "failed";
export type PingKind = "success" | "start" | "fail";

export interface JobConfig {
  name: string;
  /** Interval between runs (`5m`), or use `cron`. */
  every?: string;
  /** 5-field cron expression evaluated in UTC. */
  cron?: string;
  /** Tolerated delay after the expected run (default 5m). */
  grace?: string;
  /** Longest accepted run after a start ping (default: no limit). */
  maxRuntime?: string;
}

export interface Config {
  jobs: JobConfig[];
  /** URLs that receive a JSON POST on every state change. */
  webhooks?: string[];
  /** Shared secret expected as `Authorization: Bearer <token>` on pings. */
  token?: string;
  /** State file (default ./cron-pulse-state.json). */
  stateFile?: string;
  /** Seconds between checks in serve mode (default 30). */
  checkInterval?: number;
}

export interface Job {
  name: string;
  intervalMs?: number;
  cron?: CronExpression;
  graceMs: number;
  maxRuntimeMs?: number;
}

export interface JobRecord {
  /** First time the monitor saw the job, used until the first ping. */
  since: number;
  lastSuccess?: number;
  lastStart?: number;
  lastFail?: number;
  /** State reported by the last check, to detect transitions. */
  state: JobState;
}

export interface JobStatus {
  name: string;
  state: JobState;
  detail: string;
  lastSuccess?: string;
  expectedBy?: string;
}

export interface Transition {
  job: string;
  from: JobState;
  to: JobState;
  detail: string;
  at: string;
}

const DOWN: JobState[] = ["late", "stalled", "failed"];
export const isDown = (state: JobState): boolean => DOWN.includes(state);

export function parseConfig(input: unknown): { config: Config; jobs: Job[] } {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    throw new Error("Configuration must be an object");
  const config = input as Config;
  if (!Array.isArray(config.jobs) || config.jobs.length === 0)
    throw new Error("Configuration needs a non-empty 'jobs' array");
  const names = new Set<string>();
  const jobs = config.jobs.map((raw, index) => {
    if (typeof raw?.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw.name))
      throw new Error(`jobs[${index}].name must use letters, digits, '.', '_' or '-'`);
    if (names.has(raw.name)) throw new Error(`Job '${raw.name}' is defined twice`);
    names.add(raw.name);
    if ((raw.every === undefined) === (raw.cron === undefined))
      throw new Error(`Job '${raw.name}' needs exactly one of 'every' or 'cron'`);
    try {
      const job: Job = { name: raw.name, graceMs: parseDuration(raw.grace ?? "5m") };
      if (raw.every !== undefined) job.intervalMs = parseDuration(raw.every);
      if (raw.cron !== undefined) job.cron = parseCron(raw.cron);
      if (raw.maxRuntime !== undefined) job.maxRuntimeMs = parseDuration(raw.maxRuntime);
      return job;
    } catch (error) {
      throw new Error(`Job '${raw.name}': ${(error as Error).message}`);
    }
  });
  for (const url of config.webhooks ?? []) {
    if (typeof url !== "string" || !/^https?:\/\//.test(url))
      throw new Error(`Invalid webhook URL '${url}'`);
  }
  return { config, jobs };
}

/** Deadline of the run that follows the last success (or first sighting). */
export function deadline(job: Job, record: JobRecord): number {
  const base = record.lastSuccess ?? record.since;
  const expected = job.cron ? nextRun(job.cron, base) : base + (job.intervalMs as number);
  return expected + job.graceMs;
}

/** Pure state computation for one job at instant `now`. */
export function evaluate(job: Job, record: JobRecord, now: number): JobStatus {
  const status: JobStatus = { name: job.name, state: "new", detail: "waiting for the first ping" };
  if (record.lastSuccess !== undefined)
    status.lastSuccess = new Date(record.lastSuccess).toISOString();
  const due = deadline(job, record);
  status.expectedBy = new Date(due).toISOString();
  const lastEnd = Math.max(record.lastSuccess ?? 0, record.lastFail ?? 0);
  const running = record.lastStart !== undefined && record.lastStart > lastEnd;

  if (record.lastFail !== undefined && record.lastFail > (record.lastSuccess ?? 0) && !running) {
    status.state = "failed";
    status.detail = `reported a failure ${formatDuration(now - record.lastFail)} ago`;
  } else if (
    running &&
    job.maxRuntimeMs !== undefined &&
    now - (record.lastStart as number) > job.maxRuntimeMs
  ) {
    status.state = "stalled";
    status.detail = `started ${formatDuration(now - (record.lastStart as number))} ago, limit ${formatDuration(job.maxRuntimeMs)}`;
  } else if (now > due) {
    status.state = "late";
    status.detail = `no success for ${formatDuration(now - (record.lastSuccess ?? record.since))}, expected ${formatDuration(now - due)} ago`;
  } else if (running) {
    status.state = "running";
    status.detail = `started ${formatDuration(now - (record.lastStart as number))} ago`;
  } else if (record.lastSuccess !== undefined) {
    status.state = "ok";
    status.detail = `last success ${formatDuration(now - record.lastSuccess)} ago`;
  }
  return status;
}

export class Monitor {
  readonly jobs: Map<string, Job>;
  private records: Record<string, JobRecord> = {};
  private readonly stateFile: string | undefined;

  constructor(jobs: Job[], stateFile?: string, now: number = Date.now()) {
    this.jobs = new Map(jobs.map((job) => [job.name, job]));
    this.stateFile = stateFile;
    if (stateFile && existsSync(stateFile)) {
      const saved = JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, JobRecord>;
      for (const name of this.jobs.keys()) if (saved[name]) this.records[name] = saved[name];
    }
    for (const name of this.jobs.keys()) this.records[name] ??= { since: now, state: "new" };
  }

  record(name: string): JobRecord | undefined {
    return this.records[name];
  }

  /** Registers a ping; returns false when the job is unknown. */
  ping(name: string, kind: PingKind, now: number = Date.now()): boolean {
    const record = this.records[name];
    if (!record) return false;
    if (kind === "success") record.lastSuccess = now;
    else if (kind === "start") record.lastStart = now;
    else record.lastFail = now;
    this.save();
    return true;
  }

  status(now: number = Date.now()): JobStatus[] {
    return [...this.jobs.values()].map((job) =>
      evaluate(job, this.records[job.name] as JobRecord, now),
    );
  }

  /** Evaluates every job and returns the changes into or out of a down state. */
  check(now: number = Date.now()): Transition[] {
    const transitions: Transition[] = [];
    for (const status of this.status(now)) {
      const record = this.records[status.name] as JobRecord;
      const from = record.state;
      if (from === status.state) continue;
      record.state = status.state;
      if (isDown(status.state) || isDown(from))
        transitions.push({
          job: status.name,
          from,
          to: status.state,
          detail: status.detail,
          at: new Date(now).toISOString(),
        });
    }
    this.save();
    return transitions;
  }

  private save(): void {
    if (!this.stateFile) return;
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const tmp = `${this.stateFile}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.records, null, 2)}\n`);
    renameSync(tmp, this.stateFile);
  }
}

export function formatStatus(statuses: JobStatus[]): string {
  const width = Math.max(...statuses.map((s) => s.name.length), 3);
  return `${statuses.map((s) => `${s.state.toUpperCase().padEnd(8)}${s.name.padEnd(width + 2)}${s.detail}`).join("\n")}\n`;
}
