import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";
import { Harness } from "../src/harness.ts";
import {
  applyBaseline,
  parseBaseline,
  SCENARIOS,
  type ScenarioResult,
  scenarioByName,
  summarize,
} from "../src/index.ts";

const SDK_AGENT = `node ${fileURLToPath(new URL("../examples/conformance-agent.ts", import.meta.url))}`;
const PYTHON_AGENT = `python3 ${fileURLToPath(new URL("./fixtures/careless_agent.py", import.meta.url))}`;

function hasPython(): boolean {
  try {
    execFileSync("python3", ["--version"]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Node's fetch honors HTTPS_PROXY with NODE_USE_ENV_PROXY from 22.21 and 24.5. Asks the `node` the
 * harness spawns, not this runtime: under Bun, process.versions.node is the version Bun emulates.
 */
function nodeUsesEnvProxy(): boolean {
  const version = execFileSync("node", ["--version"], { encoding: "utf8" });
  const [major = 0, minor = 0] = version.trim().slice(1).split(".").map(Number);
  return major > 24 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21);
}

describe.if(nodeUsesEnvProxy())("the harness", () => {
  const harness = new Harness();
  beforeAll(() => harness.start());
  afterAll(() => harness.stop());

  it("passes this SDK's everything-agent, run as a separate process through the proxy", async () => {
    const results: ScenarioResult[] = [];
    for (const scenario of SCENARIOS) results.push((await harness.run(scenario, SDK_AGENT)).result);
    const report = summarize(results);
    const failed = report.results.filter((r) => r.status === "fail");
    expect(failed).toEqual([]);
    // The identity checks test the harness's own identity here, so they're skipped, and the example
    // agent's SDK implements Operations 2, which reaches none of version 3's checks (Operations 2).
    expect(report.results.filter((r) => r.status === "skip").map((r) => r.id)).toEqual([
      "identity.metadata",
      "identity.public-keys",
      "operations.approver",
      "operations.input-type",
      "operations.approved-at",
      "operations.decline",
    ]);
  }, 120_000);

  it.if(hasPython())(
    "fails a careless agent written in Python",
    async () => {
      const names = ["discovery-domain", "signed-out", "session-ended-once"];
      const results: ScenarioResult[] = [];
      for (const name of names) {
        const scenario = SCENARIOS.find((s) => s.name === name);
        if (scenario !== undefined)
          results.push((await harness.run(scenario, PYTHON_AGENT)).result);
      }
      const status = Object.fromEntries(summarize(results).results.map((r) => [r.id, r.status]));
      expect(status).toMatchObject({
        "discovery.domain": "fail",
        "session.header": "fail",
        "http.redirects": "fail",
      });
    },
    60_000,
  );
});

it("stops while an agent still holds a tunnel open", async () => {
  // A CONNECT tunnel leaves the proxy's connection tracking, so close() alone waited on it, and a
  // keep-alive connection an agent left behind hung the test run's teardown.
  const harness = new Harness();
  await harness.start();
  const proxy = new URL(harness.environment(scenarioByName("v10-signed-out"))["HTTPS_PROXY"] ?? "");
  const tunnel = connect(Number(proxy.port), proxy.hostname);
  tunnel.write("CONNECT shop.test:443 HTTP/1.1\r\nHost: shop.test:443\r\n\r\n");
  await once(tunnel, "data");
  // Listen first: over loopback the client can see the close before stop() resolves.
  const closed = once(tunnel, "close");
  // Before the fix this never resolved, and the test failed on its timeout.
  await harness.stop();
  // The proxy ended the tunnel rather than leaving the agent's side open.
  await closed;
});

describe("the environment the harness gives an agent", () => {
  const harness = new Harness();
  beforeAll(() => harness.start());
  afterAll(() => harness.stop());

  it("leaves the agent's own loopback out of the proxy", () => {
    // From Node 24, NODE_USE_ENV_PROXY applies to node:http as well as fetch. With an empty
    // NO_PROXY, an agent talking to a helper process of its own had that traffic routed into this
    // proxy and recorded as a plain-HTTP failure — a failure about the harness, not the agent.
    const environment = harness.environment(scenarioByName("v10-signed-out"));
    expect(environment["NO_PROXY"]).toBe("127.0.0.1,localhost,::1");
    expect(environment["no_proxy"]).toBe(environment["NO_PROXY"]);
    expect(environment["NODE_USE_ENV_PROXY"]).toBe("1");
  });

  it("tells the agent nothing about the protocol version, which is its to discover", () => {
    // Which version a Company serves is chosen from its documents (spec 3.4). A context that named
    // one would answer the question half the versions suite exists to ask.
    const context = JSON.parse(
      harness.environment(scenarioByName("v10-signed-out"))["POPPY_CONFORMANCE_CONTEXT"] ?? "{}",
    ) as Record<string, unknown>;
    expect(context).not.toHaveProperty("protocol_version");
    expect(context["scenario"]).toBe("v10-signed-out");
  });
});

describe("expected-failures baselines", () => {
  const report = summarize([
    {
      scenario: "sign-in-dpop",
      description: "",
      protocolVersion: "0.4",
      stepErrors: [],
      checks: [
        { id: "oauth.dpop", status: "fail", details: ["no proof"] },
        { id: "session.jwt", status: "pass", details: [] },
      ],
    },
    {
      scenario: "signed-out",
      description: "",
      protocolVersion: "0.4",
      stepErrors: [],
      checks: [{ id: "session.header", status: "pass", details: [] }],
    },
  ]);

  it("excuses listed failures, and flags regressions and stale entries", () => {
    expect(
      applyBaseline(report, parseBaseline("agent:\n  - sign-in-dpop:oauth.dpop\n")),
    ).toMatchObject({
      expected: ["sign-in-dpop:oauth.dpop"],
      unexpected: [],
      stale: [],
      exitCode: 0,
    });
    expect(applyBaseline(report, [])).toMatchObject({
      unexpected: ["sign-in-dpop:oauth.dpop"],
      exitCode: 1,
    });
    expect(applyBaseline(report, ["sign-in-dpop", "signed-out:session.header"])).toMatchObject({
      stale: ["signed-out:session.header"],
      exitCode: 1,
    });
    // A baseline for a scenario that didn't run can't be judged, so it isn't stale.
    expect(applyBaseline(report, ["sign-in-dpop", "sign-in"]).stale).toEqual([]);
  });

  it("rejects malformed baselines", () => {
    expect(() => parseBaseline("server:\n  - x\n")).toThrow("unexpected key");
    expect(() => parseBaseline("agent:\n  - sign-in: oauth.dpop\n")).toThrow("no space");
    expect(() => parseBaseline("agent:\n  - sign-in\n  - sign-in:oauth.dpop\n")).toThrow(
      "redundant",
    );
    expect(parseBaseline("# known failures\nagent:\n  - sign-in # flaky\n")).toEqual(["sign-in"]);
  });
});
