import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      enabled: true,
      provider: "v8",
      include: ["src/**"],
      // ponytail: floors just under what the suite covers today; raise them as tests grow.
      thresholds: { statements: 83, branches: 75, functions: 94, lines: 85 },
    },
  },
});
