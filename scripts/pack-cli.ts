import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import effect from "effect/package.json" with { type: "json" };
import pkg from "../package.json" with { type: "json" };

// Stage only the thin client and skill, not the app, server or their dependencies.
const stage = mkdtempSync(join(tmpdir(), "nixi-cli-"));
try {
  const bin = "bin/nixi.mjs";
  await build({
    entryPoints: ["src/cli/main.ts"],
    outfile: join(stage, bin),
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    banner: { js: "#!/usr/bin/env node" },
  });
  chmodSync(join(stage, bin), 0o755);
  mkdirSync(join(stage, "skills/nixi"), { recursive: true });
  for (const file of ["LICENSE", "skills/nixi/SKILL.md"]) {
    copyFileSync(file, join(stage, file));
  }
  writeFileSync(
    join(stage, "package.json"),
    JSON.stringify(
      {
        name: "nixi-cli",
        version: pkg.version,
        private: true,
        license: "MIT",
        type: "module",
        engines: pkg.engines,
        bin: { nixi: bin },
        dependencies: {
          "@effect/platform-node-shared":
            pkg.devDependencies["@effect/platform-node-shared"],
          effect: effect.version,
        },
      },
      null,
      2,
    ),
  );
  execFileSync("pnpm", ["pack", "--pack-destination", process.cwd()], {
    cwd: stage,
    stdio: "inherit",
  });
} finally {
  rmSync(stage, { recursive: true, force: true });
}
