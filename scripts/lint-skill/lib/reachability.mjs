// @ts-check

import { addFinding, compareStrings } from "./report.mjs";

/**
 * @typedef {import("./lint-skill.mjs").LintState} LintState
 * @param {LintState} state
 */
function analyzeExternalDepths(state) {
  const routes = [...state.externalRoutes.values()].sort((a, b) => compareStrings(a.target, b.target));
  for (const external of routes) {
    const depth = external.route.length - 1;
    if (depth < 3) continue;
    const targetIsUrl = /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(external.target) || external.target.startsWith("//");
    addFinding(state, {
      ruleId: "resources/depth",
      category: "authoring",
      severity: "warning",
      path: targetIsUrl ? external.from : external.target,
      message: `External resource is ${depth} links from SKILL.md; the allowed depth is 2.`,
      route: external.route,
      depth,
      allowedDepth: 2,
    });
  }
}

/** @param {LintState} state */
function analyzeLocalResources(state) {
  const resources = [...state.inventory.values()].sort((a, b) => compareStrings(a.path, b.path));
  for (const resource of resources) {
    if (resource.path === state.skillFile) continue;
    const route = state.routes.get(resource.path);
    const exception = state.exceptions.find((item) => item.absolutePath === resource.path && item.rule === "orphan");
    if (!route) {
      if (exception) {
        exception.used = true;
        state.appliedExceptions.push({ rule: exception.rule, path: exception.path, reason: exception.reason });
      } else {
        addFinding(state, {
          ruleId: "resources/orphan",
          category: "authoring",
          severity: "warning",
          path: resource.path,
          message: `Resource is not reachable from SKILL.md by an explicit Markdown link: ${resource.path}.`,
        });
      }
      continue;
    }
    const depth = route.length - 1;
    if (depth < 3) continue;
    const depthException = state.exceptions.find((item) => item.absolutePath === resource.path && item.rule === "depth");
    const allowedDepth = depthException?.maxDepth ?? 2;
    if (depthException) {
      depthException.used = true;
      state.appliedExceptions.push({ rule: depthException.rule, path: depthException.path, maxDepth: depthException.maxDepth, reason: depthException.reason });
    }
    if (depth > allowedDepth) {
      addFinding(state, {
        ruleId: "resources/depth",
        category: "authoring",
        severity: "warning",
        path: resource.path,
        message: `Resource is ${depth} links from SKILL.md; the allowed depth is ${allowedDepth}.`,
        route,
        depth,
        allowedDepth,
      });
    }
  }
}

/**
 * @param {LintState} state
 * @returns {void}
 */
export function checkReachability(state) {
  analyzeExternalDepths(state);
  analyzeLocalResources(state);
  for (const exception of state.exceptions) {
    if (!exception.used) {
      addFinding(state, {
        ruleId: "config/stale",
        category: "authoring",
        severity: "warning",
        path: exception.absolutePath,
        message: `Exception ${exception.rule} ${exception.path} is stale: it does not suppress a current finding.`,
      });
    }
  }
}
