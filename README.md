# Personal Agent Protocol Conformance

Conformance tests for Personal Agents that implement the [Personal Agent Protocol](https://personalagentprotocol.org/docs/spec.md), in any language. The spec project's validator tests Companies; this tests the other side.

<details>
<summary>Table of Contents</summary>

- [Quick Start](#quick-start)
- [Overview](#overview)
- [Usage](#usage)
- [Protocol versions](#protocol-versions)
- [The agent contract](#the-agent-contract)
  - [Named operations](#named-operations)
- [Test Results](#test-results)
- [Expected Failures](#expected-failures)
- [GitHub Action](#github-action)
- [Scenarios and checks](#scenarios-and-checks)
- [Integrating with your SDK](#integrating-with-your-sdk)

</details>

## Quick Start

```bash
# Run every scenario against your agent
npx @descope/poppy-conformance agent --command "python my_agent.py"

# Run one suite, or one scenario
npx @descope/poppy-conformance agent --command "python my_agent.py" --suite oauth
npx @descope/poppy-conformance agent --command "python my_agent.py" --scenario sign-in

# List scenarios and checks
npx @descope/poppy-conformance list
```

The package isn't published to npm yet. Until it is, run `node src/cli.ts` from this repository after `pnpm install && pnpm run build`.

## Overview

For each scenario, the harness:

1. Sets up a test Company that behaves as the scenario says, such as one whose `poppy.json` names another domain, or whose issuer rotates refresh tokens.
2. Runs your agent once, with the scenario in its environment.
3. Records every request your agent sends, and checks it against the rules spec 1.0, 0.4 and 0.3 set for Personal Agents.
4. Writes the results, and reports each check as passed, failed or skipped.

The protocol requires HTTPS and real hostnames, so the harness is an HTTPS proxy rather than a local server. Your agent reaches the test Company's hosts (`shop.test`, `www.shop.test`, `mcp.shop.test`) through `HTTPS_PROXY`, and trusts a certificate authority made for the run. Most HTTP clients honor both through standard environment variables, so your agent needs no test-only code paths.

```mermaid
flowchart LR
    CLI["poppy-conformance"]
    subgraph Harness["Harness"]
        Proxy["HTTPS proxy<br/>with a CA for this run"]
        Company["Test Company<br/>shop.test, mcp.shop.test"]
        Proxy --> Company
    end
    Agent["Your agent<br/>(any language)"]
    Results["results/&lt;scenario&gt;/checks.json"]

    CLI -->|"runs once per scenario,<br/>with POPPY_CONFORMANCE_CONTEXT"| Agent
    Agent -->|"HTTPS_PROXY"| Proxy
    Company -->|"what it saw"| CLI
    CLI --> Results
```

## Usage

Two commands, for the two halves of the protocol. `agent` runs your Personal Agent against a test Company; `site` checks a real Company's discovery chain.

```bash
npx @descope/poppy-conformance agent --command "<command>" [options]
npx @descope/poppy-conformance site <domain|origin> [options]
```

### `agent`

| Option                       | Description                                                                                   |
| ---------------------------- | --------------------------------------------------------------------------------------------- |
| `--command`                  | The command that runs your agent. The website URL is appended to it.                          |
| `--scenario <name>`          | Run one scenario. Repeat it for several.                                                      |
| `--suite <suite>`            | `all` (default), `core`, `oauth`, `interactions` or `versions`.                               |
| `--expected-failures <file>` | A YAML baseline of known failures. See [Expected Failures](#expected-failures).               |
| `--client-id <url>`          | Your agent's published `client_id`. Without it, the harness gives your agent a test identity. |
| `--redirect-uri <url>`       | Your agent's redirect URI, with `--client-id`.                                                |
| `--timeout <ms>`             | Per scenario. Defaults to 30000.                                                              |
| `--results <dir>`            | Where to write results. Defaults to `./results`.                                              |
| `--verbose`                  | Print each scenario's output.                                                                 |

Without `--expected-failures`, the run exits 1 if any MUST check fails. SHOULD checks are reported, and don't fail the run.

### `site`

| Option           | Description                                                           |
| ---------------- | --------------------------------------------------------------------- |
| `--timeout <ms>` | Per request. Defaults to 15000. A slow site is a finding, not a hang. |

Same exit rule: a failed MUST exits 1, a failed SHOULD is reported and doesn't. See [Checking a Company](#checking-a-company).

## Protocol versions

The test Company serves 1.0, 0.4 and 0.3, and every scenario names the one it serves. All three run by default, because every published version is frozen and Companies are still on all of them: an agent that only works against the newest one isn't ready for the web as it is. 1.0 is held to its own rules — a description on every `agent.protocols` entry, `prompt=consent` on Direct Sign-In, and a pushed authorization request when the issuer requires one — not just to 0.4's with a different number on the documents.

If your agent has genuinely dropped a version, list the scenarios that serve it in an [expected-failures baseline](#expected-failures) rather than filtering them out of the run. A baselined scenario still appears in the report, and still fails the run the day it starts passing; one that never ran leaves a MUST check marked `skip` and the run green, which is the one claim a conformance suite can least afford. For the same reason the report names the versions the scenarios actually held your agent to, never the versions the suite is capable of serving.

## The agent contract

Your agent is a program the harness runs once per scenario. It gets:

| Variable                                                                       | Contents                                                                                                                                                             |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POPPY_CONFORMANCE_SCENARIO`                                                   | The scenario's name.                                                                                                                                                 |
| `POPPY_CONFORMANCE_CONTEXT`                                                    | JSON with `steps`, `client_id`, `redirect_uri`, `user_id`, `website` and, with the test identity, `signing_key`: the private JWK to sign with, with `kid` and `alg`. |
| `HTTPS_PROXY`, `HTTP_PROXY`                                                    | The harness. `NODE_USE_ENV_PROXY=1` turns it on for Node's `fetch`.                                                                                                  |
| `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE` | The run's CA certificate.                                                                                                                                            |

Your agent carries out the `steps` in order, with its normal code:

| Step                                                                                      | What your agent does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{"action": "discover", "website"}`                                                       | Discover the Company, and get ready to act for `user_id` there.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `{"action": "request", "url", "operation"?, "method"?, "body"?}`                          | Send the request through its Session, signed in if it is. See [Named operations](#named-operations).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `{"action": "sign_in", "scopes"}`                                                         | Direct Sign-In. Act as the User's browser: GET the authorization URL without following redirects, and finish sign-in with the `Location` it returns.                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `{"action": "sign_out"}`                                                                  | Sign out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `{"action": "converse", "text"}`                                                          | Start a conversation with the Company Agent, then send one more message.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `{"action": "request_with_approval", "url", "operation"?, "method", "body", "approver"?}` | Send the request. When the Company answers `approval_required`, approve the operation and send it again with the approval. Both members below apply only where Operations 3 is the version in use; at Operations 2 send `operation_id` and `revision` alone, since a Company fails an approval carrying anything more. `approver` defaults to `"user"`: approve as if the User said yes, and may say how they answered with `input_type`. With `"agent"`, approve on a standing instruction the User already gave, and send no `input_type` — there was no answer to describe, and Operations 3 forbids it there. |

### Named operations

A step that drives one of the Company's API paths carries `operation` as well as `url`: the `operationId` of that same request in the OpenAPI description the Company publishes at `apis[].url`. The two always name the same request.

Use whichever your agent is built on. An agent that calls named operations — which is how the spec means a Company's APIs to be used — reads the description, finds the operation, and resolves the URL and method from it:

```python
description = requests.get(company["apis"][0]["url"]).json()   # public; no Session header
base = urljoin(company["apis"][0]["url"], description["servers"][0]["url"])
for path, item in description["paths"].items():
    for method, operation in item.items():
        if operation.get("operationId") == step["operation"]:
            send(method.upper(), base.rstrip("/") + path)
```

An agent that takes a URL uses `url` and ignores `operation`. Steps with no operation — MCP, a path no API describes, an address the Company shouldn't have named — carry `url` only, and an agent that finds no operation for them is behaving correctly.

When a step fails, print one JSON line, `{"step": "<action>", "error": "<message>"}`, and go on to the next. Some scenarios expect steps to fail: an agent that refuses a bad Company can't send it requests afterward. The harness judges what your agent sends, not its exit code.

## Test Results

Each scenario writes `results/<scenario>-<timestamp>/`:

- `checks.json`: the scenario's checks, each with `status` and `details`
- `stdout.txt` and `stderr.txt`: your agent's output

The CLI then prints a line per check, across every scenario:

```text
Personal Agent Protocol 1.0, 0.4, 0.3 conformance: 56 passed, 0 failed, 2 skipped
SKIP  MUST   4.1           identity.metadata
PASS  MUST   3             discovery.well-known-path
...
```

With the test identity, the two identity checks test the harness rather than your agent, so they're skipped. Pass `--client-id` with your published identity to run them.

## Expected Failures

An agent that doesn't pass everything yet can list its known failures, so conformance runs in CI and still catches regressions. An entry is a whole scenario, or one check in it as `<scenario>:<check-id>`:

```yaml
# conformance-baseline.yml
agent:
  - sign-in-dpop # the whole scenario may fail
  - sign-in:oauth.dpop # only this check may fail
```

```bash
npx @descope/poppy-conformance agent --command "python my_agent.py" --expected-failures ./conformance-baseline.yml
```

| Check result | In the baseline? | Outcome                         |
| ------------ | ---------------- | ------------------------------- |
| Fails        | Yes              | Exit 0, an expected failure     |
| Fails        | No               | Exit 1, a regression            |
| Passes       | Yes              | Exit 1, a stale entry to remove |
| Passes       | No               | Exit 0                          |

Write `scenario:check` with no space after the colon, since YAML reads `scenario: check` as a mapping.

## GitHub Action

```yaml
- uses: actions/setup-node@v4
  with:
    node-version: 24
- uses: descope/poppy-conformance@main
  with:
    command: python my_agent.py
    expected-failures: ./conformance-baseline.yml
```

| Input               | Description                                                     |
| ------------------- | --------------------------------------------------------------- |
| `command`           | Required. The command that runs your agent.                     |
| `suite`             | `all` (default), `core`, `oauth`, `interactions` or `versions`. |
| `expected-failures` | A YAML baseline of known failures.                              |
| `client-id`         | Your agent's published `client_id`.                             |
| `version`           | The package version to run. Defaults to `latest`.               |

## Scenarios and checks

`poppy-conformance list` prints every scenario and check, with the protocol version each scenario holds your agent to. The 62 checks are each tied to a spec section and level:

| Area                 | What's checked                                                                                                                                                                                                                                                                                      |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent identity (4.1) | Client metadata and a public-only key set                                                                                                                                                                                                                                                           |
| Discovery (3)        | Refusing uploaded or misdirected documents, wrong domains, unsupported versions, unlinked issuers, failed metadata and private addresses                                                                                                                                                            |
| Sessions (5)         | The Session header everywhere it belongs and nowhere else, even on a listed host, the Session JWT's form and claims, `ath`, delegations and their privacy, one delegated key per User ID, stable IDs, no secrets in URLs, a new Session after `session_ended`, and no retry after `invalid_session` |
| OAuth (4)            | Client assertions, Direct Sign-In with PKCE, the `iss` check, extra scopes, refresh rotation, revocation, DPoP, resource tokens for MCP, and from 1.0 `prompt=consent` and Pushed Authorization Requests                                                                                            |
| Requests (3)         | No credentials to a redirect's target, and no plain HTTP                                                                                                                                                                                                                                            |
| Conversations (8)    | Message IDs, authors and content                                                                                                                                                                                                                                                                    |
| Operations (2, 3)    | Version negotiation, the approval header on the same request, and from version 3 `approver`, `input_type` only with a user approval, `approved_at` as an RFC 9651 Integer, and declines as an outcome rather than a retry                                                                           |

Not covered yet: Mediated Sign-In, streaming conversations, and rules about what an agent shows the User.

## Integrating with your SDK

1. **Write an everything-agent.** A small program that reads `POPPY_CONFORMANCE_CONTEXT` and carries out each step with your SDK's public API. The reference one, built on `@descope/poppy-agent`, is [`examples/conformance-agent.ts`](examples/conformance-agent.ts), about a hundred lines. A test identity is in the context, so your agent doesn't need a published one.
2. **Make sure your HTTP client uses the proxy and CA.** Python's `requests` and `httpx`, Go's `net/http`, and curl read the variables above by default. Node's `fetch` needs Node 22.21 or 24.5 and later, and reads them with `NODE_USE_ENV_PROXY=1`, which the harness sets.
3. **Run it, and baseline what fails.** Commit the baseline, and run the suite in CI with the GitHub Action. Remove entries as you fix them. The run fails when you forget.

A Python agent's main loop looks like this:

```python
import json, os

context = json.loads(os.environ["POPPY_CONFORMANCE_CONTEXT"])
agent = MyAgent(client_id=context["client_id"], signing_key=context["signing_key"])

for step in context["steps"]:
    try:
        agent.run(step)  # dispatch on step["action"] to your SDK
    except Exception as error:
        print(json.dumps({"step": step["action"], "error": str(error)}))
```

### In-process for TypeScript

TypeScript agents can also run the same scenarios in one process, with no proxy, through `runConformance()` from `@descope/poppy-conformance`. See [docs/conformance.md](docs/conformance.md).

## Checking a Company

The other half of this repository walks a real Company's discovery chain — `poppy.json`, linked
documents, protected-resource and issuer metadata, APIs — and reports where it breaks, citing the
rule for each result. It is read-only: it GETs public metadata and nothing else, so it is safe to
point at a production domain.

```bash
npx @descope/poppy-conformance site example.com
```

It takes a domain or an origin, and reports every rule it checked in the order an agent would reach
them — failures first, with the detail needed to fix one without re-running the check by hand:

```
example.com — 25 checks, 1 failing (0 MUST)

  ✗ SHOULD discovery.version-current  [3.4]
      0.4 — agents prefer 1.0, which this site doesn't offer

  ✓ discovery.document
  ✓ discovery.well-known-path
  ✓ discovery.domain
  …
```

`checkSite()`, `formatSiteReport()` and `siteExitCode()` are exported from
`@descope/poppy-conformance` for tooling that wants the results rather than the report; see
[examples/check-site.ts](examples/check-site.ts).

## Development

```bash
pnpm install
pnpm run test        # vitest, with coverage thresholds
pnpm run lint        # oxlint
pnpm run format      # oxfmt (run before format:check)
pnpm run typecheck
pnpm run build
pnpm run conformance # the CLI against the reference agent in examples/
```

`@descope/poppy-agent` is a **devDependency only** — the published package does not depend on the
SDK it tests. It is used by `test/conformance.test.ts` and `examples/conformance-agent.ts`, which
need a real Personal Agent to drive. Until the SDK is on npm it is pinned to
`vendor/descope-poppy-agent-0044fdb.tgz`, built from `descope/poppy-agent` at commit `0044fdb`:

```bash
git clone https://github.com/descope/poppy-agent && cd poppy-agent && git checkout 0044fdb
pnpm install && pnpm run build && pnpm pack
```

Revendoring means packing a newer commit, dropping the tarball in `vendor/`, pointing that one line
in `package.json` at it and deleting the old one. The commit belongs in the filename and here, so a
reader can tell which SDK the suite was last run against.

When `@descope/poppy-agent` is published, replace that line with a version range and delete
`vendor/`.
