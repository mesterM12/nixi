import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const projectRoot = fileURLToPath(new URL(".", import.meta.url));
const srcDir = resolve(projectRoot, "src");
const setupFile = resolve(projectRoot, "tests/setup.ts");
const componentsSetupFile = resolve(projectRoot, "tests/components/setup.ts");

export default defineConfig({
  root: projectRoot,
  resolve: { alias: { "@": srcDir } },
  test: {
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "json-summary"],
      include: [
        "src/queue.ts",
        "src/validation.ts",
        "src/store.ts",
        "src/engine.ts",
        "src/media.ts",
        "src/folders.ts",
        "src/contained-files.ts",
        "src/browser-cookies.ts",
        "src/app.ts",
        "src/http/*.ts",
        "src/lib/library.ts",
        "src/lib/format.ts",
        "src/lib/identity.ts",
        "src/lib/theme.ts",
        "src/lib/links.ts",
        "src/lib/api.ts",
        "src/hooks/*.ts",
        "raycast/src/nixi.ts",
        "src/components/nixi/*.tsx",
      ],
      exclude: ["src/components/ui/**"],
      thresholds: { statements: 85, branches: 80, functions: 80, lines: 85 },
    },
    projects: [
      {
        test: {
          name: "unit",
          setupFiles: [setupFile],
          include: ["tests/unit/**/*.test.ts", "raycast/tests/**/*.test.ts"],
          environment: "node",
        },
      },
      {
        test: {
          name: "integration",
          setupFiles: [setupFile],
          include: ["tests/integration/**/*.test.ts"],
          environment: "node",
          testTimeout: 60000,
          hookTimeout: 15000,
        },
      },
      {
        test: {
          name: "components",
          root: projectRoot,
          include: ["tests/components/**/*.test.tsx"],
          environment: "jsdom",
          setupFiles: [setupFile, componentsSetupFile],
          alias: { "@": srcDir },
        },
      },
    ],
  },
});
