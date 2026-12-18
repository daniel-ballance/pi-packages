// @ts-check

import path from "node:path";
import { isAlias, isMap, isScalar, isSeq, parseDocument } from "yaml";
import { addFinding, errorMessage } from "./report.mjs";

/**
 * @typedef {import("./lint-skill.mjs").LintState} LintState
 * @typedef {import("yaml").YAMLMap.Parsed} Mapping
 * @typedef {{range?: number[] | null, key?: import("yaml").ParsedNode}} LocatedNode
 * @typedef {{valid: false, value: null} | {valid: true, value: Record<string, unknown>, node: Mapping}} Frontmatter
 */
const KNOWN_FIELDS = new Set([
  "name",
  "description",
  "compatibility",
  "metadata",
  "license",
  "allowed-tools",
  "disable-model-invocation",
]);

/**
 * @param {string} source
 * @param {number} offset
 */
function sourceLineColumn(source, offset) {
  const bounded = Math.max(0, Math.min(offset ?? 0, source.length));
  const before = source.slice(0, bounded);
  const lastNewline = before.lastIndexOf("\n");
  return {
    line: 1 + (before.match(/\n/g)?.length ?? 0),
    column: bounded - lastNewline,
  };
}

/** @param {string} value */
function scalarLength(value) {
  return [...value].length;
}

/**
 * @param {number | undefined} offset
 * @returns {offset is number}
 */
function isSourceOffset(offset) {
  return Number.isInteger(offset);
}

/**
 * @param {LintState} state
 * @param {number} frontmatterStart
 * @param {LocatedNode | undefined} node
 */
function yamlNodePosition(state, frontmatterStart, node) {
  const offset = node?.range?.[0];
  if (!isSourceOffset(offset)) return {};
  return sourceLineColumn(state.source, frontmatterStart + offset);
}

/**
 * @param {LintState} state
 * @param {number} frontmatterStart
 * @param {import("yaml").YAMLError} error
 */
function yamlErrorPosition(state, frontmatterStart, error) {
  const offset = Array.isArray(error?.pos) ? error.pos[0] : undefined;
  return sourceLineColumn(state.source, frontmatterStart + (isSourceOffset(offset) ? offset : 0));
}

/**
 * @param {unknown} node
 * @param {(node: unknown) => void} callback
 */
function walkYamlNode(node, callback) {
  if (!node) return;
  callback(node);
  if (isMap(node)) {
    for (const pair of node.items ?? []) {
      walkYamlNode(pair.key, callback);
      walkYamlNode(pair.value, callback);
    }
  } else if (isSeq(node)) {
    for (const item of node.items ?? []) walkYamlNode(item, callback);
  }
}

/** @param {import("yaml").ParsedNode | null} node */
function mappingPairs(node) {
  return isMap(node) ? node.items ?? [] : [];
}

/**
 * @param {Mapping} rootNode
 * @param {string} key
 */
function fieldNode(rootNode, key) {
  return mappingPairs(rootNode).find((pair) => isScalar(pair.key) && pair.key.value === key);
}

/**
 * @param {LintState} state
 * @param {string} ruleId
 * @param {string} message
 * @param {LocatedNode} [node]
 * @param {string} [severity]
 * @param {string} [category]
 */
function addSchemaFinding(state, ruleId, message, node, severity = "error", category = "specification") {
  const location = yamlNodePosition(state, state.frontmatterStart, node?.key ?? node);
  addFinding(state, {
    ruleId,
    category,
    severity,
    path: state.skillFile,
    message,
    ...location,
  });
}

/**
 * The YAML parser warns about unresolved tags, including those with the standard !! prefix.
 * @param {LintState} state
 * @param {import("yaml").Document.Parsed} document
 */
function hasPolicyErrors(state, document) {
  let policyError = false;
  for (const warning of document.warnings ?? []) {
    if (warning.code !== "TAG_RESOLVE_FAILED") continue;
    policyError = true;
    addFinding(state, {
      ruleId: "frontmatter/tag",
      category: "authoring",
      severity: "error",
      path: state.skillFile,
      message: "Custom or unresolved YAML tags are not allowed in skill frontmatter.",
      ...yamlErrorPosition(state, state.frontmatterStart, warning),
    });
  }
  walkYamlNode(document.contents, (node) => {
    if (isAlias(node)) {
      policyError = true;
      addSchemaFinding(state, "frontmatter/alias", "YAML aliases are not allowed in skill frontmatter.", node, "error", "authoring");
    }
  });
  for (const pair of mappingPairs(document.contents)) {
    if (isScalar(pair.key) && pair.key.value === "<<") {
      policyError = true;
      addSchemaFinding(state, "frontmatter/merge-key", "YAML merge keys are not allowed in skill frontmatter.", pair.key, "error", "authoring");
    }
    if (!isScalar(pair.key) || typeof pair.key.value !== "string") {
      addSchemaFinding(state, "frontmatter/key-type", "Frontmatter keys must be strings.", pair.key);
    }
  }
  return policyError;
}

/**
 * @param {LintState} state
 * @param {string} frontmatter
 * @returns {Frontmatter}
 */
export function parseFrontmatter(state, frontmatter) {
  let document;
  try {
    document = parseDocument(frontmatter, { uniqueKeys: true, version: "1.2" });
  } catch (error) {
    addSchemaFinding(state, "frontmatter/parse", `Frontmatter could not be parsed: ${errorMessage(error)}`);
    return { value: null, valid: false };
  }
  for (const error of document.errors ?? []) {
    const location = yamlErrorPosition(state, state.frontmatterStart, error);
    addFinding(state, {
      ruleId: "frontmatter/parse",
      category: "specification",
      severity: "error",
      path: state.skillFile,
      message: `Frontmatter could not be parsed: ${errorMessage(error)}`,
      ...location,
    });
  }
  if (document.errors?.length) return { value: null, valid: false };
  if (!isMap(document.contents)) {
    addSchemaFinding(state, "frontmatter/mapping", "Frontmatter must contain one YAML mapping.");
    return { value: null, valid: false };
  }

  if (hasPolicyErrors(state, document)) return { value: null, valid: false };

  let value;
  try {
    value = document.toJS({ mapAsMap: false });
  } catch (error) {
    addSchemaFinding(state, "frontmatter/parse", `Frontmatter could not be converted: ${errorMessage(error)}`);
    return { value: null, valid: false };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    addSchemaFinding(state, "frontmatter/mapping", "Frontmatter must contain one YAML mapping.");
    return { value: null, valid: false };
  }
  return { value, valid: true, node: document.contents };
}

/**
 * @param {LintState} state
 * @param {Mapping} rootNode
 * @param {unknown} value
 * @param {string} key
 * @param {string} label
 * @param {number} maximum
 * @param {boolean} [required]
 * @returns {value is string}
 */
function checkStringField(state, rootNode, value, key, label, maximum, required = false) {
  const pair = fieldNode(rootNode, key);
  if (value === undefined) {
    if (required) addSchemaFinding(state, `frontmatter/${key}-required`, `${label} is required.`, rootNode);
    return false;
  }
  if (typeof value !== "string") {
    addSchemaFinding(state, `frontmatter/${key}-type`, `${label} must be a string.`, pair);
    return false;
  }
  if (required && value.trim().length === 0) {
    addSchemaFinding(state, `frontmatter/${key}-empty`, `${label} must not be empty or whitespace-only.`, pair);
  }
  const length = scalarLength(value);
  if (length > maximum) {
    addSchemaFinding(state, `frontmatter/${key}-length`, `${label} must be at most ${maximum} Unicode code points.`, pair);
  }
  if ((key === "name" || key === "description") && value.length > maximum && length <= maximum) {
    addSchemaFinding(state, "pi/utf16-length", `Pi counts ${label} using UTF-16 code units; its length limit would differ.`, pair, "warning", "pi");
  }
  return true;
}

/**
 * @param {LintState} state
 * @param {Mapping} rootNode
 * @param {Record<string, unknown>} value
 */
function validateName(state, rootNode, value) {
  if (checkStringField(state, rootNode, value.name, "name", "name", 64, true)) {
    const nameNode = fieldNode(rootNode, "name");
    const name = value.name;
    if (!/^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u.test(name) || name !== name.toLowerCase()) {
      addSchemaFinding(state, "frontmatter/name-shape", "name must use lowercase Unicode letters or numbers separated by single hyphens.", nameNode);
    }
    if (name !== path.basename(state.root)) {
      addSchemaFinding(state, "frontmatter/name-directory", `name must exactly match the skill directory name ${path.basename(state.root)}.`, nameNode);
    }
    if (/[^\x00-\x7F]/u.test(name)) {
      addSchemaFinding(state, "pi/name-ascii", "Pi's portable skill-name convention is ASCII-only; this Unicode name is valid under the Unicode policy but may not be portable.", nameNode, "warning", "pi");
    }
    state.name = name;
  }
}

/**
 * @param {LintState} state
 * @param {Mapping} rootNode
 * @param {Record<string, unknown>} value
 */
function validateMetadata(state, rootNode, value) {
  if (value.metadata !== undefined) {
    const node = fieldNode(rootNode, "metadata");
    if (!value.metadata || typeof value.metadata !== "object" || Array.isArray(value.metadata) || !isMap(node?.value)) {
      addSchemaFinding(state, "frontmatter/metadata-type", "metadata must be a mapping with string keys and string values.", node);
    } else {
      const invalidMetadata = (node.value.items ?? []).some((pair) =>
        !isScalar(pair.key) || typeof pair.key.value !== "string" ||
        !isScalar(pair.value) || typeof pair.value.value !== "string");
      if (invalidMetadata) {
        addSchemaFinding(state, "frontmatter/metadata-type", "metadata must be a mapping with string keys and string values.", node);
      }
    }
  }
}

/**
 * @param {LintState} state
 * @param {Frontmatter} parsed
 * @returns {boolean}
 */
export function validateFrontmatter(state, parsed) {
  if (!parsed.valid) return false;
  const value = parsed.value;
  const rootNode = parsed.node;
  for (const key of Object.keys(value)) {
    if (!KNOWN_FIELDS.has(key)) {
      addSchemaFinding(state, "frontmatter/unknown-field", `Unknown frontmatter field ${key}; put custom information under metadata.`, fieldNode(rootNode, key), "warning", "authoring");
    }
  }

  validateName(state, rootNode, value);
  checkStringField(state, rootNode, value.description, "description", "description", 1024, true);
  if (value.compatibility !== undefined) {
    checkStringField(state, rootNode, value.compatibility, "compatibility", "compatibility", 500, false);
    if (typeof value.compatibility === "string" && value.compatibility.trim().length === 0) {
      addSchemaFinding(state, "frontmatter/compatibility-empty", "compatibility must not be whitespace-only.", fieldNode(rootNode, "compatibility"));
    }
  }

  validateMetadata(state, rootNode, value);

  for (const key of ["license", "allowed-tools"]) {
    if (value[key] !== undefined && typeof value[key] !== "string") {
      addSchemaFinding(state, `frontmatter/${key}-type`, `${key} must be a string.`, fieldNode(rootNode, key));
    }
  }
  if (value["allowed-tools"] !== undefined && typeof value["allowed-tools"] === "string") {
    addSchemaFinding(state, "pi/allowed-tools", "Pi does not enforce allowed-tools as a permission declaration.", fieldNode(rootNode, "allowed-tools"), "warning", "pi");
  }
  if (value["disable-model-invocation"] !== undefined && typeof value["disable-model-invocation"] !== "boolean") {
    addSchemaFinding(state, "pi/disable-model-invocation-type", "disable-model-invocation must be the YAML boolean true or false, not a quoted string.", fieldNode(rootNode, "disable-model-invocation"), "error", "pi");
  }
  return true;
}
