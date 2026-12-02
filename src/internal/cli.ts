/**
 * Everything the `poppy-conformance` command does, with no side effect on import.
 *
 * The bin entry (src/cli.ts) is three lines that call `main` and turn what it returns into an exit
 * code. The split is so this file can be imported by a test: argument parsing is where a CLI goes
 * quietly wrong — a flag that parses to NaN, a stray word swallowed instead of rejected — and a
 * module that runs `main()` the moment it is imported cannot be tested for either.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Harness } from "../harness.ts";
import {
  applyBaseline,
  CHECKS,
  checkSite,
  formatReport,
  formatSiteReport,
  parseBaseline,
  SCENARIOS,
  type ScenarioResult,
  scenarioVersion,
  siteExitCode,
  summarize,
} from "../index.ts";

export const USAGE = `Usage:
  poppy-conformance list
  poppy-conformance agent --command "<command>" [options]
  poppy-conformance site <domain|origin> [options]

agent runs your Personal Agent once per scenario, with the website URL appended to <command>. The agent
reads POPPY_CONFORMANCE_SCENARIO and POPPY_CONFORMANCE_CONTEXT, reaches the test Company through
HTTPS_PROXY, and trusts the CA in NODE_EXTRA_CA_CERTS, SSL_CERT_FILE and REQUESTS_CA_BUNDLE.

site walks a real Company's discovery chain — poppy.json, the documents it links, protected-resource
and issuer metadata, APIs — and reports where it breaks, citing the rule for each result. Read-only: it
GETs public metadata and nothing else, so it is safe to point at a production domain.

Either way a failed MUST exits 1 and a failed SHOULD does not.

Options for agent:
  --scenario <name>           Run one scenario. Repeat for several.
  --suite <suite>             all (default), core, oauth, interactions or versions.
  --expected-failures <file>  YAML baseline of known failures.
  --client-id <url>           Your agent's published client_id. Without it the harness gives the agent a
                              test identity, and the identity checks are skipped.
  --redirect-uri <url>        Your agent's redirect URI, with --client-id.
  --timeout <ms>              Per scenario. Default 30000.
  --results <dir>             Where to write results. Default ./results.
  --verbose                   Print each scenario's output.

Options for site:
  --timeout <ms>              Per request. Default 15000. A slow site is a finding, not a hang.`;

interface Args {
  command: string | undefined;
  /** Bare arguments, which only `site` takes. Every other command rejects them in `main`. */
  args: string[];
  flags: Map<string, string[]>;
}

/**
 * `--name value` and `--name=value` both work, because a command reached with `npx` is typed by
 * people who use whichever form they already know.
 *
 * The equals form is read here rather than left to fall through, because falling through is silent:
 * `--timeout=5000` would be a flag named `timeout=5000` taking the next argument as its value, so
 * the timeout would drop back to its default and the flag behind it would disappear, with nothing
 * printed. `agent --command echo --timeout=5000 --verbose` ran at the default timeout and without
 * verbose output. That is this file's own failure mode — a flag that parses to something nobody
 * asked for — in the form a reader is most likely to type.
 */
export function parseArgs(argv: string[]): Args {
  const [command, ...rest] = argv;
  const args: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? "";
    if (!arg.startsWith("--")) {
      args.push(arg);
      continue;
    }
    const equals = arg.indexOf("=");
    const name = equals === -1 ? arg.slice(2) : arg.slice(2, equals);
    // `--timeout=` is a value, and an empty one: numberFlag rejects it rather than falling back.
    const inline = equals === -1 ? undefined : arg.slice(equals + 1);
    if (name === "verbose") {
      // It takes no value, so `--verbose=false` is a mistake worth naming: silently reading it as
      // true is the same quiet wrongness in a shorter form.
      if (inline !== undefined) throw new Error("--verbose takes no value");
      flags.set(name, [...(flags.get(name) ?? []), "true"]);
      continue;
    }
    const value = inline ?? rest[++i];
    if (value === undefined) throw new Error(`--${name} needs a value`);
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  return { command, args, flags };
}

/**
 * Kept from when nothing took a bare argument: a stray word is still a mistake, and swallowing it
 * would make `agent --command x --scenario sign-in extra` run everything but the scenario asked for.
 */
export function noArgs(args: string[]): void {
  if (args.length > 0) throw new Error(`unexpected argument ${args[0]}`);
}

/**
 * A flag that has to be a whole number of milliseconds a timer can actually hold.
 *
 * Three ways a number gets past a looser check and then fails somewhere it cannot be read as a
 * flag mistake, all measured on Node 24:
 *
 *   - `Number("soon")` is NaN. A timer given NaN never fires, so the run hangs on a typo.
 *   - A fraction throws. `AbortSignal.timeout(1500.5)` is ERR_OUT_OF_RANGE, and `get` in site.ts
 *     catches everything on purpose — "a transport failure is a finding, not a crash" — so the
 *     throw is recorded against the site. discovery.document then fails as a MUST and the report
 *     blames a Company that is up, which is the misreading this check exists to prevent.
 *   - Past 2^31-1 nothing throws and the delay silently becomes 1ms. `AbortSignal.timeout` only
 *     rejects above 2^32-1; in between it warns and truncates, and `setTimeout` does the same, so
 *     `agent --timeout 5000000000` SIGKILLs every scenario a millisecond after it starts.
 *
 * `Number.isInteger` is false for NaN and Infinity too, so it covers the first case as well.
 */
export function numberFlag(flags: Map<string, string[]>, name: string, fallback: number): number {
  const raw = flags.get(name)?.[0];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0 || value > 2_147_483_647)
    throw new Error(`--${name} ${raw} is not a positive whole number of milliseconds`);
  return value;
}

function list(): void {
  console.log("Scenarios:");
  for (const s of SCENARIOS)
    console.log(
      `  ${s.name.padEnd(30)} ${scenarioVersion(s).padEnd(4)} ${s.suite.padEnd(13)} ${s.description}`,
    );
  console.log("\nChecks:");
  for (const c of CHECKS)
    console.log(`  ${c.id.padEnd(28)} ${c.level.padEnd(7)} ${c.section.padEnd(13)} ${c.title}`);
}

async function agent(flags: Map<string, string[]>): Promise<number> {
  const command = flags.get("command")?.[0];
  if (command === undefined) throw new Error("--command is required");
  const suite = flags.get("suite")?.[0] ?? "all";
  const names = flags.get("scenario");
  const scenarios = SCENARIOS.filter((s) =>
    names === undefined ? suite === "all" || s.suite === suite : names.includes(s.name),
  );
  if (scenarios.length === 0) throw new Error("no scenarios match");
  const clientId = flags.get("client-id")?.[0];
  const redirectUri = flags.get("redirect-uri")?.[0];
  const timeoutMs = numberFlag(flags, "timeout", 30_000);
  const resultsDir = flags.get("results")?.[0] ?? "results";
  const verbose = flags.has("verbose");

  const harness = new Harness({
    ...(clientId === undefined ? {} : { clientId }),
    ...(redirectUri === undefined ? {} : { redirectUri }),
  });
  await harness.start();
  const results: ScenarioResult[] = [];
  const crashed: string[] = [];
  try {
    for (const scenario of scenarios) {
      const run = await harness.run(scenario, command, { timeoutMs });
      results.push(run.result);
      const dir = join(
        resultsDir,
        `${scenario.name}-${new Date().toISOString().replace(/[:.]/g, "-")}`,
      );
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "checks.json"), `${JSON.stringify(run.result, null, 2)}\n`);
      writeFileSync(join(dir, "stdout.txt"), run.stdout);
      writeFileSync(join(dir, "stderr.txt"), run.stderr);
      const failed = run.result.checks.filter((c) => c.status === "fail").length;
      if (run.timedOut || run.exitCode !== 0) crashed.push(scenario.name);
      console.log(
        `${failed === 0 ? "ok  " : "FAIL"}  ${scenario.name} (${run.result.checks.length} checks${failed === 0 ? "" : `, ${failed} failed`})`,
      );
      if (verbose) {
        if (run.stdout !== "") console.log(run.stdout.trimEnd().replace(/^/gm, "      "));
        if (run.stderr !== "") console.log(run.stderr.trimEnd().replace(/^/gm, "      "));
      }
    }
  } finally {
    await harness.stop();
  }

  const report = summarize(results);
  if (crashed.length > 0) console.log(`\nAgent crashed or timed out in: ${crashed.join(", ")}`);
  console.log(`\n${formatReport(report)}`);
  const baselineFile = flags.get("expected-failures")?.[0];
  if (baselineFile !== undefined) {
    const outcome = applyBaseline(report, parseBaseline(readFileSync(baselineFile, "utf8")));
    if (outcome.expected.length > 0)
      console.log(`\nExpected failures: ${outcome.expected.join(", ")}`);
    if (outcome.unexpected.length > 0)
      console.log(`Unexpected failures: ${outcome.unexpected.join(", ")}`);
    if (outcome.stale.length > 0)
      console.log(`Stale baseline entries, which pass now: ${outcome.stale.join(", ")}`);
    return crashed.length > 0 ? 1 : outcome.exitCode;
  }
  // A failed MUST fails the run. A failed SHOULD is reported, and doesn't.
  return crashed.length > 0 || report.results.some((r) => r.status === "fail" && r.level === "MUST")
    ? 1
    : 0;
}

/**
 * Checks one Company and prints the report.
 *
 * Takes the subject as a bare argument rather than a flag because there is exactly one of them and
 * it is what the command is about: `poppy-conformance site example.com`. checkSite accepts either a
 * domain or an origin, and the subject is echoed back in the report heading as it was typed, so a
 * report pasted into an issue says which spelling was checked.
 */
export async function site(args: string[], flags: Map<string, string[]>): Promise<number> {
  const [subject, ...extra] = args;
  if (subject === undefined) throw new Error("site needs a domain or an origin");
  noArgs(extra);
  const results = await checkSite(subject, { timeoutMs: numberFlag(flags, "timeout", 15_000) });
  console.log(formatSiteReport(subject, results));
  return siteExitCode(results);
}

export async function main(): Promise<number> {
  const { command, args, flags } = parseArgs(process.argv.slice(2));
  if (command === "list") {
    noArgs(args);
    list();
    return 0;
  }
  if (command === "agent") {
    noArgs(args);
    return agent(flags);
  }
  if (command === "site") return site(args, flags);
  console.log(USAGE);
  return command === undefined || command === "help" || command === "--help" ? 0 : 2;
}
