import { afterEach, describe, expect, it, vi } from "vitest";
import { main, noArgs, numberFlag, parseArgs, site } from "../src/internal/cli.ts";

describe("parseArgs", () => {
  it("reads the command, its flags and repeated flags", () => {
    const { command, args, flags } = parseArgs(["agent", "--scenario", "a", "--scenario", "b"]);
    expect(command).toBe("agent");
    expect(args).toEqual([]);
    expect(flags.get("scenario")).toEqual(["a", "b"]);
  });

  it("treats --verbose as a flag that takes no value", () => {
    const { flags } = parseArgs(["agent", "--verbose", "--suite", "oauth"]);
    expect(flags.get("verbose")).toEqual(["true"]);
    expect(flags.get("suite")).toEqual(["oauth"]);
  });

  it("rejects a flag with nothing after it, rather than reading the next flag as its value", () => {
    expect(() => parseArgs(["agent", "--command"])).toThrow("--command needs a value");
  });

  it("collects bare arguments instead of rejecting them, which is what `site` needs", () => {
    const { command, args } = parseArgs(["site", "example.com"]);
    expect(command).toBe("site");
    expect(args).toEqual(["example.com"]);
  });
});

describe("noArgs", () => {
  // parseArgs used to throw on any bare argument. Now that it collects them for `site`, this is
  // the only thing standing between `agent --suite oauth core` and a run of the wrong suite.
  it("rejects a stray word", () => {
    expect(() => noArgs(["core"])).toThrow("unexpected argument core");
  });

  it("accepts none", () => {
    expect(() => noArgs([])).not.toThrow();
  });
});

describe("numberFlag", () => {
  const flags = (value: string) => new Map([["timeout", [value]]]);

  it("falls back when the flag is absent", () => {
    expect(numberFlag(new Map(), "timeout", 15_000)).toBe(15_000);
  });

  it("reads a number", () => {
    expect(numberFlag(flags("500"), "timeout", 15_000)).toBe(500);
  });

  it("rejects a word, which would otherwise be a NaN timeout that never fires", () => {
    expect(() => numberFlag(flags("soon"), "timeout", 15_000)).toThrow(
      "--timeout soon is not a positive whole number of milliseconds",
    );
  });

  it("rejects zero and negatives", () => {
    expect(() => numberFlag(flags("0"), "timeout", 15_000)).toThrow();
    expect(() => numberFlag(flags("-1"), "timeout", 15_000)).toThrow();
  });

  // The two values below are rejected for what they do further down, so each case asserts that
  // behaviour as well — a cap with no reason recorded is one a later edit relaxes.
  it("rejects a fraction, which AbortSignal.timeout throws on", () => {
    expect(() => numberFlag(flags("1500.5"), "timeout", 15_000)).toThrow();
    expect(() => AbortSignal.timeout(1500.5)).toThrow(/out of range/i);
  });

  it("rejects a delay past 2^31-1, which a timer silently truncates to 1ms", () => {
    expect(() => numberFlag(flags("5000000000"), "timeout", 15_000)).toThrow();
    // Not a throw at the boundary — a warning and a 1ms delay, which is why the cap is here and
    // not at the 2^32-1 that AbortSignal.timeout actually rejects.
    expect(() => AbortSignal.timeout(2_147_483_648)).not.toThrow();
    expect(numberFlag(flags("2147483647"), "timeout", 15_000)).toBe(2_147_483_647);
  });
});

describe("the site command", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Nothing is served, so every document is a 404 and the first MUST fails. */
  function serveNothing(): void {
    vi.stubGlobal("fetch", async () => new Response("not found", { status: 404 }));
  }

  it("needs a subject", async () => {
    await expect(site([], new Map())).rejects.toThrow("site needs a domain or an origin");
  });

  it("rejects a second subject rather than silently checking only the first", async () => {
    await expect(site(["a.test", "b.test"], new Map())).rejects.toThrow(
      "unexpected argument b.test",
    );
  });

  it("exits 1 and prints the report when a MUST fails", async () => {
    serveNothing();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await site(["shop.test"], new Map())).toBe(1);
    // The subject is echoed back as it was typed, so a pasted report says what was checked.
    expect(log.mock.calls[0]?.[0]).toContain("shop.test");
    log.mockRestore();
  });

  it("validates --timeout before making a single request", async () => {
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    await expect(site(["shop.test"], new Map([["timeout", ["soon"]]]))).rejects.toThrow(
      "--timeout soon is not a positive whole number of milliseconds",
    );
    expect(fetched).not.toHaveBeenCalled();
  });
});

describe("main", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("lists scenarios and checks", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubGlobal("process", { ...process, argv: ["node", "cli", "list"] });
    expect(await main()).toBe(0);
    expect(log.mock.calls[0]?.[0]).toBe("Scenarios:");
  });

  it("prints the usage and exits 0 for help", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubGlobal("process", { ...process, argv: ["node", "cli", "help"] });
    expect(await main()).toBe(0);
  });

  it("exits 2 for a command it does not have", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubGlobal("process", { ...process, argv: ["node", "cli", "sites"] });
    expect(await main()).toBe(2);
  });

  it("rejects a bare argument on a command that takes none", async () => {
    vi.stubGlobal("process", { ...process, argv: ["node", "cli", "list", "core"] });
    await expect(main()).rejects.toThrow("unexpected argument core");
  });

  it("routes site to the site check", async () => {
    vi.stubGlobal("fetch", async () => new Response("not found", { status: 404 }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubGlobal("process", { ...process, argv: ["node", "cli", "site", "shop.test"] });
    expect(await main()).toBe(1);
    expect(log.mock.calls[0]?.[0]).toContain("shop.test");
  });
});
