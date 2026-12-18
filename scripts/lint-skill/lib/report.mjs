// @ts-check

import path from "node:path";

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareStrings(a, b) {
  return a === b ? 0 : a < b ? -1 : 1;
}

/**
 * @param {number} a
 * @param {number} b
 */
function compareNumbers(a, b) {
  return a === b ? 0 : a < b ? -1 : 1;
}

/**
 * @typedef {{ ruleId: string, category: string, severity: string, path: string, message: string,
 *   line?: number, column?: number, route?: string[], depth?: number, allowedDepth?: number }} Finding
 * @param {Finding} a
 * @param {Finding} b
 */
function sortByPathThenLocation(a, b) {
  let result = compareStrings(a.path ?? "", b.path ?? "");
  if (result) return result;
  result = compareNumbers(a.line ?? 0, b.line ?? 0);
  if (result) return result;
  result = compareNumbers(a.column ?? 0, b.column ?? 0);
  if (result) return result;
  result = compareStrings(a.ruleId ?? "", b.ruleId ?? "");
  if (result) return result;
  return compareStrings(a.message ?? "", b.message ?? "");
}

/**
 * @typedef {{ from: string, target: string, kind: string, status: string }} Dependency
 * @param {Dependency} a
 * @param {Dependency} b
 */
function sortDependency(a, b) {
  let result = compareStrings(a.from, b.from);
  if (result) return result;
  result = compareStrings(a.target, b.target);
  if (result) return result;
  result = compareStrings(a.kind, b.kind);
  if (result) return result;
  return compareStrings(a.status, b.status);
}

/**
 * @typedef {{ rule: string, path: string, reason: string, maxDepth?: number }} AppliedException
 * @param {AppliedException} a
 * @param {AppliedException} b
 */
function sortException(a, b) {
  let result = compareStrings(a.rule, b.rule);
  if (result) return result;
  return compareStrings(a.path, b.path);
}

/**
 * @param {unknown} error
 * @returns {string}
 */
export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @param {Finding} finding
 * @param {number | undefined} line
 * @param {number | undefined} column
 */
function addOptionalLocation(finding, line, column) {
  if (Number.isInteger(line)) finding.line = line;
  if (Number.isInteger(column)) finding.column = column;
  return finding;
}

/**
 * @typedef {{ skill: string, name: string | null, complete: boolean, findings: Finding[],
 *   dependencies: Dependency[], appliedExceptions: AppliedException[] }} Report
 * @param {Report} state
 * @param {Finding} finding
 * @returns {void}
 */
export function addFinding(state, finding) {
  const result = addOptionalLocation({
    ruleId: finding.ruleId,
    category: finding.category,
    severity: finding.severity,
    path: path.resolve(finding.path),
    message: finding.message,
  }, finding.line, finding.column);
  if (finding.route) {
    result.route = finding.route.map((item) =>
      typeof item === "string" && (/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(item) || item.startsWith("//")) ? item : path.resolve(item));
  }
  if (Number.isInteger(finding.depth)) result.depth = finding.depth;
  if (Number.isInteger(finding.allowedDepth)) result.allowedDepth = finding.allowedDepth;
  state.findings.push(result);
}

/**
 * @param {Report} state
 * @param {string} ruleId
 * @param {string} message
 * @param {string} [target]
 * @returns {void}
 */
export function addOperational(state, ruleId, message, target = state.skill) {
  state.complete = false;
  addFinding(state, {
    ruleId,
    category: "operational",
    severity: "error",
    path: target,
    message,
  });
}

/**
 * @param {Report} state
 * @returns {Report & { schemaVersion: 1 }}
 */
export function finalize(state) {
  state.findings.sort(sortByPathThenLocation);
  state.dependencies.sort(sortDependency);
  state.appliedExceptions.sort(sortException);
  return {
    schemaVersion: 1,
    skill: state.skill,
    name: state.name,
    complete: state.complete,
    findings: state.findings,
    dependencies: state.dependencies,
    appliedExceptions: state.appliedExceptions,
  };
}
