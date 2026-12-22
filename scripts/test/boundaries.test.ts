import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Biome checks the import rules of `docs/architecture.md` for ordinary import statements. These are
 * the ways around it: imports it does not look at, and manifests that declare what they may not use.
 */
const root = fileURLToPath(new URL("../..", import.meta.url));
const ALLOWED_DEPENDENCIES: Record<string, readonly string[]> = {
  core: ["fast-check", "zod"],
  host: ["@auto-pi-lot/core"],
  worker: ["@auto-pi-lot/core"],
  pi: ["@auto-pi-lot/core", "@earendil-works/pi-coding-agent"],
  cli: ["@auto-pi-lot/core", "@auto-pi-lot/host", "@auto-pi-lot/pi", "@auto-pi-lot/worker"],
};

const HIDDEN_IMPORTS: readonly (readonly [string, RegExp])[] = [
  ["require()", /\brequire\s*\(/],
  ["createRequire", /\bcreateRequire\b/],
  ["getBuiltinModule", /\bgetBuiltinModule\b/],
  ["import() of something other than a plain string", /\bimport\s*\(\s*(?!["'][^"']+["']\s*\))/],
  ["import() of a Node module", /\bimport\s*\(\s*["']node:/],
];

function hiddenImports(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "");
  return HIDDEN_IMPORTS.filter(([, pattern]) => pattern.test(code)).map(([name]) => name);
}

test("the scan sees the forms the linter does not", () => {
  for (const planted of [
    'const fs = require("node:fs");',
    "await import(`node:fs`);",
    "await import(name);",
    'type Stats = import("node:fs").Stats;',
    'process.getBuiltinModule("node:fs");',
    'import { createRequire } from "node:module";',
  ]) {
    assert.notDeepEqual(hiddenImports(planted), [], planted);
  }
  assert.deepEqual(hiddenImports('const pi = await import("@auto-pi-lot/pi"); // require(x)\n/* require(y) */'), []);
});

test("no package source imports in a way the linter cannot check", () => {
  for (const name of Object.keys(ALLOWED_DEPENDENCIES)) {
    const directory = join(root, "packages", name, "src");
    for (const entry of readdirSync(directory, { recursive: true, encoding: "utf8" })) {
      if (!/\.[cm]?tsx?$/.test(entry)) continue;
      const file = join(directory, entry);
      assert.deepEqual(hiddenImports(readFileSync(file, "utf8")), [], relative(root, file));
    }
  }
});

test("every package declares only what its layer may use, and keeps its code in src", () => {
  const packages = readdirSync(join(root, "packages")).filter((name) =>
    existsSync(join(root, "packages", name, "package.json")),
  );
  assert.deepEqual(packages.sort(), Object.keys(ALLOWED_DEPENDENCIES).sort(), "a new package needs a rule here");
  for (const name of packages) {
    const manifest = JSON.parse(readFileSync(join(root, "packages", name, "package.json"), "utf8"));
    const declared = Object.keys({
      ...manifest.dependencies,
      ...manifest.peerDependencies,
      ...manifest.optionalDependencies,
      ...manifest.devDependencies,
    });
    assert.deepEqual(
      declared.filter((dependency) => !ALLOWED_DEPENDENCIES[name]?.includes(dependency)),
      [],
      `packages/${name}/package.json`,
    );
    const code = readdirSync(join(root, "packages", name)).filter((entry) => /^lib$|\.[cm]?[jt]s$/.test(entry));
    assert.deepEqual(code, [], `packages/${name} keeps code outside src, where no import rule applies`);
  }
});

test("an override never holds a dependency below the version its package asks for", () => {
  const parts = (version: string) => version.split(".").map(Number) as [number, number, number];
  const { overrides } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const { packages } = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  for (const [parent, pinned] of Object.entries(overrides as Record<string, Record<string, string>>)) {
    for (const [name, version] of Object.entries(pinned)) {
      const wanted = packages[`node_modules/${parent}`].dependencies[name] as string;
      assert.match(wanted, /^\d+\.\d+\.\d+$/, `${parent} names an exact version of ${name}`);
      const [a, b] = [parts(version), parts(wanted)];
      const order = a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
      assert.ok(
        order > 0,
        `the override ${name}@${version} is not newer than the ${wanted} ${parent} asks for: remove it`,
      );
    }
  }
});
