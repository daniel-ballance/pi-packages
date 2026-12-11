import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const sharedCopies = JSON.parse(readFileSync(join(root, "shared/copies.json"), "utf8")) as Record<string, string[]>;
const hostCopyPaths = new Set(sharedCopies["host.ts"] ?? []);

function walkTs(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkTs(full));
    else if (entry.isFile() && /\.[cm]?ts$/.test(entry.name)) results.push(full);
  }
  return results.sort();
}

/** Replace comments (and optionally string/template text) with spaces while keeping line breaks intact. */
function maskSource(source: string, maskStrings: boolean): string {
  const out = Array.from(source);
  const blank = (start: number, end: number) => {
    for (let i = start; i < end; i++) if (out[i] !== "\n" && out[i] !== "\r") out[i] = " ";
  };
  let i = 0;
  const n = source.length;
  const templateDepth: number[] = [];
  while (i < n) {
    const ch = source[i], next = source[i + 1];
    if (ch === "/" && next === "/") {
      const start = i;
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      blank(start, i);
      continue;
    }
    if (ch === "/" && next === "*") {
      const start = i;
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      blank(start, i);
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch, start = i++;
      while (i < n && source[i] !== quote) {
        if (source[i] === "\\") i += 2;
        else i++;
      }
      i = Math.min(n, i + 1);
      if (maskStrings) blank(start, i);
      continue;
    }
    if (ch === "`") {
      const start = i++;
      while (i < n) {
        if (source[i] === "\\") { i += 2; continue; }
        if (source[i] === "$" && source[i + 1] === "{") {
          if (maskStrings) blank(start, i + 2);
          templateDepth.push(0);
          i += 2;
          break;
        }
        if (source[i] === "`") {
          i++;
          if (maskStrings) blank(start, i);
          break;
        }
        i++;
      }
      continue;
    }
    if (templateDepth.length > 0) {
      if (ch === "{") { templateDepth[templateDepth.length - 1]!++; i++; continue; }
      if (ch === "}") {
        if (templateDepth[templateDepth.length - 1] === 0) {
          templateDepth.pop();
          const start = i++;
          while (i < n) {
            if (source[i] === "\\") { i += 2; continue; }
            if (source[i] === "$" && source[i + 1] === "{") {
              if (maskStrings) blank(start, i + 2);
              templateDepth.push(0);
              i += 2;
              break;
            }
            if (source[i] === "`") {
              i++;
              if (maskStrings) blank(start, i);
              break;
            }
            i++;
          }
          continue;
        }
        templateDepth[templateDepth.length - 1]!--;
        i++;
        continue;
      }
    }
    i++;
  }
  return out.join("");
}

function lineOf(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) if (source[i] === "\n") line++;
  return line;
}

const DIRECT_T3_ENV = /(?:process\.env|\benv)\s*(?:\.\s*T3_MCP_URL\b|\[\s*["'`]T3_MCP_URL["'`]\s*\])|\{[^}]*\bT3_MCP_URL\b[^}]*\}\s*=\s*(?:process\.)?env\b|\bstartsWith\s*\(\s*["'`]T3CODE_["'`]\s*\)/g;

export function findDirectT3EnvReads(source: string): number[] {
  const code = maskSource(source, false);
  const lines: number[] = [];
  for (const match of code.matchAll(DIRECT_T3_ENV)) lines.push(lineOf(source, match.index));
  return lines;
}

/** Return 1-based lines of `.ui.<member>` accesses that lack a guarding `hasUI` check in an enclosing scope. */
export function findUnguardedUiCalls(source: string): number[] {
  const code = maskSource(source, true);
  // Build active brace-block intervals so we know which blocks enclose each `.ui.` access.
  interface Block { open: number; close: number; header: string; statements: string; }
  const stack: { open: number; header: string }[] = [];
  const blocks: Block[] = [];
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "{") {
      // Capture up to 160 chars before `{` to see if this block is the body of `if (...hasUI...)`.
      const headerStart = Math.max(0, i - 160);
      stack.push({ open: i, header: code.slice(headerStart, i) });
    } else if (code[i] === "}" && stack.length > 0) {
      const top = stack.pop()!;
      blocks.push({ open: top.open, close: i, header: top.header, statements: "" });
    }
  }

  const unguarded: number[] = [];
  for (const match of code.matchAll(/\b[A-Za-z_$][\w$]*\??\.ui\.[A-Za-z_$][\w$]*/g)) {
    const pos = match.index;
    // Check inline guard on the same statement (e.g. `if (ctx.hasUI) ctx.ui.notify(...)` or `ctx.hasUI && ctx.ui...`).
    const stmtStart = Math.max(code.lastIndexOf(";", pos), code.lastIndexOf("{", pos), code.lastIndexOf("}", pos)) + 1;
    const inlinePrefix = code.slice(stmtStart, pos);
    if (/\bhasUI\b/.test(inlinePrefix)) continue;

    // Inspect enclosing blocks from innermost outward.
    const enclosing = blocks
      .filter(b => b.open < pos && b.close > pos)
      .sort((a, b) => b.open - a.open);

    let guarded = false;
    for (const block of enclosing) {
      // 1. Block itself is a conditional branch guarded by `hasUI`: `if (...hasUI...) { ... }`
      const headerTail = block.header.slice(Math.max(block.header.lastIndexOf(";"), block.header.lastIndexOf("{"), block.header.lastIndexOf("}")) + 1);
      if (/\bif\s*\([^)]*\bhasUI\b[^)]*\)\s*$/.test(headerTail)) {
        guarded = true;
        break;
      }
      // 2. Direct top-level statements inside this enclosing block (excluding nested `{...}` sub-blocks)
      //    preceding `pos` contain an early exit on `!hasUI` (e.g. `if (!ctx.hasUI) return` or `throw`).
      let directBefore = "";
      let depth = 0;
      for (let k = block.open + 1; k < pos; k++) {
        if (code[k] === "{") depth++;
        else if (code[k] === "}") depth--;
        else if (depth === 0) directBefore += code[k];
      }
      if (/\bif\s*\([^)]*![^)]*\bhasUI\b[^)]*\)\s*(?:return\b|throw\b)/.test(directBefore)) {
        guarded = true;
        break;
      }
    }
    if (!guarded) unguarded.push(lineOf(source, pos));
  }
  return unguarded;
}

test("extensions detect T3 only through shared/host.ts copies, never by reading T3_MCP_URL/T3CODE_ directly", () => {
  const violations: string[] = [];
  for (const pkg of readdirSync(join(root, "packages"), { withFileTypes: true }).filter(d => d.isDirectory())) {
    const extDir = join(root, "packages", pkg.name, "extensions");
    for (const file of walkTs(extDir)) {
      const rel = relative(root, file).replaceAll("\\", "/");
      if (hostCopyPaths.has(rel)) continue;
      const lines = findDirectT3EnvReads(readFileSync(file, "utf8"));
      for (const line of lines) {
        violations.push(`${rel}:${line} reads T3_MCP_URL/T3CODE_ directly; import detectHost/isT3CommandDiscovery from a generated shared/host.ts copy (shared/copies.json + node scripts/sync-shared.mjs)`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test("every host-sensitive package listed in shared/copies.json uses src/host.ts and tests both cli and t3 hosts", () => {
  for (const target of hostCopyPaths) {
    assert.match(
      target,
      /^packages\/[^/]+\/extensions\/[^/]+\/src\/host\.ts$/,
      `shared/copies.json host.ts target ${target} must use the canonical packages/<pkg>/extensions/<ext>/src/host.ts layout`,
    );
  }
  const packages = [...new Set([...hostCopyPaths].map(target => target.split("/")[1]).filter((name): name is string => Boolean(name)))].sort();
  assert.ok(packages.length > 0, "shared/copies.json must list host.ts consumers");
  for (const pkg of packages) {
    const manifestPath = join(root, "packages", pkg, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { scripts?: { test?: string } };
    const script = manifest.scripts?.test ?? "";
    assert.ok(script.includes("&&"), `packages/${pkg}/package.json scripts.test must run both cli and t3 host passes`);
    assert.match(script, /T3_MCP_URL=http/, `packages/${pkg}/package.json scripts.test must run a T3 host pass with a fake T3_MCP_URL`);
    const parts = script.split("&&").map(part => part.trim());
    assert.ok(
      parts.some(part => !/T3_MCP_URL=http/.test(part)),
      `packages/${pkg}/package.json scripts.test must also run a cli host pass without T3_MCP_URL`,
    );
  }
});

test("every ctx.ui access in package extensions is guarded by hasUI", () => {
  const violations: string[] = [];
  for (const pkg of readdirSync(join(root, "packages"), { withFileTypes: true }).filter(d => d.isDirectory())) {
    const extDir = join(root, "packages", pkg.name, "extensions");
    for (const file of walkTs(extDir)) {
      const rel = relative(root, file).replaceAll("\\", "/");
      const lines = findUnguardedUiCalls(readFileSync(file, "utf8"));
      for (const line of lines) {
        violations.push(`${rel}:${line} calls .ui without a guarding hasUI check`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test("static host-parity detectors catch synthetic violations", () => {
  assert.deepEqual(findDirectT3EnvReads('const x = process.env.T3_MCP_URL ? "t3" : "cli";'), [1]);
  assert.deepEqual(findDirectT3EnvReads('const { T3_MCP_URL } = process.env;'), [1]);
  assert.deepEqual(findDirectT3EnvReads('const isDisc = Object.keys(env).some(k => k.startsWith("T3CODE_"));'), [1]);
  assert.deepEqual(findDirectT3EnvReads('const msg = "T3 Code sets T3_MCP_URL"; // process.env.T3_MCP_URL'), []);

  assert.deepEqual(findUnguardedUiCalls("function f(ctx) { ctx.ui.notify('hi'); }"), [1]);
  assert.deepEqual(findUnguardedUiCalls("function f(ctx) { if (ctx.hasUI) { ctx.ui.notify('a'); } ctx.ui.notify('b'); }"), [1]);
  assert.deepEqual(findUnguardedUiCalls("function f(ctx) { if (!ctx.hasUI) return; ctx.ui.notify('ok'); }"), []);
  assert.deepEqual(findUnguardedUiCalls("function f(ctx) { if (!ctx.hasUI) throw new Error('no ui'); await ctx.ui.confirm('ok'); }"), []);
  assert.deepEqual(findUnguardedUiCalls("function f(ctx) { if (ctx.hasUI) ctx.ui.notify('ok'); }"), []);
  assert.deepEqual(findUnguardedUiCalls("function f(ctx) { if (ctx.mode === 'tui' && ctx.hasUI) { const g = () => ctx.ui.theme.fg('dim', 'x'); } }"), []);
});
