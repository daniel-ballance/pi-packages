// @ts-check

import path from "node:path";
import { parseMarkdown } from "./markdown.mjs";
import { addFinding, addOperational, finalize } from "./report.mjs";
import { fileStat, inventory, isRegularFile, validateRoot, validateScope } from "./resources.mjs";
import { analyzeGraph } from "./references.mjs";
import { checkReachability } from "./reachability.mjs";

/**
 * @typedef {{ fileBytes: number, totalBytes: number, entries: number, documents: number, edges: number }} Limits
 * @typedef {{ limits?: Record<string, number>, resourceRoot?: string, exceptions?: unknown }} LintOptions
 * @type {Readonly<Limits>}
 */
const DEFAULT_LIMITS = Object.freeze({
  fileBytes: 1024 * 1024,
  totalBytes: 32 * 1024 * 1024,
  entries: 10_000,
  documents: 2_000,
  edges: 50_000,
});

const LIMIT_KEYS = new Set(Object.keys(DEFAULT_LIMITS));

/** @param {string} value */
function hasParentTraversal(value) {
  return value.split(/[\\/]+/u).some((part) => part === "..");
}

/**
 * @param {string} key
 * @returns {key is keyof Limits}
 */
function isLimitKey(key) {
  return LIMIT_KEYS.has(key);
}

/**
 * @param {InitialState} state
 * @param {LintOptions["limits"]} supplied
 */
function parseLimits(state, supplied) {
  const limits = { ...DEFAULT_LIMITS };
  if (supplied === undefined) return limits;
  if (!supplied || typeof supplied !== "object" || Array.isArray(supplied)) {
    addOperational(state, "operational/limits", "options.limits must be an object.");
    return limits;
  }
  for (const key of Object.keys(supplied)) {
    if (!isLimitKey(key)) {
      addOperational(state, "operational/limits", `Unknown limit key: ${key}.`);
      continue;
    }
    const value = supplied[key];
    if (!Number.isSafeInteger(value) || value <= 0) {
      addOperational(state, "operational/limits", `Limit ${key} must be a positive safe integer.`);
      continue;
    }
    limits[key] = value;
  }
  return limits;
}

/**
 * @param {InitialState} state
 * @param {unknown} supplied
 * @returns {Exception[]}
 */
function parseExceptions(state, supplied) {
  if (supplied === undefined) return [];
  if (!Array.isArray(supplied)) {
    addOperational(state, "config/invalid-exception", "options.exceptions must be an array.");
    return [];
  }
  const result = [];
  const seen = new Set();
  for (const exception of supplied) {
    const validObject = exception && typeof exception === "object" && !Array.isArray(exception);
    if (!validObject) {
      addOperational(state, "config/invalid-exception", "Each exception must be an object.");
      continue;
    }
    const allowedKeys = exception.rule === "depth"
      ? new Set(["rule", "path", "maxDepth", "reason"])
      : new Set(["rule", "path", "reason"]);
    const unknown = Object.keys(exception).find((key) => !allowedKeys.has(key));
    const exceptionPath = exception.path;
    const reason = exception.reason;
    const rule = exception.rule;
    const pathValid = typeof exceptionPath === "string" && exceptionPath.length > 0 &&
      !path.isAbsolute(exceptionPath) && !hasParentTraversal(exceptionPath);
    const ruleValid = rule === "orphan" || rule === "depth";
    const reasonValid = typeof reason === "string" && reason.trim().length > 0;
    const depthValid = rule !== "depth" || (Number.isInteger(exception.maxDepth) && exception.maxDepth >= 3 && exception.maxDepth <= 100);
    if (unknown || !ruleValid || !pathValid || !reasonValid || !depthValid) {
      addOperational(state, "config/invalid-exception", "Exception must name a local orphan or depth rule, include a non-empty reason, and use a safe relative path.");
      continue;
    }
    const key = `${rule}\0${exceptionPath}`;
    if (seen.has(key)) {
      addOperational(state, "config/invalid-exception", `Duplicate exception for ${rule} ${exceptionPath}.`);
      continue;
    }
    seen.add(key);
    result.push({
      rule,
      path: exceptionPath,
      absolutePath: path.resolve(state.root, exceptionPath),
      reason,
      ...(rule === "depth" ? { maxDepth: exception.maxDepth } : {}),
      used: false,
    });
  }
  return result;
}

/**
 * @typedef {import("./report.mjs").AppliedException & { absolutePath: string, used: boolean }} Exception
 * @typedef {object} ResourceState
 * @property {string} root
 * @property {string} skillFile
 * @property {string | null} rootReal
 * @property {string} scopeLexical
 * @property {string | null} scopeReal
 * @property {Limits | null} limits
 * @property {Exception[]} [exceptions]
 * @property {Map<string, { path: string, kind: string, canonical?: string | null }>} inventory
 * @property {Map<string, string[]>} routes
 * @property {Map<string, { target: string, route: string[], from: string }>} externalRoutes
 * @property {Set<string>} queuedExternal
 * @property {Set<string>} processedDocuments
 * @property {Map<string, number>} documentBodyStart
 * @property {{ path: string, route: string[], root: boolean, external?: boolean }[]} queue
 * @property {Map<string, import("./markdown.mjs").ParsedDocument>} parsedCache
 * @property {Set<string>} blockedFiles
 * @property {number} entryCount
 * @property {number} parsedDocuments
 * @property {number} totalBytes
 * @property {number} edgeCount
 * @property {string} source
 * @property {string} body
 * @property {number} frontmatterStart
 * @property {number} bodyStartLine
 * @typedef {import("./report.mjs").Report & ResourceState} InitialState
 * @typedef {InitialState & { rootReal: string, scopeReal: string, limits: Limits, exceptions: Exception[] }} LintState
 * @param {string} skill
 * @returns {InitialState}
 */
function createState(skill) {
  return {
    skill,
    root: skill,
    skillFile: path.join(skill, "SKILL.md"),
    name: null,
    complete: true,
    findings: [],
    dependencies: [],
    appliedExceptions: [],
    parsedCache: new Map(),
    blockedFiles: new Set(),
    inventory: new Map(),
    routes: new Map(),
    externalRoutes: new Map(),
    queuedExternal: new Set(),
    processedDocuments: new Set(),
    documentBodyStart: new Map(),
    queue: [],
    limits: null,
    entryCount: 0,
    parsedDocuments: 0,
    totalBytes: 0,
    edgeCount: 0,
    source: "",
    body: "",
    frontmatterStart: 0,
    bodyStartLine: 1,
    rootReal: null,
    scopeLexical: skill,
    scopeReal: null,
  };
}

/** @param {LintState} state */
function parseSkillFile(state) {
  const rootStat = fileStat(state, state.skillFile, true);
  let rootParsed = false;
  if (!rootStat) {
    addFinding(state, {
      ruleId: "resources/missing-skill",
      category: "specification",
      severity: "error",
      path: state.skillFile,
      line: 1,
      column: 1,
      message: "Skill directory must contain an exact-name SKILL.md file.",
    });
  } else if (!isRegularFile(rootStat)) {
    addOperational(state, "operational/unsupported-resource", "SKILL.md must be a regular file.", state.skillFile);
  } else {
    const parsed = parseMarkdown(state, state.skillFile, rootStat.size, true);
    rootParsed = Boolean(parsed?.markdownOk && parsed.frontmatterOk);
  }
  return rootParsed;
}

/**
 * @param {InitialState} state
 * @param {LintOptions} options
 * @returns {state is LintState}
 */
function configureState(state, options) {
  state.limits = parseLimits(state, options.limits);
  if (options.resourceRoot !== undefined && (typeof options.resourceRoot !== "string" || options.resourceRoot.length === 0)) {
    addOperational(state, "operational/arguments", "options.resourceRoot must be a non-empty directory string.");
    return false;
  }
  const rootValid = validateRoot(state);
  if (!rootValid) return false;
  const scopeValid = validateScope(state, options.resourceRoot);
  if (!scopeValid) return false;
  state.exceptions = parseExceptions(state, options.exceptions);
  return true;
}

/**
 * @param {string} directory
 * @param {LintOptions} [options]
 * @returns {ReturnType<typeof finalize>}
 */
export function lintSkill(directory, options = {}) {
  const validDirectory = typeof directory === "string" && directory.length > 0;
  const validOptions = options !== null && typeof options === "object" && !Array.isArray(options);
  const skill = validDirectory ? path.resolve(directory) : path.resolve(path.sep, "lint-skill-invalid-input");
  const state = createState(skill);

  if (!validDirectory || !validOptions) {
    addOperational(state, "operational/arguments", "lintSkill requires a non-empty directory string and an options object.");
    return finalize(state);
  }
  if (!configureState(state, options)) return finalize(state);

  inventory(state);
  const rootParsed = parseSkillFile(state);
  analyzeGraph(state, rootParsed);
  if (rootParsed) checkReachability(state);
  return finalize(state);
}
