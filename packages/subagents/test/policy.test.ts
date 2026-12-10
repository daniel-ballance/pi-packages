import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import subagents from "../extensions/subagents/index.js";
import { builtInPolicy, DEFAULT_POLICY, loadedExtensions, SubagentPolicy, parsePolicy, type PolicyEnvironment } from "../extensions/subagents/src/policy.js";
import { asHost } from "./host-env.js";
import { tempRoot } from "./support/temp-root.js";

test("built-in policy is a multi-provider menu for use with no setup", () => {
  const policy = parsePolicy(DEFAULT_POLICY);
  const ids = policy.models.map(model => model.id);
  for (const id of [
    "openai/gpt-6-luna:high",
    "openai/gpt-6.2-sol:xhigh",
    "openai/gpt-6.2-sol:max",
    "openai/gpt-6.2-astra:high",
    "openai/gpt-6.2-astra:xhigh",
    "xai/grok-4.7:high",
    "anthropic/claude-fable-5-2:low",
    "anthropic/claude-fable-5-2:medium",
  ]) assert.ok(ids.includes(id), id);
  for (const tool of ["read", "bash", "edit", "write", "todo"]) assert.ok(policy.tools.includes(tool), tool);
  assert.deepEqual(policy.maxChildren, { kind: "capped", max: 6 });
  assert.match(JSON.stringify(DEFAULT_POLICY), /"maxChildren":6/);
  assert.deepEqual(policy.workingDirectories, ["."]);
  for (const resources of [policy.extensions, policy.skills, policy.promptTemplates, policy.themes]) assert.deepEqual(resources, []);
});

test("built-in policy offers Claude children exactly when loaded once and includes Google AI Ultra", () => {
  const withProviders = parsePolicy(builtInPolicy(new Map([
    ["claude-subscription", ["/x/claude-subscription/index.ts"]],
  ])));
  assert.deepEqual(withProviders.extensions, ["loaded:claude-subscription"]);
  assert.deepEqual(withProviders.providerExtensions, {
    "claude": "loaded:claude-subscription",
  });
  assert.ok(withProviders.models.some(model => model.id === "claude/claude-fable-5-2:low"));
  assert.ok(withProviders.models.some(model => model.id === "claude/claude-fable-5-2:medium"));
  assert.ok(withProviders.models.some(model => model.id === "google-ai-ultra/gemini-4-neon:low"));
  assert.ok(withProviders.models.some(model => model.id === "google-ai-ultra/gemini-4-neon:medium"));
  const outside = withProviders.models.map(model => model.id).filter(id => {
    if (/haiku|gpt-6-astra|carbon|argon|hydrogen/.test(id)) return true;
    if (/^(openai|openai-codex)\/gpt-6-luna:/.test(id)) return !/:(high|xhigh|max)$/.test(id);
    if (/^(openai|openai-codex)\/gpt-6\.2-astra:/.test(id)) return !/:(low|medium|high|xhigh)$/.test(id);
    if (/^(openai-codex|openai)\//.test(id)) return !/:(low|medium|high|xhigh|max)$/.test(id);
    if (/^(anthropic|claude)\/claude-fable-5-2:/.test(id)) return !/:(low|medium)$/.test(id);
    if (/claude-fable/.test(id)) return true;
    if (/^(anthropic|claude|xai)\//.test(id)) return !/:(low|medium|high)$/.test(id);
    if (id.startsWith("google-ai-ultra/gemini-4-neon:")) return !/:(low|medium)$/.test(id);
    if (id.startsWith("google-ai-ultra/gemini-4-")) return !/:(low|medium|high|xhigh)$/.test(id);
    return true;
  });
  assert.deepEqual(outside, []);
  assert.equal(builtInPolicy(new Map()), DEFAULT_POLICY);
  assert.equal(builtInPolicy(new Map([["self-reload", ["/x/self-reload/index.ts"]]])), DEFAULT_POLICY);
  assert.equal(builtInPolicy(new Map([["claude-subscription", ["/x/claude-subscription/index.ts", "/y/claude-subscription/index.ts"]]])), DEFAULT_POLICY);
});

test("with no policy file, unreachable built-in models are dropped without diagnostics", () => {
  const f = fixture();
  try {
    f.environment.tools = () => [...DEFAULT_POLICY.tools];
    const p = new SubagentPolicy(f.environment);
    assert.equal(p.source, "built-in");
    assert.deepEqual(p.catalog().models.map(model => model.id), ["openai/gpt-6-luna:high"]);
    assert.deepEqual(p.diagnostics, []);
    assert.ok(p.ignoredModels.length > 0);
  } finally { f.cleanup(); }
});

const TEST_MODELS = [
  { id: "openai/gpt-6-luna:high", description: "User-supplied guidance." },
  { id: "openai/gpt-6-luna:max" },
];

function fixture() {
  const root = tempRoot("subagent-policy-");
  const cwd = join(root, "project"), agentDir = join(root, "agent");
  mkdirSync(join(cwd, ".pi"), { recursive: true }); mkdirSync(agentDir);
  const environment: PolicyEnvironment = {
    cwd, agentDir, projectTrusted: true, guardPath: "/internal/child-guard.ts",
    models: () => [{ provider: "openai", id: "gpt-6-luna", input: ["text", "image"], contextWindow: 272000, maxTokens: 128000, cost: { input: 1 }, thinkingLevels: ["high", "max"] }],
    tools: () => ["read", "bash", "subagent_spawn"],
  };
  const global = join(agentDir, "subagents.json"), project = join(cwd, ".pi/subagents.json");
  return { root, cwd, environment, global, project, put: (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value)), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("a tool from a loaded extension is selectable with its advertised resource or absent", () => {
  const f = fixture();
  try {
    const todo = join(f.root, "todo.ts");
    writeFileSync(todo, "export default () => {}");
    f.environment.tools = () => ["read", "todo"];
    f.environment.toolSources = () => ({ read: "builtin:read", todo });
    const loaded = loadedExtensions([{ sourceInfo: { path: todo } }]);
    f.environment.builtIn = builtInPolicy(loaded);
    f.environment.loadedExtensions = () => loaded;
    const builtIn = new SubagentPolicy(f.environment);
    const select = { tools: ["todo"], model: TEST_MODELS[0].id };
    assert.ok(builtIn.catalog().tools.includes("todo"));
    assert.equal(builtIn.catalog().toolExtensions.todo, todo);
    assert.throws(() => builtIn.compile(f.cwd, select), /requires selecting/);
    assert.deepEqual(builtIn.compile(f.cwd, { ...select, extensions: [todo] }).toolSources, { todo });
    // Do not add an extension grant to a user's policy.
    f.put(f.global, { version: 1, models: TEST_MODELS, tools: ["read", "todo"] });
    const user = new SubagentPolicy(f.environment);
    assert.deepEqual(user.catalog().tools, ["read"]);
    assert.ok(user.diagnostics.some(d => d.includes("todo") && d.includes(todo)));
  } finally { f.cleanup(); }
});

test("an explicit null is not an omitted policy field", () => {
  const f = fixture();
  try {
    for (const field of ["workingDirectories", "extensions", "skills", "themes", "promptTemplates", "tools", "alwaysExtensions", "alwaysTools"]) {
      f.put(f.project, { version: 1, models: TEST_MODELS, [field]: null });
      const p = new SubagentPolicy(f.environment);
      assert.equal(p.catalog().spawnEnabled, false, field);
      assert.ok(p.diagnostics.some(d => d.includes(field)), field);
    }
  } finally { f.cleanup(); }
});

test("built-in fallback remains usable, denies unlisted levels, and never substitutes an available model", () => {
  const f = fixture();
  try {
    const policy = new SubagentPolicy(f.environment);
    assert.equal(policy.catalog().spawnEnabled, true);
    assert.deepEqual(policy.catalog().models.map(m => m.id), [DEFAULT_POLICY.models[0].id]);
    assert.equal(policy.compile(f.cwd, { model: DEFAULT_POLICY.models[0].id, tools: [] }).model, DEFAULT_POLICY.models[0].id);
    assert.throws(() => policy.compile(f.cwd, { model: TEST_MODELS[1].id, tools: [] }), /not currently allowed/);
    const original = f.environment.models;
    f.environment.models = () => original().map(model => ({ ...model, thinkingLevels: ["max"] }));
    assert.equal(policy.catalog().spawnEnabled, false);
    assert.throws(() => policy.compile(f.cwd, { model: DEFAULT_POLICY.models[0].id, tools: [] }), /No spawnable/);
  } finally { f.cleanup(); }
});

test("catalog retains runtime metadata and user guidance for all permitted thinking entries", () => {
  const f = fixture();
  try {
    f.put(f.global, { version: 1, models: TEST_MODELS });
    const policy = new SubagentPolicy(f.environment);
    const metadata = { input: ["text", "image"], contextWindow: 272000, maxTokens: 128000, cost: { input: 1 } };
    assert.deepEqual(policy.catalog().models, TEST_MODELS.map(entry => ({ description: undefined, ...entry, ...metadata })));
    assert.equal(policy.compile(f.cwd, { model: TEST_MODELS[1].id, tools: [] }).model, TEST_MODELS[1].id);
    assert.throws(() => policy.compile(f.cwd, { model: "openai/gpt-6-luna:medium", tools: [] }), /not currently allowed/);
  } finally { f.cleanup(); }
});

test("built-in -> global -> trusted project: whole-file replacement, omitted capabilities stay disabled", () => {
  const f = fixture();
  try {
    assert.equal(new SubagentPolicy(f.environment).source, "built-in");
    f.put(f.global, { ...DEFAULT_POLICY, tools: ["bash"] });
    assert.deepEqual(new SubagentPolicy(f.environment).catalog().tools, ["bash"]);
    f.put(f.project, { version: 1, models: DEFAULT_POLICY.models, tools: ["read"] });
    const project = new SubagentPolicy(f.environment).catalog();
    assert.equal(project.source, f.project);
    assert.deepEqual(project.tools, ["read"]);
    assert.equal(project.systemPrompt, false);
    assert.deepEqual(project.extensions, []);
    assert.equal(new SubagentPolicy({ ...f.environment, projectTrusted: false }).source, f.global);
    rmSync(f.project);
    assert.equal(new SubagentPolicy(f.environment).source, f.global);
    rmSync(f.global);
    assert.equal(new SubagentPolicy(f.environment).source, "built-in");
  } finally { f.cleanup(); }
});

test("malformed selected policy fails closed, never falls through to broader defaults", () => {
  const f = fixture();
  try {
    writeFileSync(f.project, "invalid json");
    const policy = new SubagentPolicy(f.environment);
    assert.equal(policy.catalog().spawnEnabled, false);
    assert.equal(policy.source, f.project);
    assert.throws(() => policy.compile(f.cwd, { model: DEFAULT_POLICY.models[0].id, tools: [] }), /No spawnable/);
    assert.throws(() => parsePolicy({ ...DEFAULT_POLICY, cliArgs: ["--no-tools"] }), /Unknown/);
    assert.throws(() => parsePolicy({ ...DEFAULT_POLICY, models: [{ id: "luna" }] }), /exact/);
  } finally { f.cleanup(); }
});

test("catalog ignores unavailable models silently while keeping recursive tool and missing resource diagnostics", () => {
  const f = fixture();
  try {
    f.put(f.global, { ...DEFAULT_POLICY, models: [...TEST_MODELS, { id: "anthropic/missing:medium" }, { id: "openai/gpt-6-luna:xhigh" }], tools: ["read", "absent", "subagent_spawn"], extensions: ["missing.ts"] });
    const p = new SubagentPolicy(f.environment);
    const catalog = p.catalog();
    assert.equal(catalog.models.length, 2);
    assert.deepEqual(catalog.tools, ["read"]);
    assert.deepEqual(catalog.extensions, []);
    assert.equal(JSON.stringify(catalog).includes("anthropic/missing"), false);
    assert.ok(p.diagnostics.some(d => d.includes("Forbidden recursive")));
    assert.ok(p.diagnostics.some(d => d.includes("missing.ts")));
    assert.equal(p.diagnostics.some(d => d.includes("anthropic/missing") || d.includes("gpt-6-luna:xhigh")), false);
    f.environment.models = () => [];
    assert.equal(p.catalog().spawnEnabled, false);
    assert.throws(() => p.compile(f.cwd, { model: DEFAULT_POLICY.models[0].id, tools: [] }), /No spawnable/);
  } finally { f.cleanup(); }
});

test("unavailable models and thinking levels in subagents.json produce no diagnostics, while disallowed or misconfigured available models do", () => {
  const f = fixture();
  try {
    const luna = f.environment.models()[0];
    // Global policy: unavailable models and unsupported thinking levels are ignored silently,
    // even when providerExtensions points at an unloaded extension for an unavailable model.
    f.put(f.global, {
      version: 1,
      models: [
        ...TEST_MODELS,
        { id: "anthropic/missing:medium" },
        { id: "openai/gpt-6-luna:xhigh" },
        { id: "claude/claude-opus-5-5:high" },
      ],
      tools: ["read"],
      providerExtensions: { claude: "loaded:claude-subscription" },
    });
    const globalPolicy = new SubagentPolicy(f.environment);
    const globalCatalog = globalPolicy.catalog();
    assert.equal(globalCatalog.spawnEnabled, true);
    assert.deepEqual(globalCatalog.models.map(m => m.id), TEST_MODELS.map(m => m.id));
    assert.equal(globalCatalog.omittedEntries, 0);
    assert.deepEqual(globalPolicy.diagnostics, []);
    assert.deepEqual(globalPolicy.ignoredModels, [
      { id: "anthropic/missing:medium", reason: "model unavailable or unauthenticated" },
      { id: "openai/gpt-6-luna:xhigh", reason: "unsupported thinking level" },
      { id: "claude/claude-opus-5-5:high", reason: "model unavailable or unauthenticated" },
    ]);
    assert.throws(() => globalPolicy.compile(f.cwd, { model: "anthropic/missing:medium", tools: [] }), /configured in policy but not currently available \(model unavailable or unauthenticated\)/);
    assert.throws(() => globalPolicy.compile(f.cwd, { model: "openai/gpt-6-luna:xhigh", tools: [] }), /configured in policy but not currently available \(unsupported thinking level\)/);
    // An unavailable model with a mapped provider still fails as unavailable, not as a providerExtensions error.
    assert.throws(() => globalPolicy.compile(f.cwd, { model: "claude/claude-opus-5-5:high", tools: [] }), /configured in policy but not currently available \(model unavailable or unauthenticated\)/);
    // An unlisted model still fails as not allowed.
    assert.throws(() => globalPolicy.compile(f.cwd, { model: "openai/unlisted:medium", tools: [] }), /not currently allowed/);

    // Real-policy dual-listed shape: unloaded loaded:<name> in both extensions and providerExtensions
    // emits one resource diagnostic for the explicit extensions entry and ignores unavailable models silently.
    f.put(f.global, {
      version: 1,
      models: [
        TEST_MODELS[0],
        { id: "claude/claude-opus-5-5:high" },
        { id: "claude/claude-sonnet-5-5:high" },
      ],
      tools: ["read"],
      extensions: ["loaded:claude-subscription"],
      providerExtensions: { claude: "loaded:claude-subscription" },
    });
    const dualListed = new SubagentPolicy(f.environment);
    const dualCatalog = dualListed.catalog();
    assert.equal(dualCatalog.spawnEnabled, true);
    assert.deepEqual(dualCatalog.models.map(m => m.id), [TEST_MODELS[0].id]);
    assert.equal(dualCatalog.omittedEntries, 1);
    assert.equal(dualListed.diagnostics.length, 1);
    assert.match(dualListed.diagnostics[0], /loaded:claude-subscription/);
    assert.deepEqual(dualListed.ignoredModels, [
      { id: "claude/claude-opus-5-5:high", reason: "model unavailable or unauthenticated" },
      { id: "claude/claude-sonnet-5-5:high", reason: "model unavailable or unauthenticated" },
    ]);
    assert.throws(() => dualListed.compile(f.cwd, { model: "claude/claude-opus-5-5:high", tools: [] }), /configured in policy but not currently available/);

    // Project policy: same silent ignore when all models are unavailable, with a clear catalog error and compile error.
    f.put(f.project, {
      version: 1,
      models: [{ id: "anthropic/missing:medium" }],
      tools: ["read"],
    });
    const projectPolicy = new SubagentPolicy(f.environment);
    const projectCatalog = projectPolicy.catalog();
    assert.equal(projectCatalog.spawnEnabled, false);
    assert.deepEqual(projectCatalog.models, []);
    assert.equal(projectCatalog.omittedEntries, 0);
    assert.match(projectCatalog.error ?? "", /None of the configured models are currently available.*\/subagents diagnostics/);
    assert.equal(JSON.stringify(projectCatalog).includes("anthropic/missing"), false);
    assert.deepEqual(projectPolicy.diagnostics, []);
    assert.deepEqual(projectPolicy.ignoredModels, [{ id: "anthropic/missing:medium", reason: "model unavailable or unauthenticated" }]);
    assert.throws(() => projectPolicy.compile(f.cwd, { model: "anthropic/missing:medium", tools: [] }), /No spawnable configuration: none of the configured models are currently available.*unregistered model, missing authentication, or unsupported thinking level.*\/subagents diagnostics/);

    // Deliberately disabled spawning (maxChildren: 0 or empty workingDirectories) with unavailable models
    // does not report an all-models-unavailable error.
    for (const extra of [{ maxChildren: 0 }, { workingDirectories: [] }]) {
      f.put(f.project, { version: 1, models: [{ id: "anthropic/missing:medium" }], tools: ["read"], ...extra });
      const disabledPolicy = new SubagentPolicy(f.environment);
      const disabledCatalog = disabledPolicy.catalog();
      assert.equal(disabledCatalog.spawnEnabled, false);
      assert.equal(disabledCatalog.error, undefined);
      assert.throws(() => disabledPolicy.compile(f.cwd, { model: "anthropic/missing:medium", tools: [] }), (error: Error) => {
        assert.match(error.message, /^No spawnable configuration\. Inspect subagent_catalog\.$/);
        return true;
      });
    }

    // Available models that are virtual/non-chat or have a broken providerExtension still report diagnostics
    // and preserve both allowlist-miss and missing-file providerExtensions repair messages on compile.
    f.environment.models = () => [
      luna,
      { ...luna, provider: "virtual", id: "router", api: "pi-virtual", thinkingLevels: ["medium"] },
      { ...luna, provider: "media", id: "painter", type: "image", thinkingLevels: ["medium"] },
      { ...luna, provider: "claude", id: "claude-opus-5-5", thinkingLevels: ["high"] },
      { ...luna, provider: "custom", id: "local", thinkingLevels: ["high"] },
    ];
    f.put(f.project, {
      version: 1,
      models: [
        TEST_MODELS[0],
        { id: "virtual/router:medium" },
        { id: "media/painter:medium" },
        { id: "claude/claude-opus-5-5:high" },
        { id: "custom/local:high" },
      ],
      tools: ["read"],
      extensions: ["./missing-provider.ts"],
      providerExtensions: { claude: "loaded:claude-subscription", custom: "./missing-provider.ts" },
    });
    const misconfigured = new SubagentPolicy(f.environment);
    const misconfiguredCatalog = misconfigured.catalog();
    assert.deepEqual(misconfiguredCatalog.models.map(m => m.id), [TEST_MODELS[0].id]);
    assert.equal(misconfiguredCatalog.omittedEntries, 5);
    assert.deepEqual(misconfigured.ignoredModels, []);
    assert.ok(misconfigured.diagnostics.some(d => d.includes("Virtual/non-chat model not permitted: virtual/router:medium")));
    assert.ok(misconfigured.diagnostics.some(d => d.includes("Virtual/non-chat model not permitted: media/painter:medium")));
    assert.ok(misconfigured.diagnostics.some(d => d.includes("Unavailable provider extension for claude/claude-opus-5-5:high")));
    assert.ok(misconfigured.diagnostics.some(d => d.includes("Unavailable provider extension for custom/local:high")));
    assert.throws(() => misconfigured.compile(f.cwd, { model: "claude/claude-opus-5-5:high", tools: [] }), /not in the extensions allowlist/);
    assert.throws(() => misconfigured.compile(f.cwd, { model: "custom/local:high", tools: [] }), /mapped file does not exist/);
  } finally { f.cleanup(); }
});

test("startup skips warning toast for unavailable models alone, warns for unloaded extensions, and /subagents diagnostics lists ignored models", async () => {
  const runStart = async (policyJson: unknown) => {
    const f = fixture();
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = f.environment.agentDir;
    const hooks = new Map<string, Function[]>();
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
    const notifications: { message: string; level: string }[] = [];
    try {
      f.put(f.global, policyJson);
      const ctx = {
        cwd: f.cwd,
        mode: "rpc",
        hasUI: true,
        isProjectTrusted: () => true,
        isIdle: () => true,
        hasPendingMessages: () => false,
        sessionManager: { getSessionId: () => "startup-toast-test", getEntries: () => [] },
        modelRegistry: {
          getAvailable: () => [{
            provider: "test", id: "stub", name: "stub", api: "openai-responses", baseUrl: "",
            reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 32000, maxTokens: 1000,
          }],
          getRegisteredProviderIds: () => [],
        },
        ui: {
          setStatus() {},
          notify(message: string, level: string) { notifications.push({ message, level }); },
        },
      } as unknown as ExtensionContext;
      asHost("cli", () => {
        subagents({
          registerFlag() {},
          getFlag() { return false; },
          on(name: string, handler: Function) { hooks.set(name, [...hooks.get(name) ?? [], handler]); },
          registerTool() {},
          registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) { commands.set(name, def); },
          getCommands() { return []; },
          getAllTools() { return []; },
          sendMessage() {},
        } as unknown as ExtensionAPI);
        for (const handler of hooks.get("session_start") ?? []) handler({}, ctx);
      });
      const startup = [...notifications];
      notifications.length = 0;
      await commands.get("subagents")!.handler("diagnostics", ctx);
      const diagnostics = [...notifications];
      for (const handler of hooks.get("session_shutdown") ?? []) await handler({}, ctx);
      return { startup, diagnostics };
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      f.cleanup();
    }
  };

  const modelsOnly = await runStart({
    version: 1,
    models: [{ id: "test/stub:off" }, { id: "test/stub:high" }, { id: "anthropic/missing:medium" }],
    tools: ["read"],
  });
  assert.deepEqual(modelsOnly.startup, []);
  assert.equal(modelsOnly.diagnostics.length, 1);
  assert.equal(modelsOnly.diagnostics[0].level, "info");
  assert.match(modelsOnly.diagnostics[0].message, /No policy diagnostics\./);
  assert.match(modelsOnly.diagnostics[0].message, /Ignored unavailable models \(2\):\n  test\/stub:high \(unsupported thinking level\)\n  anthropic\/missing:medium \(model unavailable or unauthenticated\)/);

  const dualListed = await runStart({
    version: 1,
    models: [
      { id: "test/stub:off" },
      { id: "claude/claude-opus-5-5:high" },
      { id: "claude/claude-sonnet-5-5:high" },
    ],
    tools: ["read"],
    extensions: ["loaded:claude-subscription"],
    providerExtensions: { claude: "loaded:claude-subscription" },
  });
  assert.equal(dualListed.startup.length, 1);
  assert.equal(dualListed.startup[0].level, "warning");
  assert.match(dualListed.startup[0].message, /1 diagnostic\(s\)/);
  assert.equal(dualListed.diagnostics.length, 1);
  assert.equal(dualListed.diagnostics[0].level, "warning");
  assert.match(dualListed.diagnostics[0].message, /loaded:claude-subscription/);
  assert.match(dualListed.diagnostics[0].message, /Ignored unavailable models \(2\):\n  claude\/claude-opus-5-5:high \(model unavailable or unauthenticated\)\n  claude\/claude-sonnet-5-5:high \(model unavailable or unauthenticated\)/);
});

test("compile enforces exact composition, prompt modes, scoped directories and explicit resources", () => {
  const f = fixture();
  try {
    const extension = join(f.environment.agentDir, "allowed.ts");
    writeFileSync(extension, "export default function() {};");
    f.put(f.global, { ...DEFAULT_POLICY, tools: ["read", "bash"], extensions: ["allowed.ts"] });
    const policy = new SubagentPolicy(f.environment);
    const selection = { model: DEFAULT_POLICY.models[0].id, tools: ["read"], extensions: [extension], systemPrompt: "You review code.", appendSystemPrompt: "Be concise." };
    const compiled = policy.compile(f.cwd, selection);
    assert.equal(compiled.inheritExtensions, false);
    assert.ok(compiled.cliArgs!.includes("--no-skills"));
    assert.ok(compiled.cliArgs!.includes("--system-prompt"));
    assert.ok(compiled.cliArgs!.includes("--append-system-prompt"));
    assert.ok(compiled.cliArgs!.includes(extension));
    assert.equal(compiled.cliArgs!.at(-1), f.environment.guardPath);
    const unchanged = policy.compile(f.cwd, { model: selection.model, tools: [] });
    assert.ok(!unchanged.cliArgs!.includes("--system-prompt"));
    assert.ok(!unchanged.cliArgs!.includes("--append-system-prompt"));
    assert.throws(() => policy.compile(f.cwd, { ...selection, model: "gpt-6-luna:medium" }), /not currently allowed/);
    assert.throws(() => policy.compile(f.cwd, { ...selection, tools: ["subagent_spawn"] }), /not allowed/);
    assert.throws(() => policy.compile(f.cwd, { ...selection, extensions: ["/tmp/not-allowed.ts"] }), /not allowed/);
    symlinkSync(f.environment.agentDir, join(f.cwd, "escape"));
    const requested = join(f.cwd, "escape");
    assert.throws(() => policy.compile(requested, selection), (error: Error) => {
      assert.equal(error.message.includes(requested), true);
      assert.equal(error.message.includes(realpathSync(f.cwd)), true);
      assert.match(error.message, /outside allowed workingDirectories/);
      assert.match(error.message, /Relative roots resolve against the launch cwd/);
      return true;
    });
    rmSync(extension);
    assert.throws(() => policy.compile(f.cwd, selection), /not allowed/);
  } finally { f.cleanup(); }
});

function extensionFile(root: string, install: string) {
  const file = join(root, install, "claude-subscription/extensions/claude-subscription/index.ts");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "export default function() {};");
  return file;
}

test("loaded: names the one file the parent loaded, in extensions and providerExtensions alike", () => {
  const f = fixture();
  try {
    const file = extensionFile(f.root, "clone");
    const luna = f.environment.models()[0];
    f.environment.models = () => [luna, { ...luna, provider: "claude", id: "claude-opus-5-5", thinkingLevels: ["high"] }];
    f.environment.loadedExtensions = () => loadedExtensions([{ sourceInfo: { path: "builtin:read" } }, { sourceInfo: { path: file } }]);
    f.put(f.global, {
      version: 1, models: [{ id: "claude/claude-opus-5-5:high" }],
      extensions: ["loaded:claude-subscription"], providerExtensions: { "claude": "loaded:claude-subscription" },
    });
    const policy = new SubagentPolicy(f.environment);
    assert.deepEqual(policy.catalog().extensions, [file]);
    assert.deepEqual(policy.diagnostics, []);
    const compiled = policy.compile(f.cwd, { model: "claude/claude-opus-5-5:high", tools: [] });
    assert.deepEqual(compiled.selection!.extensions, [file]);
    assert.ok(compiled.cliArgs!.includes(file));
  } finally { f.cleanup(); }
});

test("a loaded: reference that is not loaded, or loaded from two files, is a diagnostic, never a guess", () => {
  const f = fixture();
  try {
    const checkout = extensionFile(f.root, "checkout"), clone = extensionFile(f.root, "clone");
    f.put(f.global, { version: 1, models: TEST_MODELS, extensions: ["loaded:claude-subscription"] });
    const absent = new SubagentPolicy(f.environment);
    assert.deepEqual(absent.catalog().extensions, []);
    assert.ok(absent.diagnostics.some(d => d.includes("loaded:claude-subscription") && /not loaded/.test(d)), absent.diagnostics.join("\n"));
    f.environment.loadedExtensions = () => loadedExtensions([checkout, clone, checkout].map(path => ({ sourceInfo: { path } })));
    const twice = new SubagentPolicy(f.environment);
    assert.deepEqual(twice.catalog().extensions, []);
    assert.ok(twice.diagnostics.some(d => d.includes("2 files") && d.includes(checkout) && d.includes(clone)), twice.diagnostics.join("\n"));
  } finally { f.cleanup(); }
});

test("parse accepts loaded: only where an extension file belongs, and only with a name", () => {
  const extension = { extensions: ["loaded:claude-subscription"], alwaysExtensions: ["loaded:claude-subscription"], providerExtensions: { "claude": "loaded:claude-subscription" } };
  assert.deepEqual(parsePolicy({ ...DEFAULT_POLICY, ...extension }).providerExtensions, extension.providerExtensions);
  for (const key of ["skills", "promptTemplates", "themes", "workingDirectories"]) {
    assert.throws(() => parsePolicy({ ...DEFAULT_POLICY, [key]: ["loaded:claude-subscription"] }), /loaded:/, key);
  }
  assert.throws(() => parsePolicy({ ...DEFAULT_POLICY, extensions: ["loaded:"] }), /loaded:/);
  assert.throws(() => parsePolicy({ ...DEFAULT_POLICY, extensions: ["loaded: "] }), /loaded:/);
  assert.throws(() => parsePolicy({ ...DEFAULT_POLICY, extensions: ["loaded:"], providerExtensions: { "claude": "loaded:" } }), /loaded:/);
});

test("config snapshot changes only after reload, availability is rechecked every time", () => {
  const f = fixture();
  try {
    f.put(f.global, { version: 1, models: TEST_MODELS });
    const p = new SubagentPolicy(f.environment);
    f.put(f.global, { version: 1, models: [] });
    assert.equal(p.catalog().models.length, 2);
    assert.equal(new SubagentPolicy(f.environment).catalog().models.length, 0);
    f.environment.models = () => [];
    assert.equal(p.catalog().models.length, 0);
  } finally { f.cleanup(); }
});

test("codemode is allowed as a built-in extension tool and loads builtin:codemode before the guard", () => {
  const f = fixture();
  try {
    f.environment.tools = () => ["read", "codemode", "tool_search"];
    f.environment.toolSources = () => ({ read: "builtin:read", codemode: "builtin:codemode", tool_search: "builtin:tool-search" });
    f.put(f.global, { version: 1, models: TEST_MODELS, tools: ["read", "codemode", "tool_search"], alwaysTools: ["codemode"] });
    const policy = new SubagentPolicy(f.environment);
    const catalog = policy.catalog();
    assert.deepEqual(catalog.tools, ["read", "codemode"]);
    assert.deepEqual(catalog.alwaysTools, ["codemode"]);
    assert.equal(catalog.toolExtensions.codemode, undefined);
    assert.ok(policy.diagnostics.some(d => d.includes("tool_search") && d.includes("unsupported built-in extension tool")));
    const compiled = policy.compile(f.cwd, { model: TEST_MODELS[0].id, tools: ["read"] });
    assert.deepEqual(compiled.tools, ["read", "codemode"]);
    assert.deepEqual(compiled.toolSources, { read: "builtin:read", codemode: "builtin:codemode" });
    const builtinIdx = compiled.cliArgs!.indexOf("builtin:codemode");
    assert.ok(builtinIdx > 0 && compiled.cliArgs![builtinIdx - 1] === "-e", "loads -e builtin:codemode");
    assert.equal(compiled.cliArgs!.at(-1), f.environment.guardPath, "child guard remains last");
  } finally { f.cleanup(); }
});

test("a trusted parent does not override an explicit trust denial saved for a child subdirectory", async () => {
  const { ProjectTrustStore } = await import("@earendil-works/pi-coding-agent");
  const f = fixture();
  try {
    const denied = join(f.cwd, "untrusted-sub");
    mkdirSync(denied, { recursive: true });
    new ProjectTrustStore(f.environment.agentDir).set(denied, false);
    f.put(f.global, { version: 1, models: TEST_MODELS, tools: ["read"], workingDirectories: ["."] });
    const policy = new SubagentPolicy(f.environment);
    const compiledParent = policy.compile(f.cwd, { model: "openai/gpt-6-luna:high", tools: ["read"] });
    assert.ok(compiledParent.cliArgs?.includes("--approve"));
    const compiledDenied = policy.compile(denied, { model: "openai/gpt-6-luna:high", tools: ["read"] });
    assert.ok(compiledDenied.cliArgs?.includes("--no-approve"), "closer saved denial must not be overridden by parent trust");
    assert.ok(!compiledDenied.cliArgs?.includes("--approve"));
  } finally { f.cleanup(); }
});
