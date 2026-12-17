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

/**
 * Fallback menu when no subagents.json exists. Unavailable models are ignored
 * silently in every policy so multi-model delegation works without setup.
 */
const MENU: { id: string; description: string }[] = [
  { id: "openai/gpt-6-luna:high", description: "Fast and cheap: lookups, triage, routine edits (Luna starts at high)." },
  { id: "openai/gpt-6.2-sol:medium", description: "Strong general model." },
  { id: "openai/gpt-6.2-sol:high", description: "Strong general model, more thinking." },
  { id: "openai/gpt-6.2-sol:xhigh", description: "Difficult code and debugging." },
  { id: "openai/gpt-6.2-sol:max", description: "Hard tasks before escalating to Astra." },
  { id: "openai/gpt-6.2-astra:high", description: "Hardest scoped reasoning and complex debugging." },
  { id: "openai/gpt-6.2-astra:xhigh", description: "Top OpenAI tier; Astra stops at xhigh." },
  { id: "openai-codex/gpt-6-luna:high", description: "Fast and cheap (Codex sign-in; Luna starts at high)." },
  { id: "openai-codex/gpt-6.2-sol:medium", description: "Strong general model (Codex sign-in)." },
  { id: "openai-codex/gpt-6.2-sol:high", description: "Strong general model, more thinking (Codex sign-in)." },
  { id: "openai-codex/gpt-6.2-sol:xhigh", description: "Difficult code and debugging (Codex sign-in)." },
  { id: "openai-codex/gpt-6.2-sol:max", description: "Hard tasks before escalating to Astra (Codex sign-in)." },
  { id: "openai-codex/gpt-6.2-astra:high", description: "Hardest scoped reasoning (Codex sign-in)." },
  { id: "openai-codex/gpt-6.2-astra:xhigh", description: "Top OpenAI tier; Astra stops at xhigh (Codex sign-in)." },
  { id: "xai/grok-4.7:high", description: "Code work. Grok stops at high." },
  { id: "anthropic/claude-fable-5-2:low", description: "Strong Claude judgment and review (Fable 5.2 stops at medium)." },
  { id: "anthropic/claude-fable-5-2:medium", description: "Top Claude judgment, review, and prose (Fable 5.2 stops at medium)." },
  { id: "anthropic/claude-opus-5-5:medium", description: "Mid-tier Claude review and prose." },
  { id: "anthropic/claude-sonnet-5-5:high", description: "Cheaper Claude reviewer." },
  { id: "google-ai-ultra/gemini-4-neon:low", description: "Fast Gemini 4 Neon model (Google AI Ultra)." },
  { id: "google-ai-ultra/gemini-4-neon:medium", description: "Strong Gemini 4 model; Neon stops at medium (Google AI Ultra)." },
];
export const DEFAULT_POLICY: PolicyFile = {
  version: 1,
  models: MENU,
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
  const models = [...MENU];
  const extensions: string[] = [];
  const providerExtensions: Record<string, string> = {};
  if (loaded.get("todo")?.length === 1) extensions.push(`${LOADED}todo`);
  if (loaded.get("claude-subscription")?.length === 1) {
    const claudeSubscription = `${LOADED}claude-subscription`;
    models.push(
      { id: "claude/claude-fable-5-2:low", description: "Strong Claude judgment and review; Fable 5.2 stops at medium (Claude subscription)." },
      { id: "claude/claude-fable-5-2:medium", description: "Top Claude judgment, review, and prose; Fable 5.2 stops at medium (Claude subscription)." },
      { id: "claude/claude-opus-5-5:medium", description: "Mid-tier Claude review and prose (Claude subscription)." },
      { id: "claude/claude-sonnet-5-5:high", description: "Cheaper Claude reviewer (Claude subscription)." },
    );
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
