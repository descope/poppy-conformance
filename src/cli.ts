#!/usr/bin/env node
/**
 * The bin entry. It runs `main` and nothing else; the command itself lives in internal/cli.ts so a
 * test can import it without starting a run. A thrown error prints its message and the usage, and
 * exits 2 — distinct from 1, which means the suite ran and something failed.
 */
import { main, USAGE } from "./internal/cli.ts";

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    console.error(`\n${USAGE}`);
    process.exitCode = 2;
  },
);
