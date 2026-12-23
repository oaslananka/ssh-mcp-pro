// Keep config bundling independent of Vitest/Vite runtime package resolution.
import type { ViteUserConfig } from "vitest/config";

const nodeProjectConfig = {
  environment: "node" as const,
  setupFiles: ["test/setup-windows-temp.ts", "test/setup-darwin-temp.ts", "test/setup-logs.ts"],
};

const sequentialForkConfig = {
  pool: "forks",
  maxWorkers: 1,
  fileParallelism: false,
} as const;

export default {
  test: {
    reporters: ["default", "junit"],
    outputFile: {
      junit: "test-results/junit.xml",
    },
    projects: [
      {
        test: {
          name: "unit",
          include: ["test/unit/**/*.test.{ts,mjs}"],
          // Windows private-path checks start PowerShell per operation. Several
          // otherwise passing tests exceed the default 5s deadline on a loaded
          // Windows workstation.
          ...(process.platform === "win32" ? { testTimeout: 20_000 } : {}),
          ...nodeProjectConfig,
        },
      },
      {
        test: {
          name: "integration",
          include: ["test/integration/**/*.test.ts"],
          ...nodeProjectConfig,
          ...sequentialForkConfig,
        },
      },
      {
        test: {
          name: "e2e",
          include: ["test/e2e/**/*.test.ts"],
          ...nodeProjectConfig,
          ...sequentialForkConfig,
        },
      },
      {
        test: {
          name: "perf",
          include: ["test/perf/**/*.test.ts"],
          testTimeout: 180_000,
          hookTimeout: 60_000,
          ...nodeProjectConfig,
          ...sequentialForkConfig,
        },
      },
    ],
    coverage: {
      provider: "v8",
      include: [
        "src/**/*.ts",
        "scripts/lib/maintenance-cli-input.mjs",
        "scripts/lib/command.mjs",
        "scripts/lib/resolve-executable.mjs",
      ],
      exclude: ["src/**/*.d.ts", "src/index.ts", "src/render-http.ts"],
      reporter: ["text", "lcov", "html", "cobertura"],
      thresholds: {
        branches: 85,
        functions: 85,
        lines: 90,
        statements: 90,
        "src/remote/**": {
          branches: 75,
          functions: 80,
          lines: 85,
          statements: 85,
        },
      },
    },
  },
} satisfies ViteUserConfig;
