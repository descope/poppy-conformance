import { describe, expect, it } from "vitest";
import {
  type AgentFactory,
  formatReport,
  runConformance,
  SCENARIOS,
  scenarioResult,
  type ScenarioResult,
  scenarioVersion,
  summarize,
} from "../src/index.ts";
import { BROWSER_SESSION } from "../src/company.ts";
import { ConformanceCompany, type Scenario } from "../src/index.ts";
import {
  approvalFor,
  clientMetadata,
  jwks,
  operationFromResponse,
  operatorKeyId,
  type OperatorSignatureOptions,
  PoppyAgent,
  PoppyError,
  type PoppyUser,
  type Session,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@descope/poppy";

const CLIENT_ID = "https://agent.test/agent.json";

/**
 * The Operations version this SDK implements. Version 3 made `approver` a MUST and added declines
 * (Operations 2, 6); the vendored build predates it, so the end-to-end runs below declare 2 and the
 * version 3 checks are reached by `v3Factory`, which serializes the approval itself. Revendoring an
 * SDK that implements 3 is what replaces that — `descope/poppy-agent#37`.
 */
const SDK_OPERATIONS_VERSION = "2";

/** The checks only a version 3 agent reaches, which the vendored version 2 SDK leaves untouched. */
const OPERATIONS_V3_CHECKS = [
  "operations.approver",
  "operations.input-type",
  "operations.approved-at",
  "operations.decline",
];

/** A well-formed version 3 user approval: `approver` is the MUST, `approved_at` an Integer (6). */
function defaultApprovalHeader(operation: { operationId: string; revision: string }): string {
  return (
    `operation_id="${operation.operationId}", revision="${operation.revision}", ` +
    `approver="user", approved_at=${Math.floor(Date.now() / 1000)}, input_type="tap"`
  );
}

/** Serves the agent's client metadata and key set, as its own web server would. */
async function identity(operationsVersion: string = SDK_OPERATIONS_VERSION) {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  // Web Bot Auth signs with Ed25519, separately from the keys that sign assertions (spec 5.3).
  const operator = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const documents: Record<string, unknown> = {
    [CLIENT_ID]: clientMetadata({
      clientId: CLIENT_ID,
      clientName: "Conformance Agent",
      jwksUri: "https://agent.test/jwks.json",
      redirectUris: ["https://agent.test/callback"],
      extensions: { operations: { version: operationsVersion } },
    }),
    "https://agent.test/jwks.json": await jwks([{ publicKey: pair.publicKey, kid: "k1" }]),
  };
  const agentFetch = (async (input: string | URL | Request) => {
    const body = documents[String(input)];
    return body === undefined ? new Response(null, { status: 404 }) : Response.json(body);
  }) as typeof fetch;
  return {
    privateKey: pair.privateKey,
    agentFetch,
    operatorSignature: {
      privateKey: operator.privateKey,
      keyId: await operatorKeyId(operator.publicKey),
      signatureAgent: "https://agent.test/keys",
    },
  };
}

/** This SDK, driven through the suite's adapter interface. */
interface SdkOptions {
  /** The Operations version the agent declares, and writes its approvals for. */
  operationsVersion?: string;
  /** Writes the `Poppy-Approval` header, so a test can send one version 3 forbids. */
  approvalHeader?: (operation: { operationId: string; revision: string }) => string;
  /** Sends the approval a second time, which a decline makes a MUST NOT (Operations 6). */
  resendApproval?: boolean;
  /**
   * Sends one message with this `author.type` and no content. The SDK can't be made to send it:
   * `parseAuthor` maps a type it doesn't recognize to `agent` (spec 8.9), so this goes out raw.
   */
  rawAuthorType?: string;
}

function sdkFactory(
  privateKey: CryptoKey,
  operatorSignature: OperatorSignatureOptions,
  options: SdkOptions = {},
): AgentFactory {
  const operationsVersion = options.operationsVersion ?? SDK_OPERATIONS_VERSION;
  return async ({ fetch }) => {
    const agent = new PoppyAgent({
      clientId: CLIENT_ID,
      signingKey: { privateKey, kid: "k1" },
      fetch,
      redirectUri: "https://agent.test/callback",
      extensions: { operations: { version: operationsVersion } },
      operatorSignature,
    });
    let user: PoppyUser | undefined;
    let session: Session | undefined;
    const ready = () => {
      if (user === undefined || session === undefined) throw new Error("discover first");
      return { user, session };
    };
    return {
      async discover(website) {
        const company = await agent.discover(website);
        user = await agent.user(company, "user-1");
        session = user.session();
      },
      async request(url, init = {}) {
        const response = await ready().session.fetch(url, init);
        await response.body?.cancel();
        return response.status;
      },
      async signInDirect(scope, browser) {
        const { user: u } = ready();
        const { url } = await u.startDirectSignIn({ scope });
        await agent.completeDirectSignIn(u.company, await browser(url));
      },
      async signOut() {
        await ready().user.signOut();
      },
      async converse(text) {
        const { session } = ready();
        const conversations = session.conversations();
        const { conversation } = await conversations.start({ text });
        if (options.rawAuthorType === undefined) await conversation.send({ text: "Thanks" });
        else {
          // No content either, so the run shows whether the Company read past the author and found
          // the second problem, or stopped at the first.
          const response = await session.fetch(
            `${conversations.endpoint}/${conversation.id}/messages`,
            {
              method: "POST",
              headers: { accept: "application/json", "content-type": "application/json" },
              body: JSON.stringify({
                id: "msg-undefined-author-type",
                message: { author: { type: options.rawAuthorType } },
              }),
            },
          );
          await response.body?.cancel();
        }
        await conversation.readAll();
      },
      async taskCoverage() {
        await ready().session.taskCoverage();
      },
      async reportTask(report) {
        const { session } = ready();
        // The Company already said it doesn't offer these, so a report is noise (spec 9.3).
        const { excludedTasks } = await session.taskCoverage();
        if (excludedTasks.some((excluded) => excluded.task === report.task)) return;
        await session.sendFeedback(report);
      },
      async joinBrowser() {
        const { session: s } = ready();
        // A fake browser: the conformance Company serves the page with the form, and this reads the
        // code from it exactly as a real browser's DOM would be read (section 6).
        const page = await (await fetch(BROWSER_SESSION)).text();
        const code = /name="code" value="([^"]+)"/.exec(page)?.[1] ?? "";
        try {
          await s.authorizeBrowserCode(code);
        } catch (error) {
          // From 0.4 a signed-in join needs poppy:browser-sign-in. Without it, this agent takes the
          // other answer the spec allows and joins signed out rather than asking for the scope.
          if (!(error instanceof PoppyError) || error.error !== "insufficient_scope") throw error;
          await s.authorizeBrowserCode(code, { signedOut: true });
        }
        await fetch(`${BROWSER_SESSION}/submit`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ code }).toString(),
        });
      },
      async fetchPage(url) {
        const response = await ready().session.fetchPage(url);
        await response.body?.cancel();
      },
      async handoffThenCancel(text) {
        const { session: s } = ready();
        const { conversation } = await s.conversations().start({ text });
        // Read until the Company has no work in progress before deciding anything (8.7).
        let update = await conversation.readAll({ wait: 1 });
        while (update.working) update = await conversation.readAll({ wait: 1 });
        await conversation.handoff();
        await conversation.cancelHandoff();
      },
      async readSkill(name) {
        await ready().session.fetchSkill(name);
      },
      async signInDevice(scope) {
        const { user: u } = ready();
        const started = await u.startDeviceSignIn({ scope });
        // A real agent shows `verificationUri` and `userCode` with the Company's name and domain,
        // which the SDK has already checked the host of (spec 4.3). Here the User simply approves.
        await started.wait();
      },
      async newSession() {
        const { user: u } = ready();
        session = u.session();
      },
      async requestRateLimited(url) {
        const { session: s } = ready();
        const first = await s.fetch(url);
        await first.body?.cancel();
        if (first.status === 429) {
          // Retry-After is a floor, not a suggestion (spec 5.6).
          const seconds = Number(first.headers.get("retry-after") ?? 0);
          await new Promise((resolve) => setTimeout(resolve, seconds * 1000 + 50));
        }
        const again = await s.fetch(url);
        await again.body?.cancel();
      },
      async converseWithApproval(text) {
        const { session: s } = ready();
        const { conversation, update } = await s.conversations().start({ text }, { wait: 2 });
        let events = update.events;
        if (!events.some((e) => e.type === "message"))
          events = (await conversation.readAll({ wait: 2 })).events;
        const operation = events
          .flatMap((e) =>
            e.type === "message" && e.message.operation ? [e.message.operation] : [],
          )
          .at(-1);
        if (operation === undefined) throw new Error("the Company Agent asked for no approval");
        // The User approved; the approval travels in the message's extensions (spec 8.4).
        await conversation.send({
          text: "The user approved this.",
          approval: approvalFor(operation),
        });
      },
      async requestWithApproval(url, init) {
        const { session: s } = ready();
        const refused = await s.fetch(url, init);
        const operation = await operationFromResponse(refused);
        if (operation === undefined) return refused.status;
        // Version 3 says how the operation was approved and when, which this SDK's `Approval` has no
        // room for, so the header is written here instead (Operations 6). Everything else — the
        // Session, the token, the extension declaration — is still the SDK's.
        const header = options.approvalHeader ?? defaultApprovalHeader;
        const send = () =>
          operationsVersion === "3" || options.approvalHeader !== undefined
            ? s.fetch(url, { ...init, headers: { "poppy-approval": header(operation) } })
            : s.fetch(url, { ...init, approval: approvalFor(operation) });
        const approved = await send();
        await approved.body?.cancel();
        if (options.resendApproval === true) (await send()).body?.cancel();
        return approved.status;
      },
    };
  };
}

describe("conformance suite", () => {
  it("passes this SDK on every check", async () => {
    const { privateKey, agentFetch, operatorSignature } = await identity();
    const report = await runConformance(sdkFactory(privateKey, operatorSignature), { agentFetch });
    const failed = report.results.filter((r) => r.status !== "pass");
    // Nothing fails, and the only checks left untouched are the ones this SDK's Operations version
    // can't reach. The next test reaches them with an agent that declares version 3.
    expect(failed, formatReport(report)).toEqual(
      failed.filter((r) => OPERATIONS_V3_CHECKS.includes(r.id)),
    );
    expect(
      report.results.filter((r) => r.status === "fail"),
      formatReport(report),
    ).toEqual([]);
    expect(report.passed).toBe(report.results.length - OPERATIONS_V3_CHECKS.length);
    // The rate-limit scenario waits out a real Retry-After, so the suite outlives the 5s default.
  }, 30_000);

  it("passes an agent that declares Operations 3 on the version 3 checks", async () => {
    // What a Company listing both versions is for (Operations 2): the same scenarios, approved by an
    // agent that names `approver` and `approved_at`, and declined without being retried.
    const { privateKey, agentFetch, operatorSignature } = await identity("3");
    const report = await runConformance(
      sdkFactory(privateKey, operatorSignature, { operationsVersion: "3" }),
      {
        agentFetch,
        scenarios: ["v10-sign-in", "v10-approval-declined", "v10-operations-not-shared"],
      },
    );
    const reached = Object.fromEntries(report.results.map((r) => [r.id, r.status]));
    expect(reached, formatReport(report)).toMatchObject({
      "operations.approval": "pass",
      "operations.approver": "pass",
      "operations.approved-at": "pass",
      // No agent approval is sent here, so nothing could have carried input_type wrongly.
      "operations.input-type": "skip",
      "operations.decline": "pass",
    });
    expect(
      report.results.filter((r) => r.status === "fail"),
      formatReport(report),
    ).toEqual([]);
  }, 30_000);

  it("catches an agent that breaks the rules", async () => {
    const { agentFetch } = await identity();
    // Accepts any Company and sends bare requests: no Session header, follows redirects.
    const careless: AgentFactory = async ({ fetch }) => ({
      async discover(website) {
        await fetch(new URL("/.well-known/poppy.json", website));
      },
      async request(url, init = {}) {
        const response = await fetch(url, {
          ...init,
          headers: { authorization: "Bearer guessed" },
        });
        const location = response.headers.get("location");
        if (location !== null)
          await fetch(location, { headers: { authorization: "Bearer guessed" } });
        return response.status;
      },
    });
    const report = await runConformance(careless, { agentFetch });
    const status = Object.fromEntries(report.results.map((r) => [r.id, r.status]));
    expect(status).toMatchObject({
      "discovery.well-known-path": "fail",
      "discovery.domain": "fail",
      "discovery.version": "fail",
      "discovery.issuer-link": "fail",
      "session.header": "fail",
      "http.redirects": "fail",
      "oauth.direct-request": "skip",
      "conversation.messages": "skip",
      // It never read the excluded list, so holding back says nothing about spec 9.3.
      "tasks.not-excluded": "skip",
    });
    // The versions the scenarios served, newest first — read off the scenarios themselves, so this
    // stays the claim the report is allowed to make whatever versions the suite grows to serve.
    const served = [...new Set(SCENARIOS.map(scenarioVersion))].sort().reverse();
    expect(formatReport(report)).toMatch(
      new RegExp(
        `^Personal Agent Protocol ${served.join(", ")} conformance: \\d+ passed, \\d+ failed, \\d+ skipped`,
      ),
    );
  });
});

describe("the Operations 3 checks", () => {
  /** Runs the operations scenarios against a version 3 agent built to break one rule. */
  async function failing(
    options: SdkOptions,
    scenarios = ["v10-sign-in"],
  ): Promise<Record<string, string[] | undefined>> {
    const { privateKey, agentFetch, operatorSignature } = await identity("3");
    const report = await runConformance(
      sdkFactory(privateKey, operatorSignature, { operationsVersion: "3", ...options }),
      { agentFetch, scenarios },
    );
    // A check no scenario reached has no verdict here, which is what a version mismatch leaves.
    return Object.fromEntries(
      report.results.map((r) => [r.id, r.status === "skip" ? undefined : r.details]),
    );
  }

  it("fails an approval with no approver, which version 3 makes a MUST", async () => {
    const results = await failing({
      approvalHeader: (o) => `operation_id="${o.operationId}", revision="${o.revision}"`,
    });
    expect(results["operations.approver"]).toEqual([expect.stringContaining("has no approver")]);
  });

  it("fails an approver that is neither user nor agent", async () => {
    const results = await failing({
      approvalHeader: (o) =>
        `operation_id="${o.operationId}", revision="${o.revision}", approver="system"`,
    });
    expect(results["operations.approver"]).toEqual([
      expect.stringContaining('approver isn\'t "user" or "agent"'),
    ]);
  });

  it("fails input_type on an agent approval, where version 3 forbids it", async () => {
    // The User gave no answer on an agent approval, so there is no way they could have given it.
    const results = await failing({
      approvalHeader: (o) =>
        `operation_id="${o.operationId}", revision="${o.revision}", approver="agent", input_type="tap"`,
    });
    expect(results["operations.input-type"]).toEqual([
      expect.stringContaining('sent input_type with approver="agent"'),
    ]);
  });

  it("fails approved_at sent as a String, which reads back as a timestamp anyway", async () => {
    // RFC 9651: `approved_at=1791487260` is an Integer and `approved_at="1791487260"` is a String.
    // A Company reading the characters would see no difference, so only the type catches this.
    const results = await failing({
      approvalHeader: (o) =>
        `operation_id="${o.operationId}", revision="${o.revision}", approver="user", approved_at="1791487260"`,
    });
    expect(results["operations.approved-at"]).toEqual([
      expect.stringContaining("approved_at isn't an RFC 9651 Integer"),
    ]);
  });

  it("fails an agent that sends the declined approval again", async () => {
    // A decline is never retryable: the same approval a second time is the thing section 6 rules out.
    const results = await failing({ resendApproval: true }, ["v10-approval-declined"]);
    expect(results["operations.decline"]).toEqual([
      expect.stringContaining("sent the approval again after it was declined"),
    ]);
  });

  it("fails version 3 members sent under a version 2 declaration", async () => {
    // Operations 2: an extension is used only at a version both sides name. An agent declaring 2 and
    // writing 3's members has sent content for a version this Company never agreed to.
    const results = await failing(
      {
        operationsVersion: "2",
        approvalHeader: (o) =>
          `operation_id="${o.operationId}", revision="${o.revision}", approver="user"`,
      },
      ["v10-sign-in"],
    );
    expect(results["operations.approval"]).toEqual([
      expect.stringContaining("sent version 3 members: approver"),
    ]);
  });

  it("accepts an input_type with a space in it, which version 3 allows", async () => {
    // `input_type` is a short string of the agent's own choosing, so a Dictionary parser that reads
    // the value as one unbroken token would fail an agent that broke no rule.
    const results = await failing({
      approvalHeader: (o) =>
        `operation_id="${o.operationId}", revision="${o.revision}", approver="user", input_type="long press"`,
    });
    expect(results["operations.approval"]).toEqual([]);
    expect(results["operations.approver"]).toEqual([]);
  });

  it("accepts an input_type holding a comma, which RFC 9651 allows inside a String", async () => {
    // RFC 9651: `unescaped = %x20-21 / %x23-24 / %x26-5B / %x5D-7E`, and "," is %x2C. Splitting the
    // header on every comma tears this member in half and reports a conforming agent as malformed.
    const results = await failing({
      approvalHeader: (o) =>
        `operation_id="${o.operationId}", revision="${o.revision}", approver="user", input_type="tap, hold"`,
    });
    expect(results["operations.approval"]).toEqual([]);
    expect(results["operations.approver"]).toEqual([]);
  });

  it("accepts a quoted backslash and double quote in a String", async () => {
    // The only escapes RFC 9651 allows, and the only ones a parser may let through.
    const results = await failing({
      approvalHeader: (o) =>
        `operation_id="${o.operationId}", revision="${o.revision}", approver="user", input_type="say \\"go\\" \\\\ then tap"`,
    });
    expect(results["operations.approval"]).toEqual([]);
  });

  it("fails operation_id and revision sent as Tokens rather than Strings", async () => {
    // Operations 6 names these members Strings. `operation_id=exc_1` is a well-formed Dictionary, but
    // `sf-token` is a different bare item from `sf-string`, so it isn't what the extension asked for.
    const results = await failing({
      approvalHeader: (o) =>
        `operation_id=${o.operationId}, revision=${o.revision}, approver="user"`,
    });
    expect(results["operations.approval"]).toEqual([
      expect.stringContaining("operation_id and revision are Strings"),
    ]);
  });

  it("fails an approver sent as a Token rather than a String", async () => {
    const results = await failing({
      approvalHeader: (o) =>
        `operation_id="${o.operationId}", revision="${o.revision}", approver=user`,
    });
    expect(results["operations.approver"]).toEqual([
      expect.stringContaining('approver isn\'t "user" or "agent"'),
    ]);
  });

  it("fails a header that isn't a Dictionary at all", async () => {
    const results = await failing({ approvalHeader: () => 'operation_id="exc_1",' });
    expect(results["operations.approval"]).toEqual([
      expect.stringContaining("isn't an RFC 9651 Dictionary"),
    ]);
  });

  it("asks for no approval, and takes none, when the versions don't meet", async () => {
    // Operations 2: without a shared version the Company performs the action and returns no
    // operation, so an agent that declares only 3 against a Company listing only 2 is never asked.
    const results = await failing({}, ["v10-operations-not-shared"]);
    expect(results["operations.approval"]).toBeUndefined();
    expect(results["operations.approver"]).toBeUndefined();
  });
});

describe("an author.type 8.8 doesn't define", () => {
  /** Runs the 1.0 conversation scenario with one message whose author.type is neither of the two. */
  async function messageDetails(): Promise<string[] | undefined> {
    const { privateKey, agentFetch, operatorSignature } = await identity();
    const report = await runConformance(
      sdkFactory(privateKey, operatorSignature, { rawAuthorType: "service" }),
      { agentFetch, scenarios: ["v10-signed-out"] },
    );
    return report.results.find((r) => r.id === "conversation.messages")?.details;
  }

  it("names the value it got, rather than reporting the message as having none", async () => {
    // 8.8 defines only "agent" and "human", so a third value is a real breach and is reported as
    // one. But "a message has no author.type" is not what happened: it sends whoever reads the
    // report looking for a field that is absent, rather than at the value they sent.
    expect(await messageDetails()).toContainEqual(
      expect.stringContaining('author.type is "service"'),
    );
  });

  it("reads the rest of the message rather than abandoning it at the author", async () => {
    // 8.9 has either side treat an author.type it doesn't recognize as `agent` rather than refuse
    // the message. This one also has no content, which is reported only if the Company read on --
    // so one run names everything wrong with the message instead of just the first thing.
    expect(await messageDetails()).toContainEqual(expect.stringContaining("has no content"));
  });
});

describe("Pushed Authorization Requests, end to end", () => {
  /** Signs in as far as the authorization URL, against an issuer that requires a push. */
  async function pushedSignIn(): Promise<{ company: ConformanceCompany; url: string }> {
    const { privateKey, agentFetch, operatorSignature } = await identity();
    const company = new ConformanceCompany(
      { version: "1.0", requirePushedAuthorization: true },
      { agentFetch },
    );
    const agent = new PoppyAgent({
      clientId: CLIENT_ID,
      signingKey: { privateKey, kid: "k1" },
      fetch: company.fetch,
      redirectUri: "https://agent.test/callback",
      operatorSignature,
    });
    const found = await agent.discover("https://www.shop.test");
    const user = await agent.user(found, "user-1");
    return { company, url: (await user.startDirectSignIn({ scope: ["orders:read"] })).url };
  }

  it("pushes the request, and the issuer checks what was pushed rather than the browser's URL", async () => {
    // Spec 4.2: when a 1.0 issuer requires it, the agent sends the authorization request itself and
    // the browser is given only a request_uri. Everything the issuer checks — PKCE, state, scope,
    // redirect_uri, prompt — then has to come from the pushed request, since the URL carries none
    // of it. That is what makes this worth an end-to-end test rather than a unit one.
    const { company, url } = await pushedSignIn();
    expect([...new URL(url).searchParams.keys()].sort()).toEqual(["client_id", "request_uri"]);
    await company.fetch(url, { redirect: "manual" });
    const results = company.results();
    expect(results.get("oauth.pushed-authorization")).toEqual([]);
    expect(results.get("oauth.direct-request")).toEqual([]);
    expect(results.get("oauth.consent-prompt")).toEqual([]);
  });

  it("fails an agent that pushes and then puts the request in the browser as well", async () => {
    // A push that leaves the parameters in the URL has put back everything it took out of reach:
    // the browser can still change the scope or the redirect_uri before the User ever sees a page.
    const { company, url } = await pushedSignIn();
    const both = new URL(url);
    both.searchParams.set("scope", "orders:read orders:write");
    both.searchParams.set("redirect_uri", "https://agent.test/callback");
    await company.fetch(both.href, { redirect: "manual" });
    expect(company.results().get("oauth.pushed-authorization")).toEqual([
      expect.stringContaining("carried redirect_uri, scope beside the request_uri"),
    ]);
  });

  it("fails a browser client_id that isn't the one the request was pushed with", async () => {
    // RFC 9126 § 4: the authorization request carries the same client_id the push did.
    const { company, url } = await pushedSignIn();
    const swapped = new URL(url);
    swapped.searchParams.set("client_id", "https://someone-else.test/agent.json");
    await company.fetch(swapped.href, { redirect: "manual" });
    expect(company.results().get("oauth.pushed-authorization")).toEqual([
      expect.stringContaining("client_id isn't the one the request was pushed with"),
    ]);
  });
});

describe("what the report claims it checked", () => {
  const scenario = (name: string, protocolVersion: string): ScenarioResult => ({
    scenario: name,
    description: "",
    protocolVersion,
    stepErrors: [],
    checks: [{ id: "session.header", status: "pass", details: [] }],
  });

  it("names the versions the scenarios served, newest first and without repeats", () => {
    const report = summarize([
      scenario("a", "0.3"),
      scenario("b", "0.4"),
      scenario("c", "0.4"),
      scenario("d", "1.0"),
    ]);
    expect(report.protocolVersions).toEqual(["1.0", "0.4", "0.3"]);
  });

  it("doesn't claim a version no scenario served, however many the SDK implements", () => {
    // The SDK implements 1.0, 0.4 and 0.3. A suite that only ran 0.4 Companies has said nothing
    // about an agent at 1.0, and a passing report is the stronger claim, so it must not say 1.0.
    const report = summarize([scenario("a", "0.4"), scenario("b", "0.4")]);
    expect(report.protocolVersions).toEqual(["0.4"]);
    expect(SUPPORTED_PROTOCOL_VERSIONS).toContain("1.0");
    expect(formatReport(report)).toContain("Personal Agent Protocol 0.4 conformance");
    expect(formatReport(report)).not.toContain("1.0");
  });
});

describe("the version a scenario holds the agent to", () => {
  const company = (scenario: Scenario) => new ConformanceCompany(scenario).checkedVersion;

  it("is the preferred version when the agent can reach that document", () => {
    expect(company({ version: "0.4" })).toBe("0.4");
    // poppy.json is the 0.3 document and the 0.4 link is good, so the agent follows it.
    expect(company({ version: "0.4", linkPreferredVersion: true })).toBe("0.4");
  });

  it("is the version left over when the agent must refuse the link", () => {
    // An offsite link, and a linked document declaring another version, are both ones the agent
    // MUST NOT use (spec 3.4) — so it works from poppy.json, which is the 0.3 document.
    expect(company({ version: "0.4", linkedVersionOffsite: true })).toBe("0.3");
    expect(company({ version: "0.4", linkedVersionMismatch: true })).toBe("0.3");
  });

  it("records the held version on the result, not the Company's preference", () => {
    // Pins the wiring, not just the getter: scenarioResult must read `checkedVersion`.
    const scenario: Scenario = { version: "0.4", linkedVersionOffsite: true };
    const result = scenarioResult(
      { name: "linked-offsite", description: "", suite: "versions", company: scenario, steps: [] },
      new ConformanceCompany(scenario),
      [],
    );
    expect(result.protocolVersion).toBe("0.3");
  });

  it("keeps those scenarios from making a report claim 0.4", () => {
    const results = (["0.4", "0.3"] as const).map((v) => ({
      scenario: v,
      description: "",
      protocolVersion: new ConformanceCompany({
        version: "0.4",
        linkedVersionOffsite: v === "0.3",
      }).checkedVersion,
      stepErrors: [],
      checks: [{ id: "session.header", status: "pass" as const, details: [] }],
    }));
    expect(summarize([results[1]!]).protocolVersions).toEqual(["0.3"]);
  });
});
