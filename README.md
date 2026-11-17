# Poppy Conformance

Conformance tests for the [Personal Agent Protocol](https://personalagentprotocol.org) (Poppy),
in two halves:

- an **agent-side suite** — a strict mock Company that holds a Personal Agent to the spec, in any
  language, over a CLI and a GitHub Action;
- a **company-side checker** — walks a real domain's discovery chain and reports where it breaks.

Moved here from [`descope/poppy-js`](https://github.com/descope/poppy-js) so it can version and
release independently of the TypeScript SDK.
