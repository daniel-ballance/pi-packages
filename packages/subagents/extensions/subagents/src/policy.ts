import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SpawnOptions } from "./manager.js";
import { allows, parseChildLimit, reportedLimit, type ChildLimit } from "./child-limit.js";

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

// Built-in fallback menu used only when no subagents.json exists. Unavailable
// models in any policy are ignored silently so multi-model delegation works with no setup.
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
const LOADED = "loaded:";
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
function resolveLoaded(loaded: LoadedExtensions, name: string): string {
  const files = loaded.get(name) ?? [];
  if (files.length === 0) throw new Error(`${name} is not loaded in this session`);
  if (files.length > 1) throw new Error(`${name} loaded from ${files.length} files: ${files.join(", ")}`);
  return files[0]!;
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

const RESOURCES = ["extensions", "skills", "promptTemplates", "themes"] as const;
const KNOWN = new Set([...Object.keys(DEFAULT_POLICY), "providerExtensions"]);
const BUILTIN_TOOLS = new Set(["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"]);
const BUILTIN_EXTENSION_TOOLS = new Set(["codemode"]);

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

export function parsePolicy(value: unknown): PolicyConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Policy must be an object");
  const v = value as Record<string, unknown>;
  for (const key of Object.keys(v)) if (!KNOWN.has(key)) throw new Error(`Unknown policy field: ${key}`);
  if (v.version !== 1 || !Array.isArray(v.models)) throw new Error("version: 1 and models array are required");
  const models = v.models.map(model => {
    if (!model || typeof model !== "object" || Array.isArray(model)) throw new Error("Each model must have an id and optional description");
    const m = model as Record<string, unknown>;
    if (Object.keys(m).some(k => !["id", "description"].includes(k)) || typeof m.id !== "string" || (m.description !== undefined && typeof m.description !== "string")) throw new Error("Invalid model entry");
    splitModel(m.id);
    return { id: m.id, description: m.description as string | undefined };
  });
  const flags: Record<string, boolean> = {};
  for (const flag of ["systemPrompt", "appendSystemPrompt", "contextFiles"]) {
    if (v[flag] !== undefined && typeof v[flag] !== "boolean") throw new Error(`${flag} must be boolean`);
    flags[flag] = v[flag] === true;
  }
  const maxChildren = parseChildLimit(v.maxChildren);
  const list = (key: string, fallback: string[] = []) => strings(v[key] === undefined ? fallback : v[key], key);
  const extensions = references("extensions", list("extensions"), true);
  const tools = list("tools");
  const alwaysExtensions = list("alwaysExtensions");
  for (const extension of alwaysExtensions) if (!extensions.includes(extension)) throw new Error(`alwaysExtensions entry must also be listed in extensions: ${extension}`);
  const alwaysTools = list("alwaysTools");
  for (const tool of alwaysTools) if (!tools.includes(tool)) throw new Error(`alwaysTools entry must also be listed in tools: ${tool}`);
  let providerExtensions: Record<string, string> = {};
  if (v.providerExtensions !== undefined) {
    if (!v.providerExtensions || typeof v.providerExtensions !== "object" || Array.isArray(v.providerExtensions)) throw new Error("providerExtensions must map provider IDs to resource files");
    for (const [provider, file] of Object.entries(v.providerExtensions)) if (!provider.trim() || typeof file !== "string" || !file.trim()) throw new Error("providerExtensions requires explicit extension files");
    providerExtensions = v.providerExtensions as Record<string, string>;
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

export class SubagentPolicy {
  readonly source: string;
  readonly config?: PolicyConfig;
  readonly error?: string;
  readonly base: string;
  diagnostics: string[] = [];
  ignoredModels: { id: string; reason: string }[] = [];
  private ignoredProject?: string;
  get childLimit(): ChildLimit {
    return this.config?.maxChildren ?? { kind: "off" };
  }
  constructor(readonly environment: PolicyEnvironment) {
    const project = resolve(environment.cwd, ".pi/subagents.json");
    const global = resolve(environment.agentDir, "subagents.json");
    if (existsSync(project) && !environment.projectTrusted) this.ignoredProject = `Ignored untrusted project policy: ${project}`;
    this.source = environment.projectTrusted && existsSync(project) ? project : existsSync(global) ? global : "built-in";
    this.base = this.source === "built-in" ? environment.cwd : dirname(this.source);
    try { this.config = parsePolicy(this.source === "built-in" ? environment.builtIn ?? DEFAULT_POLICY : JSON.parse(readFileSync(this.source, "utf8"))); }
    catch (error) { this.error = String(error); }
  }
  private path(value: string, base = this.base) {
    if (value.startsWith(LOADED)) return resolveLoaded(this.environment.loadedExtensions?.() ?? new Map(), value.slice(LOADED.length));
    return realpathSync(resolve(base, value.startsWith("~/") ? resolve(homedir(), value.slice(2)) : value));
  }
  /** Source the child guard must see, plus the explicit extension (file or built-in) that supplies it. */
  private toolGrant(tool: string, parentSources: Record<string, string>, extensions: string[]): { source?: string; extension?: string; builtinExtension?: string } {
    const source = parentSources[tool];
    if (!source) {
      if (BUILTIN_EXTENSION_TOOLS.has(tool)) return { source: `builtin:${tool}`, builtinExtension: `builtin:${tool}` };
      return {};
    }
    if (source.startsWith("builtin:")) {
      if (source === `builtin:${tool}` && BUILTIN_TOOLS.has(tool)) return { source };
      if (source === `builtin:${tool}` && BUILTIN_EXTENSION_TOOLS.has(tool)) return { source, builtinExtension: source };
      throw new Error(`Tool ${tool} is an unsupported built-in extension tool`);
    }
    const file = this.path(source);
    if (!extensions.includes(file)) throw new Error(`Tool ${tool} requires selecting provider extension ${file}`);
    return { source: file, extension: file };
  }
  private classifyModel(entryId: string, available: LocalModel[]):
    | { kind: "invalid" }
    | { kind: "disallowed" }
    | { kind: "unavailable"; reason: string }
    | { kind: "available"; model: LocalModel; provider: string } {
    let requested: ReturnType<typeof splitModel>;
    try { requested = splitModel(entryId); } catch { return { kind: "invalid" }; }
    const model = available.find(m => m.provider === requested.provider && m.id === requested.id);
    if (model?.api === "pi-virtual" || (model?.type && model.type !== "chat")) return { kind: "disallowed" };
    if (!model) return { kind: "unavailable", reason: "model unavailable or unauthenticated" };
    if (!model.thinkingLevels.includes(requested.thinking)) return { kind: "unavailable", reason: "unsupported thinking level" };
    return { kind: "available", model, provider: requested.provider };
  }
  private buildCatalog() {
    this.diagnostics = this.ignoredProject ? [this.ignoredProject] : [];
    this.ignoredModels = [];
    const toolExtensions: Record<string, string> = Object.create(null);
    if (!this.config) {
      this.diagnostics.push(`${this.source}: ${this.error}`);
      return {
        available: [] as LocalModel[],
        catalog: { source: this.source, spawnEnabled: false, error: "Invalid subagent policy. User can inspect /subagents diagnostics; fix and /reload.", models: [], tools: [] as string[], toolExtensions, extensions: [] as string[], skills: [] as string[], promptTemplates: [] as string[], themes: [] as string[], alwaysExtensions: [] as string[], alwaysTools: [] as string[], workingDirectories: [] as string[], maxChildren: reportedLimit(this.childLimit), systemPrompt: false, appendSystemPrompt: false, contextFiles: false, omittedEntries: this.diagnostics.length },
      };
    }
    const config = this.config;
    const available = this.environment.models();
    const models = config.models.flatMap(entry => {
      const classified = this.classifyModel(entry.id, available);
      if (classified.kind === "disallowed") {
        this.diagnostics.push(`Virtual/non-chat model not permitted: ${entry.id}`); return [];
      }
      // Silently ignore unavailable models/thinking levels (no diagnostic), before checking
      // providerExtensions so unloaded optional providers do not trigger per-model warnings.
      if (classified.kind !== "available") {
        if (classified.kind === "unavailable") this.ignoredModels.push({ id: entry.id, reason: classified.reason });
        return [];
      }
      const { model, provider } = classified;
      const providerFile = config.providerExtensions?.[provider];
      if (providerFile) {
        try {
          const path = this.path(providerFile);
          if (!statSync(path).isFile() || !config.extensions.some(e => {
            try { return this.path(e) === path; } catch { return false; }
          })) throw new Error("provider extension is not allowlisted");
        } catch { this.diagnostics.push(`Unavailable provider extension for ${entry.id}`); return []; }
      }
      const fromExtension = !providerFile && !!this.environment.extensionProviders?.().includes(provider);
      return [{ ...entry, input: model.input, contextWindow: model.contextWindow, maxTokens: model.maxTokens, cost: model.cost,
        ...(fromExtension ? { requiresExtension: "Its provider comes from an extension: select that extension in extensions, or map the provider in providerExtensions." } : {}) }];
    });
    const resources = Object.fromEntries(RESOURCES.map(key => [key, config[key].flatMap(value => {
      try {
        const path = this.path(value);
        // Exact files, not packages/globs/directories that can expand permissions.
        if (!statSync(path).isFile()) throw new Error("must be an explicit resource file");
        return [path];
      } catch (error) { this.diagnostics.push(`${key}: ${value}: ${error}`); return []; }
    })])) as Record<typeof RESOURCES[number], string[]>;
    const parentSources = this.environment.toolSources?.() ?? {};
    const knownTools = new Set(this.environment.tools());
    const tools = config.tools.filter(tool => {
      if (tool.startsWith("subagent_")) {
        this.diagnostics.push(`Forbidden recursive tool (ignored): ${tool}`);
        return false;
      }
      if (!knownTools.has(tool)) { this.diagnostics.push(`Tool not locally known (ignored): ${tool}`); return false; }
      try {
        const { extension } = this.toolGrant(tool, parentSources, resources.extensions);
        if (extension) toolExtensions[tool] = extension;
        return true;
      } catch (error) { this.diagnostics.push(`${tool}: ${error}`); return false; }
    });
    // Missing always-on entries disable spawning rather than silently composing children without them.
    let alwaysUnavailable = false;
    const alwaysExtensions = config.alwaysExtensions.flatMap(value => {
      try {
        const resolved = this.path(value);
        if (resources.extensions.includes(resolved)) return [resolved];
      } catch {}
      this.diagnostics.push(`alwaysExtensions: ${value}: unavailable; spawning disabled`); alwaysUnavailable = true; return [];
    });
    const alwaysTools = config.alwaysTools.filter(tool => {
      if (tools.includes(tool)) return true;
      this.diagnostics.push(`alwaysTools: ${tool}: unavailable; spawning disabled`); alwaysUnavailable = true; return false;
    });
    const workingDirectories = config.workingDirectories.flatMap(value => {
      try {
        const path = this.path(value, this.environment.cwd);
        if (!statSync(path).isDirectory()) throw new Error("not a directory");
        return [path];
      } catch (error) { this.diagnostics.push(`workingDirectories: ${value}: ${error}`); return []; }
    });
    const spawnEnabled = allows(this.childLimit, 1) && !!models.length && !!workingDirectories.length && !alwaysUnavailable;
    const allModelsUnavailable = !spawnEnabled && allows(this.childLimit, 1) && !!workingDirectories.length && !alwaysUnavailable
      && !this.diagnostics.length && !models.length && this.ignoredModels.length > 0;
    return {
      available,
      catalog: {
        source: this.source, spawnEnabled,
        ...(allModelsUnavailable ? { error: "None of the configured models are currently available (unregistered model, missing authentication, or unsupported thinking level). User can inspect /subagents diagnostics." } : {}),
        models, tools, toolExtensions, ...resources, alwaysExtensions, alwaysTools, workingDirectories,
        systemPrompt: config.systemPrompt, appendSystemPrompt: config.appendSystemPrompt,
        contextFiles: config.contextFiles, maxChildren: reportedLimit(this.childLimit),
        omittedEntries: this.diagnostics.length,
        providerExtensions: config.providerExtensions,
      },
    };
  }
  catalog() {
    return this.buildCatalog().catalog;
  }
  private extensionListed(file: string) {
    for (const entry of this.config?.extensions ?? []) {
      try {
        if (entry === file || this.path(entry) === this.path(file)) return true;
      } catch { continue; }
    }
    return false;
  }
  private mappedProviderFile(model: string, listed: string[]) {
    let provider: string;
    try { provider = splitModel(model).provider; } catch { return undefined; }
    const mapped = this.config?.providerExtensions?.[provider];
    if (!mapped) return undefined;
    if (!this.extensionListed(mapped)) {
      const allowlist = this.config?.extensions ?? [];
      throw new Error(`Provider extension ${mapped} is not in the extensions allowlist: ${allowlist.join(", ") || "(empty)"}; add that file to extensions in subagents.json`);
    }
    let resolved: string;
    try { resolved = this.path(mapped); }
    catch { throw new Error(`mapped file does not exist: ${mapped}. Fix providerExtensions in subagents.json.`); }
    let file = false;
    try { file = statSync(resolved).isFile(); }
    catch { throw new Error(`mapped file does not exist: ${mapped}. Fix providerExtensions in subagents.json.`); }
    if (!file || !listed.includes(resolved)) throw new Error(`mapped file is not in the catalog's extensions: ${mapped}. Add that file to extensions.`);
    return resolved;
  }
  private refuseOutside(requested: string, roots: string[]): never {
    throw new Error(`cwd ${requested} is outside allowed workingDirectories: ${roots.join(", ") || "(empty)"}. Relative roots resolve against the launch cwd.`);
  }
  private checkedDirectory(cwd: string, roots: string[]) {
    if (!isAbsolute(cwd)) throw new Error("cwd must be absolute");
    const directory = this.path(cwd);
    if (!statSync(directory).isDirectory() || !roots.some(root => {
      const rel = relative(root, directory); return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
    })) this.refuseOutside(cwd, roots);
    return directory;
  }
  directory(cwd: string) { return this.checkedDirectory(cwd, this.catalog().workingDirectories); }
  /** Check a directory that does not exist yet, through the real path of its nearest existing ancestor. */
  newDirectory(path: string) {
    if (!isAbsolute(path)) throw new Error("cwd must be absolute");
    const missing: string[] = [];
    let existing = path;
    while (!existsSync(existing)) { missing.unshift(basename(existing)); existing = dirname(existing); }
    const real = join(realpathSync(existing), ...missing);
    const roots = this.catalog().workingDirectories;
    if (!roots.some(root => {
      const rel = relative(root, real); return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
    })) this.refuseOutside(path, roots);
    return real;
  }
  compile(cwd: string, requested: Composition): Omit<SpawnOptions, "name" | "task"> {
    const { catalog, available } = this.buildCatalog();
    if (!catalog.spawnEnabled) {
      if (this.diagnostics.length) throw new Error("No spawnable configuration. Inspect subagent_catalog; user diagnostics: /subagents diagnostics.");
      if (allows(this.childLimit, 1) && catalog.workingDirectories.length > 0 && catalog.models.length === 0 && this.ignoredModels.length > 0) {
        throw new Error("No spawnable configuration: none of the configured models are currently available (unregistered model, missing authentication, or unsupported thinking level). User can inspect /subagents diagnostics.");
      }
      throw new Error("No spawnable configuration. Inspect subagent_catalog.");
    }
    const directory = this.checkedDirectory(cwd, catalog.workingDirectories);
    if (!catalog.models.some(m => m.id === requested.model)) {
      // Preserve the specific provider-extension repair error only when the requested
      // policy model is itself available and usable; ignored unavailable models report unavailability.
      const configured = this.config!.models.some(m => m.id === requested.model);
      if (configured) {
        const classified = this.classifyModel(requested.model, available);
        if (classified.kind === "available") this.mappedProviderFile(requested.model, catalog.extensions);
        if (classified.kind === "unavailable") {
          throw new Error(`Model/thinking selection is configured in policy but not currently available (${classified.reason}); use subagent_catalog or inspect /subagents diagnostics.`);
        }
      }
      throw new Error("Model/thinking selection is not currently allowed and usable; use subagent_catalog.");
    }
    const providerExtension = this.mappedProviderFile(requested.model, catalog.extensions);
    // Always-on entries become part of the saved composition, so resume revalidates them like explicit choices.
    const union = (always: string[], chosen?: string[]) => always.length ? [...new Set([...(chosen ?? []), ...always])] : chosen;
    const selection: Composition = { ...requested, tools: union(catalog.alwaysTools, requested.tools)!, extensions: union(catalog.alwaysExtensions, requested.extensions) };
    if (providerExtension) selection.extensions = union([providerExtension], selection.extensions);
    if (selection.extensions === undefined) delete selection.extensions;
    for (const tool of selection.tools) if (!catalog.tools.includes(tool) || tool.startsWith("subagent_")) throw new Error(`Tool not allowed: ${tool}`);
    const relativeToProject = relative(this.path(this.environment.cwd), directory);
    const withinProject = !isAbsolute(relativeToProject) && relativeToProject !== ".." && !relativeToProject.startsWith(`..${sep}`);
    // Never let a trusted parent override a closer saved trust denial for the child's directory.
    let savedChildTrust: boolean | null = null;
    try { savedChildTrust = new ProjectTrustStore(this.environment.agentDir).get(directory); }
    catch { savedChildTrust = null; }
    const childTrusted = this.environment.projectTrusted && withinProject && savedChildTrust !== false;
    const cliArgs = ["--no-skills", "--no-prompt-templates", "--no-themes", childTrusted ? "--approve" : "--no-approve"];
    for (const key of RESOURCES) {
      const flag = { extensions: "-e", skills: "--skill", promptTemplates: "--prompt-template", themes: "--theme" }[key];
      for (const resource of selection[key] ?? []) {
        if (!catalog[key].includes(resource) || this.path(resource) !== resource) throw new Error(`Resource not allowed or changed: ${key}: ${resource}`);
        cliArgs.push(flag, resource);
      }
    }
    for (const [key, flag] of [["systemPrompt", "--system-prompt"], ["appendSystemPrompt", "--append-system-prompt"]] as const) {
      if (selection[key] !== undefined) {
        if (!catalog[key]) throw new Error(`${key} is not permitted`);
        cliArgs.push(flag, selection[key]!);
      }
    }
    const contextFiles = selection.contextFiles ?? catalog.contextFiles;
    if (contextFiles && !catalog.contextFiles) throw new Error("Context-file loading is not permitted");
    if (!contextFiles) cliArgs.push("--no-context-files");
    const toolSources: Record<string, string> = {};
    const builtinExtensions = new Set<string>();
    const parentSources = this.environment.toolSources?.() ?? {};
    for (const tool of selection.tools) {
      const { source, extension, builtinExtension } = this.toolGrant(tool, parentSources, catalog.extensions);
      if (extension && !selection.extensions?.includes(extension)) throw new Error(`Tool ${tool} requires selecting ${extension}`);
      if (builtinExtension) builtinExtensions.add(builtinExtension);
      if (source) toolSources[tool] = source;
    }
    const providerFile = this.config!.providerExtensions?.[splitModel(selection.model).provider];
    if (!providerFile && !(selection.extensions ?? []).length && this.environment.extensionProviders?.().includes(splitModel(selection.model).provider)) {
      throw new Error(`${selection.model} comes from a provider an extension registers, and Children start without extensions: select that extension, or ask the user to map the provider in providerExtensions.`);
    }
    for (const builtinExtension of builtinExtensions) cliArgs.push("-e", builtinExtension);
    cliArgs.push("-e", this.environment.guardPath);
    return {
      cwd: directory, model: selection.model, tools: selection.tools, inheritExtensions: false,
      cliArgs, selection: { ...selection, contextFiles }, toolSources,
    };
  }
}
