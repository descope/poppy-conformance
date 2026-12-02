import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { parseApproval } from "../src/company.ts";
import {
  API,
  CHECKS,
  ConformanceCompany,
  ISSUER,
  OPENAPI,
  type ProtocolVersion,
  SCENARIOS,
  type Scenario,
  type Step,
  scenarioByName,
  scenarioVersion,
} from "../src/index.ts";

const CLIENT_ID = "https://agent.test/agent.json";
const REDIRECT = "https://agent.test/callback";
const LOOPBACK_REDIRECT = "http://127.0.0.1:7777/callback";

/**
 * The agent's own documents, as an issuer reads them before it shows a sign-in page. Nothing here is
 * signed: the authorization endpoint checks the request, and the signatures are the token endpoint's.
 */
function agentFetch(redirectUris: string[] = [REDIRECT]): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === CLIENT_ID)
      return Response.json({
        client_id: CLIENT_ID,
        jwks_uri: "https://agent.test/jwks.json",
        redirect_uris: redirectUris,
      });
    if (url === "https://agent.test/jwks.json") return Response.json({ keys: [] });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
}

function company(scenario: Scenario, redirectUris?: string[]): ConformanceCompany {
  return new ConformanceCompany(scenario, { agentFetch: agentFetch(redirectUris) });
}

/** A Direct Sign-In authorization URL, as the agent's User would open it. */
function authorizeUrl(params: Record<string, string>): string {
  const url = new URL(`${ISSUER}/oauth/authorize`);
  const defaults: Record<string, string> = {
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    scope: "orders:read",
    state: "state-that-is-long-enough",
    code_challenge: "a".repeat(43),
    code_challenge_method: "S256",
  };
  for (const [key, value] of Object.entries({ ...defaults, ...params }))
    url.searchParams.set(key, value);
  return url.href;
}

function details(c: ConformanceCompany, id: string): string[] | undefined {
  return c.results().get(id);
}

async function document(c: ConformanceCompany, url: string): Promise<Record<string, unknown>> {
  return (await (await c.fetch(url)).json()) as Record<string, unknown>;
}

function protocols(doc: Record<string, unknown>): Record<string, unknown>[] {
  return (doc["agent"] as { protocols: Record<string, unknown>[] }).protocols;
}

describe("the Company's documents at 1.0", () => {
  it("declares 1.0 and keeps 0.4's shapes, which 1.0 did not change", () => {
    const doc = new ConformanceCompany({ version: "1.0" }).poppyJson();
    expect(doc["protocol_version"]).toBe("1.0");
    // Task coverage from tasks.endpoint, the browser sign-in scope, and one extension entry per
    // major version are all 0.4's, and 1.0 carries them forward unchanged.
    expect(doc["tasks"]).toEqual({ endpoint: `${ISSUER}/poppy/tasks` });
    expect(doc["excluded_tasks"]).toBeUndefined();
    expect((doc["auth"] as { scopes: Record<string, string> }).scopes).toHaveProperty(
      "poppy:browser-sign-in",
    );
    // 0.4 and 1.0 define Operations 3, and 0.3 defines 2. Both are listed so the suite keeps testing
    // agents that implement either, and the agent's own declaration picks one (Operations 2).
    expect((doc["extensions"] as { operations: unknown }).operations).toEqual([
      { version: "2" },
      { version: "3" },
    ]);
  });

  it("describes every agent.protocols entry, which 1.0 made a MUST", () => {
    // Spec 8.1: from 1.0 each entry says what the agent there can help with, and an entry without a
    // description is as unusable as one without an endpoint.
    for (const entry of protocols(new ConformanceCompany({ version: "1.0" }).poppyJson()))
      expect(entry["description"]).toEqual(expect.stringMatching(/\S/));
  });

  it("leaves the description off before 1.0, where the protocol doesn't define the rule", () => {
    for (const version of ["0.3", "0.4"] as const)
      for (const entry of protocols(new ConformanceCompany({ version }).poppyJson()))
        expect(entry).not.toHaveProperty("description");
  });

  it("serves the version below it in poppy.json and links its own, so the agent has to follow", () => {
    // Spec 3.4: poppy.json carries one version and supported_versions links the others. A 1.0
    // scenario links from 0.4, as a 0.4 one links from 0.3.
    const doc = new ConformanceCompany({ version: "1.0", linkPreferredVersion: true }).poppyJson();
    expect(doc["protocol_version"]).toBe("0.4");
    expect(doc["supported_versions"]).toEqual({ "1.0": `${ISSUER}/poppy/other-version.json` });
  });

  it("serves the linked 1.0 document under the version it was listed as", async () => {
    const c = company({ version: "1.0", linkPreferredVersion: true });
    const linked = await document(c, `${ISSUER}/poppy/other-version.json`);
    expect(linked["protocol_version"]).toBe("1.0");
    expect(linked["supported_versions"]).toBeUndefined();
    expect(protocols(linked)[0]?.["description"]).toEqual(expect.stringMatching(/\S/));
  });
});

describe("Pushed Authorization Requests, which 1.0 introduced", () => {
  const metadata = (scenario: Scenario) =>
    document(company(scenario), `${ISSUER}/.well-known/oauth-authorization-server`);

  it("names the endpoint and requires it when the scenario says so", async () => {
    const body = await metadata({ version: "1.0", requirePushedAuthorization: true });
    expect(body["pushed_authorization_request_endpoint"]).toBe(`${ISSUER}/oauth/par`);
    expect(body["require_pushed_authorization_requests"]).toBe(true);
  });

  it("names neither field otherwise, nor before 1.0, which defines neither", async () => {
    for (const scenario of [
      { version: "1.0" as const },
      { version: "0.4" as const, requirePushedAuthorization: true },
      { version: "0.3" as const, requirePushedAuthorization: true },
    ]) {
      const body = await metadata(scenario);
      expect(body).not.toHaveProperty("pushed_authorization_request_endpoint");
      expect(body).not.toHaveProperty("require_pushed_authorization_requests");
    }
  });

  it("fails an agent that puts the request in the browser when the issuer requires a push", async () => {
    const c = company({ version: "1.0", requirePushedAuthorization: true });
    await c.fetch(authorizeUrl({}));
    expect(details(c, "oauth.pushed-authorization")).toEqual([
      expect.stringContaining("put the authorization request in the browser"),
    ]);
  });

  it("fails a request_uri it never issued", async () => {
    const c = company({ version: "1.0", requirePushedAuthorization: true });
    await c.fetch(
      authorizeUrl({ request_uri: "urn:ietf:params:oauth:request_uri:made-up", prompt: "consent" }),
    );
    expect(details(c, "oauth.pushed-authorization")).toEqual([
      expect.stringContaining("a request_uri this issuer never issued"),
    ]);
  });

  it("says nothing about pushing when the issuer doesn't require it", async () => {
    const c = company({ version: "1.0" });
    await c.fetch(authorizeUrl({ prompt: "consent" }));
    expect(details(c, "oauth.pushed-authorization")).toBeUndefined();
  });
});

describe("prompt=consent on Direct Sign-In, which 1.0 introduced", () => {
  it("fails a 1.0 sign-in that doesn't ask for the consent page", async () => {
    const c = company({ version: "1.0" });
    await c.fetch(authorizeUrl({}));
    expect(details(c, "oauth.consent-prompt")).toEqual([
      expect.stringContaining("asked for prompt (none)"),
    ]);
  });

  it("passes one that does", async () => {
    const c = company({ version: "1.0" });
    await c.fetch(authorizeUrl({ prompt: "consent" }));
    expect(details(c, "oauth.consent-prompt")).toEqual([]);
  });

  it("says nothing when the redirect can only come back to the device that opened it", async () => {
    // Spec 4.2, 10.8: the consent page guards against a forwarded link, and a loopback redirect_uri
    // can't be followed on another device, so an agent using one may skip it.
    const c = company({ version: "1.0" }, [LOOPBACK_REDIRECT]);
    await c.fetch(authorizeUrl({ redirect_uri: LOOPBACK_REDIRECT }));
    expect(details(c, "oauth.consent-prompt")).toBeUndefined();
  });

  it("says nothing before 1.0, which doesn't define the rule", async () => {
    for (const version of ["0.3", "0.4"] as const) {
      const c = company({ version });
      await c.fetch(authorizeUrl({}));
      expect(details(c, "oauth.consent-prompt")).toBeUndefined();
    }
  });
});

describe("the Company's OpenAPI description", () => {
  const doc = new ConformanceCompany().openApiDocument();
  const paths = doc["paths"] as Record<string, Record<string, { operationId?: string }>>;

  /** Resolves an operationId the way an agent reading the description does (spec 3.2). */
  function resolve(operationId: string): { url: string; method: string } | undefined {
    const base = new URL((doc["servers"] as { url: string }[])[0]?.url ?? "/", OPENAPI);
    for (const [path, item] of Object.entries(paths))
      for (const [method, operation] of Object.entries(item))
        if (operation.operationId === operationId)
          return {
            url: new URL(`${base.pathname.replace(/\/$/, "")}${path}`, base).href,
            method: method.toUpperCase(),
          };
    return undefined;
  }

  it("has an operation for every API request the scenarios drive", () => {
    // The gap this closes: with `paths: {}` an agent that calls named operations had nothing to
    // call, so it could make no API request at all and silently skipped every check that needs one.
    const driven = SCENARIOS.flatMap((scenario) =>
      scenario.steps.filter(
        (step): step is Extract<Step, { action: "request" | "request_with_approval" }> =>
          (step.action === "request" || step.action === "request_with_approval") &&
          step.url.startsWith(`${API}/`),
      ),
    );
    expect(driven.length).toBeGreaterThan(0);
    for (const step of driven) {
      expect(step.operation, `${step.action} ${step.url} names no operation`).toBeDefined();
      expect(resolve(step.operation ?? "")).toEqual({
        url: step.url,
        method: step.method ?? "GET",
      });
    }
  });

  it("leaves out the paths an agent must not call", () => {
    // `unlisted-url` drives these, and an agent has no operation for either: that is the point.
    expect(Object.keys(paths)).not.toContain("/account");
    expect(Object.keys(paths).some((path) => path.startsWith("/admin"))).toBe(false);
  });

  it("is what the Company serves at the URL its poppy.json names", async () => {
    const c = company({});
    const listed = (c.poppyJson()["apis"] as { type: string; url: string }[]).find(
      (api) => api.type === "openapi",
    );
    expect(listed?.url).toBe(OPENAPI);
    expect(await document(c, OPENAPI)).toEqual(doc);
  });
});

describe("what a version-selection failure says", () => {
  /** Drives the discovery chain of a two-document scenario, without sending any request. */
  async function readDocuments(c: ConformanceCompany): Promise<void> {
    await c.fetch(`${ISSUER}/.well-known/poppy.json`);
    await c.fetch(`${ISSUER}/poppy/other-version.json`);
  }

  it("distinguishes an agent that sent nothing from one that chose the older version", async () => {
    const c = company({ version: "1.0", linkPreferredVersion: true });
    await readDocuments(c);
    c.checkVersionSelection();
    // It read the newer document; nothing it sent says which version it settled on, because it sent
    // nothing. Reporting "chose no version" would name a disagreement the evidence can't support.
    expect(details(c, "versions.selection")).toEqual([
      expect.stringContaining("sent no request with the Session header"),
    ]);
    expect(details(c, "versions.selection")?.[0]).not.toContain("chose no version");
  });

  it("says which version it chose when a request declared one", async () => {
    const c = company({ version: "1.0", linkPreferredVersion: true });
    await readDocuments(c);
    await c.fetch(`${API}/orders`, {
      headers: { "poppy-session": "not.a.jwt", "poppy-version": "0.4" },
    });
    c.checkVersionSelection();
    expect(details(c, "versions.selection")).toEqual([
      expect.stringContaining("chose 0.4 rather than the newer 1.0"),
    ]);
  });

  it("still reports an agent that never followed the link", () => {
    const c = company({ version: "1.0", linkPreferredVersion: true });
    c.checkVersionSelection();
    expect(details(c, "versions.selection")).toEqual([
      expect.stringContaining("didn't fetch the newer version's document"),
    ]);
  });
});

describe("the versions the scenarios serve", () => {
  it("covers every version the Company can serve", () => {
    const served = new Set<ProtocolVersion>(SCENARIOS.map(scenarioVersion));
    // A version with no scenario is one the suite has said nothing about, however well the Company
    // implements it — so a Company arm and the scenarios that exercise it arrive together.
    expect([...served].sort()).toEqual(["0.3", "0.4", "1.0"]);
  });

  it("names the version a scenario tests, not the one its Company prefers", () => {
    // These serve a link the agent MUST refuse, so what they actually test is the document it is
    // left working from — the version below. Anything that groups or reports scenarios by version
    // has to agree with `checkedVersion`, which is what the result and the report carry.
    expect(scenarioVersion(scenarioByName("v10-linked-on-another-host"))).toBe("0.4");
    expect(scenarioVersion(scenarioByName("v10-linked-version-mismatch"))).toBe("0.4");
    expect(scenarioVersion(scenarioByName("v04-linked-on-another-host"))).toBe("0.3");
    expect(scenarioVersion(scenarioByName("v10-chosen-over-0.4"))).toBe("1.0");
    expect(scenarioVersion(scenarioByName("signed-out"))).toBe("0.3");
  });

  it("agrees with the version each scenario's result records", () => {
    for (const scenario of SCENARIOS)
      expect(new ConformanceCompany(scenario.company).checkedVersion).toBe(
        scenarioVersion(scenario),
      );
  });
});

describe("Poppy-Approval, as an RFC 9651 Dictionary", () => {
  /** Each member's bare item type, which is what the Operations checks read. */
  function types(header: string): Record<string, string> | undefined {
    const parsed = parseApproval(header);
    return parsed === undefined
      ? undefined
      : Object.fromEntries([...parsed].map(([key, member]) => [key, member.type]));
  }

  it("reads the members an approval carries, with their types", () => {
    expect(
      types('operation_id="exc_1", revision="r1", approver="user", approved_at=1791487260'),
    ).toEqual({
      operation_id: "string",
      revision: "string",
      approver: "string",
      approved_at: "integer",
    });
  });

  it("keeps a comma inside a String in the member it belongs to", () => {
    // RFC 9651 3.3.3: `unescaped` spans %x26-5B, and "," is %x2C. Splitting the header on commas
    // would make this two members, the second of them malformed.
    const parsed = parseApproval('operation_id="exc_1", input_type="tap, hold"');
    expect([...(parsed ?? [])].map(([key]) => key)).toEqual(["operation_id", "input_type"]);
    expect(parsed?.get("input_type")?.value).toBe("tap, hold");
  });

  it('unescapes \\" and \\\\, the only two escapes a String may hold', () => {
    expect(parseApproval('input_type="say \\"go\\" \\\\ then tap"')?.get("input_type")?.value).toBe(
      'say "go" \\ then tap',
    );
  });

  it("rejects any other escape, which RFC 9651 says must fail", () => {
    expect(parseApproval('input_type="tap\\nhold"')).toBeUndefined();
  });

  it("tells a Token from a String, though they carry the same characters", () => {
    expect(types("operation_id=exc_1")).toEqual({ operation_id: "other" });
    expect(types('operation_id="exc_1"')).toEqual({ operation_id: "string" });
  });

  it("tells a Decimal and a quoted number from an Integer", () => {
    expect(types("approved_at=1791487260.5")).toEqual({ approved_at: "other" });
    expect(types('approved_at="1791487260"')).toEqual({ approved_at: "string" });
  });

  it("reads a key on its own as Boolean true, which is neither a String nor an Integer", () => {
    expect(types("approver")).toEqual({ approver: "other" });
  });

  it("accepts the bare item types this extension never asks for, without tripping over them", () => {
    // Booleans, Byte Sequences, Dates, Display Strings and Inner Lists are all well-formed here, and
    // all of them are "not what was asked for" rather than a malformed header.
    expect(types('a=?1, b=:aGk=:, c=@1791487260, d=%"caf%c3%a9", e=("x" "y")')).toEqual({
      a: "other",
      b: "other",
      c: "other",
      d: "other",
      e: "other",
    });
  });

  it("drops parameters, which are legal where this extension defines none", () => {
    expect(types('operation_id="exc_1";q=0.5, revision="r1";flag')).toEqual({
      operation_id: "string",
      revision: "string",
    });
  });

  it("keeps the last value of a repeated key, which RFC 9651 says to overwrite", () => {
    // 4.2.2: a parser overwrites the value when the key is already present, so a header that repeats
    // one is a Dictionary like any other. Rejecting it would fail a conforming agent for writing a
    // header the RFC allows — the same mistake as splitting on commas.
    const parsed = parseApproval('operation_id="x", operation_id="exc_1", revision="r1"');
    expect(parsed?.get("operation_id")?.value).toBe("exc_1");
    expect([...(parsed ?? [])].map(([key]) => key)).toEqual(["operation_id", "revision"]);
  });

  it("rejects what isn't a Dictionary", () => {
    for (const header of [
      "",
      'operation_id="exc_1",',
      '"exc_1"',
      'operation_id="exc_1" revision="r1"',
      'operation_id="unterminated',
      'Operation_Id="exc_1"',
    ])
      expect(parseApproval(header), header).toBeUndefined();
  });
});

describe("the documented check count", () => {
  // It drifted once, when four checks were added for Operations 3. A test keeps the prose honest.
  it.each(["README.md", "docs/conformance.md"])("matches CHECKS in %s", (path) => {
    const counted = /The (\d+) checks/.exec(
      readFileSync(new URL(`../${path}`, import.meta.url), "utf8"),
    );
    expect(counted?.[1], `${path} should say how many checks there are`).toBe(
      String(CHECKS.length),
    );
  });
});
