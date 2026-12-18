// @ts-check

import fs from "node:fs";
import path from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import { parseFrontmatter, validateFrontmatter } from "./frontmatter.mjs";
import { addFinding, addOperational, errorMessage } from "./report.mjs";
import { canonicalPath, fileStat, isRegularFile } from "./resources.mjs";

/**
 * @typedef {import("./lint-skill.mjs").LintState} LintState
 * @typedef {{line: number, column: number}} Position
 * @typedef {{ url: string, position?: Position }} Link
 * @typedef {{ type: string, identifier?: string, url?: string, position?: {start: Position}, children?: MarkdownNode[] }} MarkdownNode
 * @typedef {{ markdownOk: boolean, frontmatterOk: boolean, links: Link[], body: string }} ParsedDocument
 * @param {string} filePath
 * @returns {boolean}
 */
export function isMarkdown(filePath) {
  const name = path.basename(filePath).toLowerCase();
  return name.endsWith(".md") || name.endsWith(".markdown");
}

/** @param {Buffer} value */
function normalizeSource(value) {
  let source = value.toString("utf8");
  if (source.startsWith("\ufeff")) source = source.slice(1);
  return source.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

/** @param {string} source */
function lineCountWithoutTerminalNewline(source) {
  if (source.length === 0) return 0;
  const lines = source.split("\n");
  return source.endsWith("\n") ? lines.length - 1 : lines.length;
}

/**
 * @param {LintState} state
 * @param {string} source
 */
function splitFrontmatter(state, source) {
  const lines = source.split("\n");
  if (lines[0] !== "---") {
    addFinding(state, {
      ruleId: "frontmatter/opening",
      category: "specification",
      severity: "error",
      path: state.skillFile,
      line: 1,
      column: 1,
      message: "SKILL.md must begin with a standalone --- frontmatter delimiter.",
    });
    return null;
  }
  let closing = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === "---") {
      closing = index;
      break;
    }
  }
  if (closing < 0) {
    addFinding(state, {
      ruleId: "frontmatter/closing",
      category: "specification",
      severity: "error",
      path: state.skillFile,
      line: 1,
      column: 1,
      message: "SKILL.md frontmatter must have a standalone closing --- delimiter.",
    });
    return null;
  }
  const lineOffsets = [];
  let offset = 0;
  for (const line of lines) {
    lineOffsets.push(offset);
    offset += line.length + 1;
  }
  const frontmatterStart = lineOffsets[1] ?? source.length;
  const bodyStart = lineOffsets[closing + 1] ?? source.length;
  state.frontmatterStart = frontmatterStart;
  state.bodyStartLine = closing + 2;
  return {
    frontmatter: lines.slice(1, closing).join("\n"),
    body: source.slice(bodyStart),
    bodyStart,
  };
}

/**
 * @param {MarkdownNode} node
 * @param {Map<string, string | undefined>} definitions
 */
function collectDefinitions(node, definitions) {
  if (!node || node.type === "code" || node.type === "inlineCode" || node.type === "html") return;
  if (node.type === "definition" && typeof node.identifier === "string" && !definitions.has(node.identifier)) {
    definitions.set(node.identifier, node.url);
  }
  for (const child of node.children ?? []) collectDefinitions(child, definitions);
}

/**
 * @param {MarkdownNode} node
 * @param {Map<string, string | undefined>} definitions
 * @param {Link[]} links
 */
function collectLinks(node, definitions, links) {
  if (!node || node.type === "code" || node.type === "inlineCode" || node.type === "html" || node.type === "definition") return links;
  if (["link", "image"].includes(node.type) && typeof node.url === "string") {
    links.push({ url: node.url, position: node.position?.start });
  } else if (["linkReference", "imageReference"].includes(node.type) && typeof node.identifier === "string") {
    const url = definitions.get(node.identifier);
    if (typeof url === "string") links.push({ url, position: node.position?.start });
  }
  for (const child of node.children ?? []) collectLinks(child, definitions, links);
  return links;
}

/**
 * @param {string} body
 * @returns {Link[]}
 */
function extractLinks(body) {
  const tree = fromMarkdown(body);
  const definitions = new Map();
  collectDefinitions(tree, definitions);
  return collectLinks(tree, definitions, []);
}

/**
 * @param {LintState} state
 * @param {string} filePath
 * @param {string} canonical
 */
function readMarkdown(state, filePath, canonical) {
  const stat = fileStat(state, filePath, true);
  if (!stat) return null;
  if (!isRegularFile(stat)) {
    addOperational(state, "operational/unsupported-resource", "Only regular files may be parsed; this resource has an unsupported type.", filePath);
    state.blockedFiles.add(canonical);
    return null;
  }
  const size = stat.size;
  if (size > state.limits.fileBytes) {
    addOperational(state, "operational/file-bytes", `Parsed file exceeds the ${state.limits.fileBytes}-byte limit.`, filePath);
    state.blockedFiles.add(canonical);
    return null;
  }
  if (state.totalBytes + size > state.limits.totalBytes) {
    addOperational(state, "operational/total-bytes", `Parsed resources exceed the ${state.limits.totalBytes}-byte total limit.`, filePath);
    state.blockedFiles.add(canonical);
    return null;
  }
  if (state.parsedDocuments >= state.limits.documents) {
    addOperational(state, "operational/documents", `Parsed documents exceed the ${state.limits.documents}-document limit.`, filePath);
    state.blockedFiles.add(canonical);
    return null;
  }
  let source;
  try {
    source = normalizeSource(fs.readFileSync(filePath));
  } catch (error) {
    addOperational(state, "operational/read", `Could not read ${filePath}: ${errorMessage(error)}`, filePath);
    state.blockedFiles.add(canonical);
    return null;
  }
  state.totalBytes += size;
  state.parsedDocuments += 1;
  return source;
}

/**
 * @param {LintState} state
 * @param {string} source
 * @param {ParsedDocument} result
 */
function parseSkillSource(state, source, result) {
  state.source = source;
  const split = splitFrontmatter(state, source);
  if (!split) {
    result.frontmatterOk = false;
    result.markdownOk = false;
  } else {
    const parsed = parseFrontmatter(state, split.frontmatter);
    result.frontmatterOk = parsed.valid;
    if (parsed.valid) validateFrontmatter(state, parsed);
    result.body = split.body;
    state.body = split.body;
    const count = lineCountWithoutTerminalNewline(source);
    if (split.body.trim().length === 0) {
      addFinding(state, {
        ruleId: "authoring/empty-body",
        category: "authoring",
        severity: "warning",
        path: state.skillFile,
        line: state.bodyStartLine,
        column: 1,
        message: "SKILL.md has an empty instruction body.",
      });
    }
    if (count >= 500) {
      addFinding(state, {
        ruleId: "authoring/line-count",
        category: "authoring",
        severity: "warning",
        path: state.skillFile,
        line: 1,
        column: 1,
        message: "SKILL.md contains 500 or more lines.",
      });
    }
  }
}

/** @returns {ParsedDocument} */
function emptyDocument() {
  return {
    markdownOk: true,
    frontmatterOk: true,
    links: [],
    body: "",
  };
}

/**
 * @param {LintState} state
 * @param {string} filePath
 * @param {string} source
 * @param {boolean} isRoot
 * @returns {ParsedDocument}
 */
function parseDocument(state, filePath, source, isRoot) {
  const result = emptyDocument();
  if (isRoot) {
    parseSkillSource(state, source, result);
  } else {
    result.body = source;
  }
  try {
    result.links = extractLinks(result.body);
  } catch (error) {
    result.markdownOk = false;
    result.links = [];
    addFinding(state, {
      ruleId: "markdown/parse",
      category: "specification",
      severity: "error",
      path: filePath,
      message: `Markdown could not be parsed: ${errorMessage(error)}`,
    });
  }
  return result;
}

/**
 * @param {LintState} state
 * @param {string} filePath
 * @param {number | undefined} bytes
 * @param {boolean} isRoot
 * @returns {ParsedDocument | null | undefined}
 */
export function parseMarkdown(state, filePath, bytes, isRoot) {
  const canonical = canonicalPath(state, filePath);
  if (!canonical) {
    if (!isRoot) return null;
    let resolved;
    try {
      resolved = fs.realpathSync(filePath);
    } catch (error) {
      addOperational(state, "operational/read", `Could not resolve ${filePath}: ${errorMessage(error)}`, filePath);
      return null;
    }
    addOperational(state, "operational/scope", `Resource resolves outside the configured resource root: ${resolved}.`, filePath);
    return null;
  }
  if (state.parsedCache.has(canonical)) return state.parsedCache.get(canonical);
  if (state.blockedFiles.has(canonical)) return null;
  const source = readMarkdown(state, filePath, canonical);
  if (source === null) return null;
  const result = parseDocument(state, filePath, source, isRoot);
  state.parsedCache.set(canonical, result);
  return result;
}
