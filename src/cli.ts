import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { formatStatus, isDown, Monitor, parseConfig, VERSION } from "./monitor.ts";
import { createPulseServer, sendAlerts } from "./server.ts";

const HELP = `Usage: owl-cron-pulse <command> [options]

Commands:
  serve                 Receive heartbeats over HTTP and check jobs continuously
  check                 Evaluate jobs once, send alerts, exit 1 if a job is down
  status                Print the state of every job
  ping <job> [kind]     Send a heartbeat to a server (kind: success, start, fail)

Options:
  -c, --config <file>   Configuration file (default: ./cron-pulse.json)
  -p, --port <n>        Port for serve (default 8787)
      --host <addr>     Address for serve (default 127.0.0.1)
      --url <url>       Server URL for ping (default http://127.0.0.1:8787)
      --json            Print status as JSON

The shared token is read from the configuration or from OWL_CRON_PULSE_TOKEN.
Exit codes: 0 ok, 1 a job is down or the request failed, 2 usage error.
`;

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  cwd: string;
  env: Record<string, string | undefined>;
  /** Resolves when serve must stop; never resolves by default. */
  until?: Promise<void>;
}

const defaultIO: CliIO = {
  stdout: (t) => process.stdout.write(t),
  stderr: (t) => process.stderr.write(t),
  cwd: process.cwd(),
  env: process.env,
};

export async function run(argv: string[], io: CliIO = defaultIO): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        config: { type: "string", short: "c", default: "cron-pulse.json" },
        port: { type: "string", short: "p", default: "8787" },
        host: { type: "string", default: "127.0.0.1" },
        url: { type: "string", default: "http://127.0.0.1:8787" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
      },
    });
  } catch (error) {
    io.stderr(`${(error as Error).message}\n`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (values.version) {
    io.stdout(`${VERSION}\n`);
    return 0;
  }
  if (values.help || !command) {
    io.stdout(HELP);
    return values.help ? 0 : 2;
  }
  const envToken = io.env.OWL_CRON_PULSE_TOKEN;

  if (command === "ping") {
    const [job, kind = "success"] = rest;
    if (!job || !["success", "start", "fail"].includes(kind)) {
      io.stderr("ping needs a job name and an optional kind: success, start or fail\n");
      return 2;
    }
    const suffix = kind === "success" ? "" : `/${kind}`;
    try {
      const response = await fetch(
        `${String(values.url).replace(/\/+$/, "")}/ping/${encodeURIComponent(job)}${suffix}`,
        {
          method: "POST",
          headers: envToken ? { authorization: `Bearer ${envToken}` } : {},
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!response.ok) {
        io.stderr(`Ping rejected: HTTP ${response.status}\n`);
        return 1;
      }
      io.stdout(`Pinged ${job} (${kind})\n`);
      return 0;
    } catch (error) {
      io.stderr(`Ping failed: ${(error as Error).message}\n`);
      return 1;
    }
  }
  if (!["serve", "check", "status"].includes(command)) {
    io.stderr(`Unknown command '${command}'\n\n${HELP}`);
    return 2;
  }

  let monitor: Monitor;
  let webhooks: string[];
  let token: string | undefined;
  let interval: number;
  try {
    const { config, jobs } = parseConfig(
      JSON.parse(readFileSync(resolve(io.cwd, String(values.config)), "utf8")),
    );
    monitor = new Monitor(jobs, resolve(io.cwd, config.stateFile ?? "cron-pulse-state.json"));
    webhooks = config.webhooks ?? [];
    token = config.token ?? envToken;
    interval = (config.checkInterval ?? 30) * 1000;
  } catch (error) {
    io.stderr(`${(error as Error).message}\n`);
    return 2;
  }

  const checkOnce = async (): Promise<void> => {
    const transitions = monitor.check();
    for (const t of transitions)
      io.stdout(`${t.at} ${t.job}: ${t.from} -> ${t.to} (${t.detail})\n`);
    for (const error of await sendAlerts(webhooks, transitions))
      io.stderr(`alert not delivered: ${error}\n`);
  };

  if (command === "status" || command === "check") {
    if (command === "check") await checkOnce();
    const statuses = monitor.status();
    io.stdout(
      values.json ? `${JSON.stringify({ jobs: statuses }, null, 2)}\n` : formatStatus(statuses),
    );
    return command === "check" && statuses.some((s) => isDown(s.state)) ? 1 : 0;
  }

  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    io.stderr("--port must be an integer between 0 and 65535\n");
    return 2;
  }
  const server = createPulseServer(monitor, token ? { token } : {});
  await new Promise<void>((done) => server.listen(port, String(values.host), done));
  const address = server.address();
  io.stdout(
    `owl-cron-pulse listening on http://${values.host}:${typeof address === "object" && address ? address.port : port}\n`,
  );
  await checkOnce();
  const timer = setInterval(() => void checkOnce(), interval);
  await (io.until ??
    new Promise<void>((stop) => process.once("SIGINT", stop).once("SIGTERM", stop)));
  clearInterval(timer);
  await new Promise((done) => server.close(done));
  return 0;
}
