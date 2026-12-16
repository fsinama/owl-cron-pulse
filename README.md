<p align="center"><img src="docs/banner.svg" alt="owl-cron-pulse" width="100%"></p>

# owl-cron-pulse

[![CI](https://github.com/fsinama/owl-cron-pulse/actions/workflows/ci.yml/badge.svg)](https://github.com/fsinama/owl-cron-pulse/actions/workflows/ci.yml)

Lightweight heartbeat monitor that alerts when a scheduled job did not run, runs for too long, or reports a failure.

## Problem

A cron job that stops running sends no error: the backup is simply missing the day it is needed. owl-cron-pulse turns that silence into a signal. Each job pings a URL when it succeeds; the monitor knows the schedule and posts to a webhook when a ping is overdue, when a started run never finishes, and again when the job recovers.

## Quick start

```bash
npm install -g github:fsinama/owl-cron-pulse
owl-cron-pulse serve --config cron-pulse.json
```

In the job itself:

```bash
curl -fsS -X POST http://127.0.0.1:8787/ping/backup/start
/usr/local/bin/backup.sh \
  && curl -fsS -X POST http://127.0.0.1:8787/ping/backup \
  || curl -fsS -X POST http://127.0.0.1:8787/ping/backup/fail
```

Without a long-running server, run `owl-cron-pulse check` from cron: it evaluates every job once from the state file, sends the alerts and exits `1` when a job is down.

## Example

`cron-pulse.json`:

```json
{
  "jobs": [
    { "name": "backup", "cron": "0 2 * * *", "grace": "10m", "maxRuntime": "30m" },
    { "name": "sync", "every": "5m", "grace": "1m" }
  ],
  "webhooks": ["https://hooks.example.com/alerts"],
  "stateFile": "cron-pulse-state.json"
}
```

`owl-cron-pulse status`:

```text
LATE    backup  no success for 1d2h, expected 1h50m ago
OK      sync    last success 2m ago
```

Webhook body, sent once when the state changes:

```json
{
  "job": "backup",
  "from": "ok",
  "to": "late",
  "detail": "no success for 1d2h, expected 1h50m ago",
  "at": "2026-03-15T04:00:00.000Z",
  "status": "down",
  "text": "Job 'backup' is late: no success for 1d2h, expected 1h50m ago"
}
```

## Architecture and configuration

```text
src/
  schedule.ts   durations and 5-field cron expressions (next run, UTC)
  monitor.ts    configuration, pure state evaluation, transitions, state file
  server.ts     HTTP API and webhook delivery
  cli.ts        serve, check, status, ping
```

There is no runtime dependency.

### States

| State | Meaning | Down |
| --- | --- | --- |
| `new` | No ping received yet and the first deadline has not passed | no |
| `ok` | Last run succeeded and the next one is not overdue | no |
| `running` | A start ping was received and the run is within its limits | no |
| `late` | No success before the expected run plus `grace` | yes |
| `stalled` | Started longer ago than `maxRuntime` without finishing | yes |
| `failed` | The last finished run reported a failure | yes |

An alert is sent when a job enters a down state or changes between down states, and when it leaves one.

### Configuration

| Key | Meaning |
| --- | --- |
| `jobs[].name` | Letters, digits, `.`, `_`, `-`; used in the ping URL |
| `jobs[].every` | Interval between runs: `90s`, `5m`, `1h30m`, `1d` |
| `jobs[].cron` | 5-field cron expression in UTC (lists, ranges, steps); use instead of `every` |
| `jobs[].grace` | Tolerated delay, default `5m` |
| `jobs[].maxRuntime` | Longest accepted run after a start ping |
| `webhooks` | URLs that receive the JSON alert |
| `token` | Shared secret required as `Authorization: Bearer` on pings and `/status`; `OWL_CRON_PULSE_TOKEN` is used when absent |
| `stateFile` | Default `cron-pulse-state.json` |
| `checkInterval` | Seconds between checks in `serve`, default 30 |

### HTTP API

| Route | Effect |
| --- | --- |
| `GET` or `POST /ping/<job>` | Success heartbeat |
| `GET` or `POST /ping/<job>/start` | Run started |
| `GET` or `POST /ping/<job>/fail` | Run failed |
| `GET /status` | Every job with its state |
| `GET /healthz` | `200` when no job is down, `503` otherwise; no token needed |

The server listens on `127.0.0.1` by default. Put it behind a reverse proxy with TLS before exposing it.

### Development

```bash
npm install
npm run lint
npm test
```

## License

MIT, see [LICENSE](LICENSE).
