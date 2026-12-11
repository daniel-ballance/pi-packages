import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { workspacePackages } from "../scripts/root-package.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const DEP_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"] as const;
const REGISTRY_LIKE = /^(?:\^|~|>=|<=|>|<)?\d+(?:\.\d+){0,2}(?:[-+].*)?$/;
const CARET_STABLE = /^\^\d+\.\d+\.\d+$/;

function findSkills(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", ".git", ".venv", "__pycache__", "fixtures"].includes(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...findSkills(full));
    else if (entry.isFile() && entry.name === "SKILL.md") found.push(dirname(full));
  }
  return found.sort();
}

test("all registry dependencies use caret stable ranges with no exact pins or prereleases", () => {
  const dirs = [".", ...[...workspacePackages(root).values()].map(w => w.dir)];
  const violations: string[] = [];
  for (const dir of dirs) {
    const manifestPath = join(root, dir, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, Record<string, string> | undefined>;
    for (const section of DEP_SECTIONS) {
      for (const [name, spec] of Object.entries(manifest[section] ?? {})) {
        if (!REGISTRY_LIKE.test(spec)) continue;
        if (!CARET_STABLE.test(spec)) {
          violations.push(`${dir}/package.json ${section}.${name} = ${JSON.stringify(spec)} (use ^X.Y.Z via node scripts/update-dependencies.mjs; no exact pins or prereleases)`);
        }
      }
    }
  }
  assert.deepEqual(violations, []);
});

test("pnpm and npm workspace config enforce ignore-scripts and no release-age quarantine", () => {
  const npmrc = readFileSync(join(root, ".npmrc"), "utf8");
  assert.match(npmrc, /^ignore-scripts=true$/m, ".npmrc must set ignore-scripts=true");

  const pnpm = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8");
  assert.match(pnpm, /^ignoreScripts:\s*true$/m, "pnpm-workspace.yaml must set ignoreScripts: true");
  assert.match(pnpm, /^minimumReleaseAge:\s*0$/m, "pnpm-workspace.yaml must keep minimumReleaseAge: 0");
  assert.doesNotMatch(pnpm, /^\s*minimumReleaseAgeExclude\s*:/m, "pnpm-workspace.yaml must not add release-age exclusions");
});

test("every package under packages/ belongs to piBundle, defines check/test scripts, and locks dependencies", () => {
  const rootManifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { piBundle: string[] };
  const bundled = new Set(rootManifest.piBundle);
  const packageDirs = readdirSync(join(root, "packages"), { withFileTypes: true })
    .filter(d => d.isDirectory() && existsSync(join(root, "packages", d.name, "package.json")))
    .map(d => `packages/${d.name}`)
    .sort();

  assert.ok(packageDirs.length > 0);
  for (const dir of packageDirs) {
    assert.ok(bundled.has(dir), `${dir} must be listed in package.json#piBundle (then run node scripts/root-package.mjs)`);
    const manifest = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    assert.ok(manifest.scripts?.check, `${dir}/package.json must define a check script`);
    assert.ok(manifest.scripts?.test, `${dir}/package.json must define a test script`);
    const hasDeps = [manifest.dependencies, manifest.devDependencies, manifest.peerDependencies, manifest.optionalDependencies]
      .some(section => Object.keys(section ?? {}).length > 0);
    if (hasDeps) {
      assert.ok(existsSync(join(root, dir, "package-lock.json")), `${dir} declares dependencies and must commit a standalone package-lock.json`);
    }
  }
  assert.ok(!bundled.has("scripts/lint-skill"), "scripts/lint-skill is a repository tool, not a piBundle member");
});

test("every package skill directory is strictly linted in its package check script", () => {
  const skills = findSkills(join(root, "packages"));
  assert.ok(skills.length > 0, "expected shipped package skills");
  for (const skillDir of skills) {
    const relToRoot = relative(root, skillDir).replaceAll("\\", "/");
    const pkgDir = relToRoot.split("/").slice(0, 2).join("/");
    const relToPkg = relative(join(root, pkgDir), skillDir).replaceAll("\\", "/");
    const manifest = JSON.parse(readFileSync(join(root, pkgDir, "package.json"), "utf8")) as { scripts?: { check?: string } };
    const checkScript = manifest.scripts?.check ?? "";
    assert.ok(
      checkScript.includes("lint-skill.mjs") && checkScript.includes("--strict") && checkScript.includes(relToPkg),
      `${pkgDir}/package.json scripts.check must run lint-skill.mjs --strict on ${relToPkg}`,
    );
  }
});

test("scripts/check.sh automatically disables npm offline mode for packaging tests under pnpm", () => {
  const checkSh = readFileSync(join(root, "scripts/check.sh"), "utf8");
  assert.match(checkSh, /PACKAGE_MANAGER.*==.*pnpm[\s\S]*PI_PACKAGING_NPM_OFFLINE=false/);
});

function findMarkdownFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", ".git", ".venv", "__pycache__", "fixtures"].includes(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...findMarkdownFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".md")) found.push(relative(root, full).replaceAll("\\", "/"));
  }
  return found.sort();
}

test("all non-skill repository Markdown files contain no broken relative links", () => {
  // Skill directories use skill-root link resolution and are checked by lint-skill --strict.
  const skillDirs = findSkills(root).map(dir => relative(root, dir).replaceAll("\\", "/") + "/");
  const docs = findMarkdownFiles(root).filter(file => !skillDirs.some(prefix => file.startsWith(prefix)));
  assert.ok(docs.length > 0);

  const broken: string[] = [];
  for (const file of docs) {
    const content = readFileSync(join(root, file), "utf8").replace(/```[\s\S]*?```/g, "");
    for (const match of content.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
      const target = match[1]!;
      if (/^(?:https?:|mailto:|#)/.test(target)) continue;
      const targetPath = target.split("#")[0]!;
      if (!targetPath) continue;
      const resolved = resolve(dirname(join(root, file)), targetPath);
      if (!existsSync(resolved)) broken.push(`${file} -> ${target}`);
    }
  }
  assert.deepEqual(broken, []);
});
