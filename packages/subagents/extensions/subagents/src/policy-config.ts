import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import { parseChildLimit, type ChildLimit } from "./child-limit.js";

export interface Composition {
  model: string; tools: string[];
  extensions?: string[]; skills?: string[]; promptTemplates?: string[]; themes?: string[];
  systemPrompt?: string; appendSystemPrompt?: string; contextFiles?: boolean;
}
export interface PolicyConfig {
  version: 1;
  models: { id: string; description?: string }[];
  tools: string[];
  extensions: string[]; skills: string[]; promptTemplates: string[]; themes: string[];
  /** Subsets of `extensions`/`tools` merged into every composition without a parent selection. */
  alwaysExtensions: string[]; alwaysTools: string[];
  systemPrompt: boolean; appendSystemPrompt: boolean; contextFiles: boolean;
  maxChildren: ChildLimit; workingDirectories: string[];
  providerExtensions?: Record<string, string>;
}
export type PolicyFile = Omit<PolicyConfig, "maxChildren"> & { maxChildren: number };
export interface LocalModel {
  provider: string; id: string; input: readonly string[]; contextWindow: number; maxTokens: number;
  cost: unknown; thinkingLevels: readonly string[]; api?: string; type?: string;
}

type Lab = "chatgpt" | "claude" | "google" | "grok";

/**
 * Fallback menu when no subagents.json exists: the groups and roles of
 * global/subagents.json, without its measured facts or next steps, because a
 * user may lack the model a step names. Unavailable models are ignored silently
 * in every policy so multi-model delegation works without setup.
 */
const MENU: { lab: Lab; model: string; description: string }[] = [
  { lab: "chatgpt", model: "gpt-6.1-terra:low", description: "Light work, main: babysitting runs, watching logs, lookups, triage and other tasks with an obvious right answer. Avoid judgement calls, research and long deliverables." },
  { lab: "google", model: "gemini-helium:low", description: "Light work, alternate: pick it for simple API and tool workflows, or when speed matters most. Avoid code changes." },
  { lab: "claude", model: "claude-haiku-5-5:medium", description: "Light work, alternate: pick it for simple document checks, or when other capacity runs low. Avoid code changes and tool workflows; weak factual recall, so give it sources." },
  { lab: "grok", model: "grok-4.7:low", description: "Light work, alternate: pick it to draft documents from material you supply when nobody is waiting. Avoid code changes and maths; very slow." },
  { lab: "chatgpt", model: "gpt-6.2-sol:low", description: "Everyday work, main: research over supplied sources, code reading and small scoped edits. Avoid long deliverables. Guesses when unsure; ask for file references." },
  { lab: "google", model: "gemini-helium:medium", description: "Everyday work, alternate: pick it for fact-finding and document research where an invented answer is costly; says when it does not know. Avoid code changes." },
  { lab: "claude", model: "claude-sonnet-5-6:low", description: "Everyday work, alternate: pick it when a small code change needs more care than the main gives, or to save ChatGPT capacity; strong factual recall." },
  { lab: "grok", model: "grok-4.7:medium", description: "Everyday work, alternate: pick it to write reports from supplied sources when nobody is waiting. Avoid code changes and maths; very slow." },
  { lab: "claude", model: "claude-sonnet-5-6:medium", description: "Strong work, main: repository code changes, debugging, tests and code review with a clear scope; strong factual recall." },
  { lab: "chatgpt", model: "gpt-6.2-sol:medium", description: "Strong work, alternate: pick it for maths, to save Claude capacity, or to review Claude's work. Guesses when unsure; ask for evidence and file references." },
  { lab: "google", model: "gemini-4-neon:medium", description: "Strong work, alternate: pick it for multi-step API and tool workflows and evidence gathering; rarely guesses. Slower, and weaker at code changes." },
  { lab: "grok", model: "grok-4.7:high", description: "Strong work, alternate: pick it only for long document deliverables when nobody is waiting; admits when it does not know. Avoid code changes, maths and research from memory; very slow." },
  { lab: "claude", model: "claude-opus-5-6:low", description: "Top work, main: large features, multi-file code changes, hard debugging, design and long deliverables; strong factual recall." },
  { lab: "chatgpt", model: "gpt-6.3-astra:medium", description: "Top work, alternate: pick it when turnaround matters, to save Claude capacity, or to review Claude's work. Weaker at long deliverables." },
  { lab: "google", model: "gemini-4-neon:high", description: "Top work, alternate: pick it for the hardest API and tool workflows, or long research where an invented answer is costly; rarely guesses. Slow." },
];
function menu(claude: string[]): PolicyFile["models"] {
  const providers: Record<Lab, string[]> = { chatgpt: ["openai", "openai-codex"], claude, google: ["google-ai-ultra"], grok: ["xai"] };
  return MENU.flatMap(({ lab, model, description }) => providers[lab].map(provider => ({ id: `${provider}/${model}`, description })));
}
export const DEFAULT_POLICY: PolicyFile = {
  version: 1,
  models: menu(["anthropic"]),
  tools: ["read", "bash", "edit", "write", "grep", "find", "ls", "todo", "codemode"],
  extensions: [], skills: [], promptTemplates: [], themes: [],
  alwaysExtensions: [], alwaysTools: [],
  systemPrompt: true, appendSystemPrompt: true, contextFiles: true,
  maxChildren: 6, workingDirectories: ["."],
};

export type LoadedExtensions = ReadonlyMap<string, readonly string[]>;
export const LOADED = "loaded:";
function extensionName(file: string): string {
  const name = basename(file);
  return /^index\.[cm]?[jt]s$/.test(name) ? basename(dirname(file)) : name.replace(/\.[^.]*$/, "");
}
export function loadedExtensions(sources: Iterable<{ readonly sourceInfo: { readonly path: string } }>): LoadedExtensions {
  const loaded = new Map<string, string[]>();
  for (const { sourceInfo } of sources) {
    if (!isAbsolute(sourceInfo.path)) continue;
    let file: string;
    try { file = realpathSync(sourceInfo.path); } catch { continue; }
    const name = extensionName(file), files = loaded.get(name) ?? [];
    if (!files.includes(file)) loaded.set(name, [...files, file]);
  }
  return loaded;
}
export function resolveLoaded(loaded: LoadedExtensions, name: string): string {
  const files = loaded.get(name);
  const file = files?.at(0);
  if (!files || file === undefined) throw new Error(`${name} is not loaded in this session`);
  if (files.length > 1) throw new Error(`${name} loaded from ${files.length} files: ${files.join(", ")}`);
  return file;
}
export function builtInPolicy(loaded: LoadedExtensions = new Map()): PolicyFile {
  let models = DEFAULT_POLICY.models;
  const extensions: string[] = [];
  const providerExtensions: Record<string, string> = {};
  if (loaded.get("todo")?.length === 1) extensions.push(`${LOADED}todo`);
  if (loaded.get("claude-subscription")?.length === 1) {
    const claudeSubscription = `${LOADED}claude-subscription`;
    models = menu(["anthropic", "claude"]);
    extensions.push(claudeSubscription);
    providerExtensions.claude = claudeSubscription;
  }
  if (extensions.length === 0) return DEFAULT_POLICY;
  return {
    ...DEFAULT_POLICY,
    models,
    extensions,
    ...(Object.keys(providerExtensions).length ? { providerExtensions } : {}),
  };
}

const KNOWN = new Set([...Object.keys(DEFAULT_POLICY), "providerExtensions"]);

export function splitModel(value: string) {
  const slash = value.indexOf("/");
  const colon = value.lastIndexOf(":");
  if (slash < 1 || colon <= slash + 1 || !value.slice(colon + 1)) throw new Error(`Expected exact provider/model:thinking, got ${value}`);
  return { provider: value.slice(0, slash), id: value.slice(slash + 1, colon), thinking: value.slice(colon + 1) };
}
function strings(value: unknown, key: string): string[] {
  if (!Array.isArray(value) || value.some(v => typeof v !== "string" || !v.trim())) throw new Error(`${key} must be an array of non-empty strings`);
  return [...new Set(value)];
}
function references(key: string, values: string[], extension: boolean): string[] {
  for (const value of values.filter(value => value.startsWith(LOADED))) {
    if (!extension) throw new Error(`${key}: ${value}: ${LOADED} names a loaded extension file; use it only in extensions and providerExtensions`);
    if (!value.slice(LOADED.length).trim()) throw new Error(`${key}: ${LOADED} needs an extension name`);
  }
  return values;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isProviderMap(value: Record<string, unknown>): value is Record<string, string> {
  return Object.entries(value).every(([provider, file]) => provider.trim() && typeof file === "string" && file.trim());
}

export function parsePolicy(value: unknown): PolicyConfig {
  if (!isObject(value)) throw new Error("Policy must be an object");
  for (const key of Object.keys(value)) if (!KNOWN.has(key)) throw new Error(`Unknown policy field: ${key}`);
  if (value.version !== 1 || !Array.isArray(value.models)) throw new Error("version: 1 and models array are required");
  const models = value.models.map(model => {
    if (!isObject(model)) throw new Error("Each model must have an id and optional description");
    if (Object.keys(model).some(k => !["id", "description"].includes(k)) || typeof model.id !== "string" || (model.description !== undefined && typeof model.description !== "string")) throw new Error("Invalid model entry");
    splitModel(model.id);
    return { id: model.id, description: model.description };
  });
  const flags: Record<string, boolean> = {};
  for (const flag of ["systemPrompt", "appendSystemPrompt", "contextFiles"]) {
    if (value[flag] !== undefined && typeof value[flag] !== "boolean") throw new Error(`${flag} must be boolean`);
    flags[flag] = value[flag] === true;
  }
  const maxChildren = parseChildLimit(value.maxChildren);
  const list = (key: string, fallback: string[] = []) => strings(value[key] === undefined ? fallback : value[key], key);
  const extensions = references("extensions", list("extensions"), true);
  const tools = list("tools");
  const alwaysExtensions = list("alwaysExtensions");
  for (const extension of alwaysExtensions) if (!extensions.includes(extension)) throw new Error(`alwaysExtensions entry must also be listed in extensions: ${extension}`);
  const alwaysTools = list("alwaysTools");
  for (const tool of alwaysTools) if (!tools.includes(tool)) throw new Error(`alwaysTools entry must also be listed in tools: ${tool}`);
  let providerExtensions: Record<string, string> = {};
  if (value.providerExtensions !== undefined) {
    if (!isObject(value.providerExtensions)) throw new Error("providerExtensions must map provider IDs to resource files");
    if (!isProviderMap(value.providerExtensions)) throw new Error("providerExtensions requires explicit extension files");
    providerExtensions = value.providerExtensions;
    references("providerExtensions", Object.values(providerExtensions), true);
  }
  return {
    version: 1, models, tools, alwaysTools,
    extensions, alwaysExtensions, skills: references("skills", list("skills"), false),
    providerExtensions,
    promptTemplates: references("promptTemplates", list("promptTemplates"), false),
    themes: references("themes", list("themes"), false),
    systemPrompt: flags.systemPrompt, appendSystemPrompt: flags.appendSystemPrompt, contextFiles: flags.contextFiles,
    maxChildren, workingDirectories: references("workingDirectories", list("workingDirectories", ["."]), false),
  };
}

export interface PolicyEnvironment {
  cwd: string; agentDir: string; projectTrusted: boolean; guardPath: string;
  models: () => LocalModel[]; tools: () => string[];
  toolSources?: () => Record<string, string>;
  /** The policy used when no subagents.json exists; DEFAULT_POLICY if omitted. */
  builtIn?: PolicyFile;
  /** Providers an extension registered in this session. Children start with --no-extensions, so they lack them. */
  extensionProviders?: () => readonly string[];
  loadedExtensions?: () => LoadedExtensions;
}

export interface Catalog extends Omit<PolicyConfig, "version" | "maxChildren" | "models"> {
  source: string;
  spawnEnabled: boolean;
  error?: string;
  models: (PolicyConfig["models"][number] & Pick<LocalModel, "input" | "contextWindow" | "maxTokens" | "cost"> & { requiresExtension?: string })[];
  toolExtensions: Record<string, string>;
  maxChildren: number | "unlimited";
  omittedEntries: number;
}
