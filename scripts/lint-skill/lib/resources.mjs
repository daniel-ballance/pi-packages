// @ts-check

import fs from "node:fs";
import path from "node:path";
import { addFinding, addOperational, compareStrings, errorMessage } from "./report.mjs";

/**
 * @typedef {import("./lint-skill.mjs").InitialState} InitialState
 * @typedef {import("./lint-skill.mjs").LintState} LintState
 */
const EXCLUDED_DIRECTORIES = new Set([".git", "node_modules", "__pycache__", ".pytest_cache"]);

/**
 * @param {string} root
 * @param {string} target
 */
function isWithin(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * @param {fs.Stats | null} stat
 * @returns {boolean}
 */
export function isRegularFile(stat) {
  return stat?.isFile?.() === true;
}

/** @param {fs.Stats | null} stat */
function isDirectory(stat) {
  return stat?.isDirectory?.() === true;
}

/** @param {fs.Stats} stat */
function isSymlink(stat) {
  return stat?.isSymbolicLink?.() === true;
}

/** @param {unknown} error */
function isMissing(error) {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  return error.code === "ENOENT" || error.code === "ENOTDIR";
}

/**
 * @param {LintState} state
 * @param {string} filePath
 * @returns {string | null}
 */
export function canonicalPath(state, filePath) {
  try {
    const real = fs.realpathSync(filePath);
    return isWithin(state.scopeReal ?? state.scopeLexical, real) ? real : null;
  } catch {
    return null;
  }
}

/**
 * @param {LintState} state
 * @param {string} filePath
 * @param {boolean} followSymlink
 * @returns {fs.Stats | null}
 */
export function fileStat(state, filePath, followSymlink) {
  try {
    return followSymlink ? fs.statSync(filePath) : fs.lstatSync(filePath);
  } catch (error) {
    if (isMissing(error)) return null;
    addOperational(state, "operational/stat", `Could not inspect ${filePath}: ${errorMessage(error)}`, filePath);
    return null;
  }
}

/**
 * @param {InitialState} state
 * @returns {state is InitialState & {rootReal: string}}
 */
export function validateRoot(state) {
  let stat;
  try {
    stat = fs.statSync(state.root);
  } catch (error) {
    addOperational(state, "operational/root", `Skill directory could not be opened: ${errorMessage(error)}`, state.root);
    return false;
  }
  if (!isDirectory(stat)) {
    addOperational(state, "operational/root", "The supplied skill path is not a directory.", state.root);
    return false;
  }
  try {
    state.rootReal = fs.realpathSync(state.root);
  } catch (error) {
    addOperational(state, "operational/root", `Skill directory could not be resolved: ${errorMessage(error)}`, state.root);
    return false;
  }
  return true;
}

/**
 * @param {InitialState & {rootReal: string}} state
 * @param {string | undefined} resourceRoot
 * @returns {boolean}
 */
export function validateScope(state, resourceRoot) {
  state.scopeLexical = resourceRoot ? path.resolve(resourceRoot) : state.root;
  try {
    const stat = fs.statSync(state.scopeLexical);
    if (!isDirectory(stat)) throw new Error("resourceRoot is not a directory");
    state.scopeReal = fs.realpathSync(state.scopeLexical);
  } catch (error) {
    addOperational(state, "operational/resource-root", `Resource root could not be opened: ${errorMessage(error)}`, state.scopeLexical);
    return false;
  }
  if (!isWithin(state.scopeLexical, state.root) || !isWithin(state.scopeReal, state.rootReal)) {
    addOperational(state, "operational/resource-root", "resourceRoot must contain the supplied skill directory in both lexical and resolved paths.", state.scopeLexical);
    return false;
  }
  return true;
}

/**
 * @param {fs.Stats} lstat
 * @param {string} entryPath
 */
function resolveEntryStat(lstat, entryPath) {
  if (!isSymlink(lstat)) return lstat;
  try {
    return fs.statSync(entryPath);
  } catch {
    return null;
  }
}

/**
 * @param {LintState} state
 * @param {string} [directory]
 * @returns {void}
 */
export function inventory(state, directory = state.root) {
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    addOperational(state, "operational/inventory", `Could not inventory ${directory}: ${errorMessage(error)}`, directory);
    return;
  }
  entries.sort((a, b) => compareStrings(a.name, b.name));
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    let lstat;
    try {
      lstat = fs.lstatSync(entryPath);
    } catch (error) {
      addOperational(state, "operational/inventory", `Could not inspect ${entryPath}: ${errorMessage(error)}`, entryPath);
      continue;
    }
    const targetStat = resolveEntryStat(lstat, entryPath);
    if (state.entryCount >= state.limits.entries) {
      addOperational(state, "operational/entries", `Inventoried entries exceed the ${state.limits.entries}-entry limit.`, entryPath);
      return;
    }
    state.entryCount += 1;
    if (EXCLUDED_DIRECTORIES.has(entry.name) && (isDirectory(targetStat) || (isSymlink(lstat) && isDirectory(targetStat)))) continue;
    if (isDirectory(lstat)) {
      inventory(state, entryPath);
    } else if (isRegularFile(lstat) || (isSymlink(lstat) && isRegularFile(targetStat))) {
      state.inventory.set(entryPath, { path: entryPath, kind: "file", canonical: canonicalPath(state, entryPath) });
    } else if (isSymlink(lstat) && isDirectory(targetStat)) {
      state.inventory.set(entryPath, { path: entryPath, kind: "symlink-directory", canonical: canonicalPath(state, entryPath) });
      addFinding(state, {
        ruleId: "resources/symlink-directory",
        category: "authoring",
        severity: "warning",
        path: entryPath,
        message: "Symlinked directories are not recursively inventoried or expanded; link individual resources explicitly.",
      });
    } else if (!isSymlink(lstat) && targetStat && !isDirectory(targetStat) && !isRegularFile(targetStat)) {
      addOperational(state, "operational/unsupported-resource", `Unsupported special resource was found: ${entryPath}.`, entryPath);
      state.inventory.set(entryPath, { path: entryPath, kind: "special" });
    } else if (isSymlink(lstat)) {
      state.inventory.set(entryPath, { path: entryPath, kind: "symlink", canonical: canonicalPath(state, entryPath) });
    }
  }
}

/**
 * @typedef {object} LinkTarget
 * @property {string} kind
 * @property {string} status
 * @property {string} candidate
 * @property {string} [canonical]
 * @property {boolean} inScope
 * @property {boolean} [inSkill]
 * @property {boolean} [outside]
 * @property {boolean} [missing]
 * @property {boolean} [brokenSymlink]
 * @property {boolean} [inaccessible]
 * @property {boolean} [unsupported]
 * @property {boolean} [directory]
 * @property {boolean} [file]
 * @property {boolean} [otherSkill]
 * @param {LintState} state
 * @param {string} candidate
 * @returns {LinkTarget}
 */
export function classifyTarget(state, candidate) {
  const lexicalInScope = isWithin(state.scopeLexical, candidate);
  if (!lexicalInScope) {
    return { kind: "external", status: "unverified", candidate, inSkill: false, inScope: false };
  }
  let lstat;
  try {
    lstat = fs.lstatSync(candidate);
  } catch (error) {
    if (isMissing(error)) {
      return { kind: "external", status: "missing", candidate, missing: true, inSkill: isWithin(state.root, candidate), inScope: true };
    }
    addOperational(state, "operational/stat", `Could not inspect ${candidate}: ${errorMessage(error)}`, candidate);
    return { kind: "external", status: "unverified", candidate, inaccessible: true, inScope: true };
  }
  let stat = lstat;
  let canonical = candidate;
  if (isSymlink(lstat)) {
    try {
      canonical = fs.realpathSync(candidate);
      if (!isWithin(state.scopeReal, canonical)) {
        return { kind: "external", status: "unverified", candidate, canonical, inSkill: isWithin(state.root, candidate), inScope: false, outside: true };
      }
      stat = fs.statSync(candidate);
    } catch (error) {
      if (isMissing(error)) {
        return { kind: "external", status: "missing", candidate, missing: true, inSkill: isWithin(state.root, candidate), inScope: true, brokenSymlink: true };
      }
      addOperational(state, "operational/stat", `Could not inspect ${candidate}: ${errorMessage(error)}`, candidate);
      return { kind: "external", status: "unverified", candidate, inaccessible: true, inScope: true };
    }
  } else {
    try {
      canonical = fs.realpathSync(candidate);
      if (!isWithin(state.scopeReal, canonical)) {
        return { kind: "external", status: "unverified", candidate, canonical, inSkill: isWithin(state.root, candidate), inScope: false, outside: true };
      }
    } catch (error) {
      addOperational(state, "operational/stat", `Could not resolve ${candidate}: ${errorMessage(error)}`, candidate);
      return { kind: "external", status: "unverified", candidate, inaccessible: true, inScope: true };
    }
  }
  const inSkill = isWithin(state.root, candidate);
  if (isDirectory(stat)) {
    return { kind: isSymlink(lstat) ? "symlink-directory" : "directory", status: "exists", candidate, canonical, inSkill, inScope: true, directory: true };
  }
  if (isRegularFile(stat)) {
    const otherSkill = path.basename(candidate) === "SKILL.md" && (
      !isWithin(state.root, path.dirname(candidate)) ||
      (path.basename(canonical) === "SKILL.md" && !isWithin(state.rootReal, path.dirname(canonical)))
    );
    return { kind: otherSkill ? "skill" : "external", status: "exists", candidate, canonical, inSkill, inScope: true, file: true, otherSkill };
  }
  return { kind: "external", status: "unverified", candidate, canonical, inSkill, inScope: true, unsupported: true };
}
