import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SpawnOptions } from "./agent-registry.js";
import { allows, reportedLimit, type ChildLimit } from "./child-limit.js";
import {
  DEFAULT_POLICY, LOADED, parsePolicy, resolveLoaded, splitModel,
  type Catalog, type Composition, type LocalModel, type PolicyConfig, type PolicyEnvironment,
} from "./policy-config.js";
export {
  builtInPolicy, DEFAULT_POLICY, loadedExtensions, parsePolicy, splitModel,
  type Composition, type LoadedExtensions, type LocalModel, type PolicyConfig, type PolicyEnvironment, type PolicyFile,
} from "./policy-config.js";

const RESOURCES = ["extensions", "skills", "promptTemplates", "themes"] as const;
const BUILTIN_TOOLS = new Set(["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"]);
const BUILTIN_EXTENSION_TOOLS = new Set(["codemode"]);

function within(root: string, directory: string) {
  const rel = relative(root, directory);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

function withRequired(chosen: string[], required: string[]) {
  return required.length ? [...new Set([...(chosen ?? []), ...required])] : chosen;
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

  /** Skip unavailable models and thinking levels before checking optional provider files to avoid spurious diagnostics. */
  private catalogModels(config: PolicyConfig, available: LocalModel[]) {
    return config.models.flatMap(entry => {
      const classified = this.classifyModel(entry.id, available);
      if (classified.kind === "disallowed") {
        this.diagnostics.push(`Virtual/non-chat model not permitted: ${entry.id}`); return [];
      }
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
  }

  /** Exact files only. Packages, globs and directories could expand permissions. */
  private catalogResources(config: PolicyConfig) {
    const files = (key: typeof RESOURCES[number]) => config[key].flatMap(value => {
      try {
        const path = this.path(value);
        if (!statSync(path).isFile()) throw new Error("must be an explicit resource file");
        return [path];
      } catch (error) { this.diagnostics.push(`${key}: ${value}: ${error}`); return []; }
    });
    return {
      extensions: files("extensions"), skills: files("skills"),
      promptTemplates: files("promptTemplates"), themes: files("themes"),
    };
  }

  private catalogTools(config: PolicyConfig, extensions: string[]) {
    const toolExtensions: Record<string, string> = Object.create(null);
    const parentSources = this.environment.toolSources?.() ?? {};
    const knownTools = new Set(this.environment.tools());
    const tools = config.tools.filter(tool => {
      if (tool.startsWith("subagent_")) {
        this.diagnostics.push(`Forbidden recursive tool (ignored): ${tool}`);
        return false;
      }
      if (!knownTools.has(tool)) { this.diagnostics.push(`Tool not locally known (ignored): ${tool}`); return false; }
      try {
        const { extension } = this.toolGrant(tool, parentSources, extensions);
        if (extension) toolExtensions[tool] = extension;
        return true;
      } catch (error) { this.diagnostics.push(`${tool}: ${error}`); return false; }
    });
    return { tools, toolExtensions };
  }

  /** Missing always-on entries disable spawning so children never start without required resources. */
  private requiredEntries(config: PolicyConfig, extensions: string[], tools: string[]) {
    let alwaysUnavailable = false;
    const alwaysExtensions = config.alwaysExtensions.flatMap(value => {
      try {
        const resolved = this.path(value);
        if (extensions.includes(resolved)) return [resolved];
      } catch {}
      this.diagnostics.push(`alwaysExtensions: ${value}: unavailable; spawning disabled`); alwaysUnavailable = true; return [];
    });
    const alwaysTools = config.alwaysTools.filter(tool => {
      if (tools.includes(tool)) return true;
      this.diagnostics.push(`alwaysTools: ${tool}: unavailable; spawning disabled`); alwaysUnavailable = true; return false;
    });
    return { alwaysExtensions, alwaysTools, alwaysUnavailable };
  }

  private buildCatalog(): { available: LocalModel[]; catalog: Catalog } {
    this.diagnostics = this.ignoredProject ? [this.ignoredProject] : [];
    this.ignoredModels = [];
    if (!this.config) {
      this.diagnostics.push(`${this.source}: ${this.error}`);
      return {
        available: [],
        catalog: {
          source: this.source, spawnEnabled: false,
          error: "Invalid subagent policy. User can inspect /subagents diagnostics; fix and /reload.",
          models: [], tools: [], toolExtensions: Object.create(null), extensions: [], skills: [],
          promptTemplates: [], themes: [], alwaysExtensions: [], alwaysTools: [], workingDirectories: [],
          maxChildren: reportedLimit(this.childLimit), systemPrompt: false, appendSystemPrompt: false,
          contextFiles: false, omittedEntries: this.diagnostics.length,
        },
      };
    }
    const config = this.config;
    const available = this.environment.models();
    const models = this.catalogModels(config, available);
    const resources = this.catalogResources(config);
    const { tools, toolExtensions } = this.catalogTools(config, resources.extensions);
    const { alwaysExtensions, alwaysTools, alwaysUnavailable } = this.requiredEntries(config, resources.extensions, tools);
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
    if (!statSync(directory).isDirectory() || !roots.some(root => within(root, directory))) this.refuseOutside(cwd, roots);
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
    if (!roots.some(root => within(root, real))) this.refuseOutside(path, roots);
    return real;
  }

  /** Report provider repair errors only for usable policy models. Unavailable models need a different diagnosis. */
  private checkModel(model: string, config: PolicyConfig, catalog: Catalog, available: LocalModel[]) {
    if (catalog.models.some(m => m.id === model)) return;
    const configured = config.models.some(m => m.id === model);
    if (configured) {
      const classified = this.classifyModel(model, available);
      if (classified.kind === "available") this.mappedProviderFile(model, catalog.extensions);
      if (classified.kind === "unavailable") {
        throw new Error(`Model/thinking selection is configured in policy but not currently available (${classified.reason}); use subagent_catalog or inspect /subagents diagnostics.`);
      }
    }
    throw new Error("Model/thinking selection is not currently allowed and usable; use subagent_catalog.");
  }

  /** Save always-on entries in the composition so resume revalidates them alongside explicit choices. */
  private selection(requested: Composition, catalog: Catalog): Composition {
    const providerExtension = this.mappedProviderFile(requested.model, catalog.extensions);
    const selection: Composition = { ...requested, tools: withRequired(requested.tools, catalog.alwaysTools) };
    if (catalog.alwaysExtensions.length) selection.extensions = withRequired(requested.extensions ?? [], catalog.alwaysExtensions);
    if (providerExtension) selection.extensions = withRequired(selection.extensions ?? [], [providerExtension]);
    if (selection.extensions === undefined) delete selection.extensions;
    for (const tool of selection.tools) if (!catalog.tools.includes(tool) || tool.startsWith("subagent_")) throw new Error(`Tool not allowed: ${tool}`);
    return selection;
  }

  /** A trusted parent cannot override a closer saved trust denial for the child's directory. */
  private launchArgs(directory: string, selection: Composition, catalog: Catalog) {
    const withinProject = within(this.path(this.environment.cwd), directory);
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
      const prompt = selection[key];
      if (prompt !== undefined) {
        if (!catalog[key]) throw new Error(`${key} is not permitted`);
        cliArgs.push(flag, prompt);
      }
    }
    const contextFiles = selection.contextFiles ?? catalog.contextFiles;
    if (contextFiles && !catalog.contextFiles) throw new Error("Context-file loading is not permitted");
    if (!contextFiles) cliArgs.push("--no-context-files");
    return { cliArgs, contextFiles };
  }

  compile(cwd: string, requested: Composition): Omit<SpawnOptions, "name" | "task"> {
    const { catalog, available } = this.buildCatalog();
    if (!catalog.spawnEnabled || !this.config) {
      if (this.diagnostics.length) throw new Error("No spawnable configuration. Inspect subagent_catalog; user diagnostics: /subagents diagnostics.");
      if (allows(this.childLimit, 1) && catalog.workingDirectories.length > 0 && catalog.models.length === 0 && this.ignoredModels.length > 0) {
        throw new Error("No spawnable configuration: none of the configured models are currently available (unregistered model, missing authentication, or unsupported thinking level). User can inspect /subagents diagnostics.");
      }
      throw new Error("No spawnable configuration. Inspect subagent_catalog.");
    }
    const directory = this.checkedDirectory(cwd, catalog.workingDirectories);
    this.checkModel(requested.model, this.config, catalog, available);
    const selection = this.selection(requested, catalog);
    const { cliArgs, contextFiles } = this.launchArgs(directory, selection, catalog);
    const toolSources: Record<string, string> = {};
    const builtinExtensions = new Set<string>();
    const parentSources = this.environment.toolSources?.() ?? {};
    for (const tool of selection.tools) {
      const { source, extension, builtinExtension } = this.toolGrant(tool, parentSources, catalog.extensions);
      if (extension && !selection.extensions?.includes(extension)) throw new Error(`Tool ${tool} requires selecting ${extension}`);
      if (builtinExtension) builtinExtensions.add(builtinExtension);
      if (source) toolSources[tool] = source;
    }
    const providerFile = this.config.providerExtensions?.[splitModel(selection.model).provider];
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
