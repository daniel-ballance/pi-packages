// @ts-check

import path from "node:path";
import { isMarkdown, parseMarkdown } from "./markdown.mjs";
import { addFinding, addOperational, compareStrings, errorMessage } from "./report.mjs";
import { classifyTarget } from "./resources.mjs";

/**
 * @typedef {import("./lint-skill.mjs").LintState} LintState
 * @param {string} rawDestination
 * @returns {{ fragmentOnly: true } | { invalidEncoding: true, error: string } |
 *   { url: true, target: string } | { local: true, absolute: boolean, path: string }}
 */
function parseDestination(rawDestination) {
  const raw = String(rawDestination);
  if (raw === "" || raw.startsWith("#")) return { fragmentOnly: true };
  if (raw.startsWith("//")) return { url: true, target: raw };
  const scheme = raw.match(/^([A-Za-z][A-Za-z0-9+.-]*):/u);
  if (scheme && scheme[1].toLowerCase() !== "file") return { url: true, target: raw };
  if (scheme && scheme[1].toLowerCase() === "file") {
    try {
      const parsed = new URL(raw);
      if (parsed.hostname && parsed.hostname !== "localhost") return { local: true, absolute: true, path: `//${parsed.hostname}${decodeURIComponent(parsed.pathname)}` };
      return { local: true, absolute: true, path: decodeURIComponent(parsed.pathname) };
    } catch (error) {
      return { invalidEncoding: true, error: errorMessage(error) };
    }
  }
  const separator = raw.search(/[?#]/u);
  const pathPart = separator < 0 ? raw : raw.slice(0, separator);
  if (pathPart === "") return { fragmentOnly: true };
  try {
    const decodedPath = decodeURIComponent(pathPart);
    return { local: true, absolute: path.isAbsolute(decodedPath), path: decodedPath };
  } catch (error) {
    return { invalidEncoding: true, error: errorMessage(error) };
  }
}

/**
 * @param {LintState} state
 * @param {string} from
 * @param {string} target
 * @param {string} kind
 * @param {string} status
 */
function addDependency(state, from, target, kind, status) {
  state.dependencies.push({ from: path.resolve(from), target, kind, status });
}

/**
 * @param {LintState} state
 * @param {string} documentPath
 * @param {import("./markdown.mjs").Position | undefined} position
 */
function linkLocation(state, documentPath, position) {
  if (!position || !Number.isInteger(position.line)) return {};
  const start = state.documentBodyStart.get(documentPath);
  if (start === undefined) return {};
  return {
    line: start + position.line - 1,
    column: position.column,
  };
}

/** @param {import("./resources.mjs").LinkTarget} info */
function routeCandidate(info) {
  return info.file && info.inScope && info.inSkill && !info.otherSkill && info.candidate;
}

/**
 * @param {LintState} state
 * @param {string} key
 * @param {string} target
 * @param {string[]} route
 * @param {string} from
 */
function recordExternalRoute(state, key, target, route, from) {
  if (!state.externalRoutes.has(key)) {
    state.externalRoutes.set(key, { target, route: [...route, target], from });
  }
}

/**
 * @param {LintState} state
 * @param {string} documentPath
 * @param {import("./resources.mjs").LinkTarget} info
 * @param {string[]} route
 * @param {boolean} allowRoutes
 */
function queueLinkedDocuments(state, documentPath, info, route, allowRoutes) {
  if (allowRoutes && routeCandidate(info)) {
    const target = info.candidate;
    if (!state.routes.has(target)) {
      const nextRoute = [...route, target];
      state.routes.set(target, nextRoute);
      if (isMarkdown(target)) state.queue.push({ path: target, route: nextRoute, root: false });
    }
  }
  if (allowRoutes && info.file && info.inScope && !info.inSkill && !info.otherSkill && isMarkdown(info.candidate)) {
    const key = info.canonical ?? info.candidate;
    if (!state.externalRoutes.has(key)) recordExternalRoute(state, key, info.candidate, route, documentPath);
    if (!state.queuedExternal.has(key)) {
      state.queuedExternal.add(key);
      const external = state.externalRoutes.get(key);
      if (external) state.queue.push({ path: info.candidate, route: external.route, root: false, external: true });
    }
  }
}

/**
 * Record external dependencies and their depth even when the scope prevents traversal.
 * @param {LintState} state
 * @param {string} documentPath
 * @param {string} candidate
 * @param {Partial<import("./markdown.mjs").Position>} location
 * @param {string[]} route
 * @param {boolean} allowRoutes
 */
function processTarget(state, documentPath, candidate, location, route, allowRoutes) {
  const info = classifyTarget(state, candidate);
  const recordsDependency = !info.inSkill || !info.inScope || info.directory || info.otherSkill;
  if (recordsDependency) {
    addDependency(state, documentPath, candidate, info.kind, info.status === "missing" ? "unverified" : info.status);
  }
  if (allowRoutes && !info.otherSkill && !info.missing && !info.unsupported && (!info.inSkill || !info.inScope || info.outside)) {
    recordExternalRoute(state, info.canonical ?? info.candidate, info.candidate, route, documentPath);
  }
  if (info.missing) {
    addFinding(state, {
      ruleId: "references/missing",
      category: "authoring",
      severity: "error",
      path: documentPath,
      message: `Referenced resource does not exist: ${candidate}.`,
      ...location,
    });
    return null;
  }
  if (info.inaccessible) return null;
  if (!info.inScope || info.outside) return null;
  if (info.unsupported) {
    addOperational(state, "operational/unsupported-resource", `Referenced resource is not a regular file or directory: ${candidate}.`, candidate);
    return null;
  }
  if (info.directory) {
    addFinding(state, {
      ruleId: info.kind === "symlink-directory" ? "references/symlink-directory" : "references/directory",
      category: "authoring",
      severity: "warning",
      path: documentPath,
      message: "Directory links do not make directory contents reachable; link each resource explicitly.",
      ...location,
    });
    return null;
  }
  queueLinkedDocuments(state, documentPath, info, route, allowRoutes);
  return info;
}

/**
 * @param {LintState} state
 * @param {string} documentPath
 * @param {import("./markdown.mjs").Link} link
 * @param {string[]} route
 * @param {boolean} allowRoutes
 */
function processLink(state, documentPath, link, route, allowRoutes) {
  if (state.edgeCount >= state.limits.edges) {
    addOperational(state, "operational/edges", `Extracted links exceed the ${state.limits.edges}-edge limit.`, documentPath);
    return null;
  }
  state.edgeCount += 1;
  const destination = parseDestination(link.url);
  const location = linkLocation(state, documentPath, link.position);
  if ("fragmentOnly" in destination) return null;
  if ("invalidEncoding" in destination) {
    addFinding(state, {
      ruleId: "references/invalid-encoding",
      category: "authoring",
      severity: "error",
      path: documentPath,
      message: `Link destination is not valid percent-encoding: ${destination.error}`,
      ...location,
    });
    return null;
  }
  if ("url" in destination) {
    addDependency(state, documentPath, destination.target, "url", "unverified");
    if (allowRoutes) recordExternalRoute(state, `url:${destination.target}`, destination.target, route, documentPath);
    return null;
  }
  const candidate = destination.absolute ? path.resolve(destination.path) : path.resolve(state.root, destination.path);
  if (destination.absolute || /^file:/iu.test(link.url)) {
    addFinding(state, {
      ruleId: "references/nonportable",
      category: "authoring",
      severity: "warning",
      path: documentPath,
      message: "Absolute and file-URI references are not portable between skill installations.",
      ...location,
    });
  }
  return processTarget(state, documentPath, candidate, location, route, allowRoutes);
}

/**
 * @param {LintState} state
 * @param {string} documentPath
 * @param {string[]} route
 * @param {boolean} allowRoutes
 * @param {boolean} [isRoot]
 */
function processDocument(state, documentPath, route, allowRoutes, isRoot = false) {
  const parsed = parseMarkdown(state, documentPath, undefined, isRoot);
  if (!parsed || !parsed.markdownOk) return false;
  if (isRoot && !parsed.frontmatterOk) return false;
  state.documentBodyStart.set(documentPath, isRoot ? state.bodyStartLine : 1);
  if (state.processedDocuments.has(documentPath)) return true;
  state.processedDocuments.add(documentPath);
  for (const link of parsed.links) processLink(state, documentPath, link, route, allowRoutes);
  return true;
}

/** @param {LintState} state */
function parseMarkdownInventory(state) {
  const resources = [...state.inventory.values()].sort((a, b) => compareStrings(a.path, b.path));
  for (const resource of resources) {
    if (!isMarkdown(resource.path) || resource.path === state.skillFile || state.processedDocuments.has(resource.path)) continue;
    processDocument(state, resource.path, [], false, false);
  }
}

/**
 * @param {LintState} state
 * @param {boolean} rootParsed
 * @returns {void}
 */
export function analyzeGraph(state, rootParsed) {
  state.routes.set(state.skillFile, [state.skillFile]);
  state.documentBodyStart.set(state.skillFile, state.bodyStartLine);
  if (rootParsed) {
    state.queue.push({ path: state.skillFile, route: [state.skillFile], root: true });
    while (state.queue.length) {
      const current = state.queue.shift();
      if (!current) break;
      processDocument(state, current.path, current.route, true, current.root);
    }
  }
  parseMarkdownInventory(state);
}
