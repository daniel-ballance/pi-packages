import { existsSync } from "node:fs";
import { access } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AccountInfo } from "@anthropic-ai/claude-agent-sdk";
import type {
  ApiKeyAuth,
  ApiKeyCredential,
  AuthContext,
  ProviderAuthInteraction,
} from "@earendil-works/pi-ai";
import {
  abortError,
  relayLogin,
  spawnClaudeLogin,
  throwIfCancelled,
  type ClaudeLoginProcess,
} from "./login-process.js";
import { loadQuery, packageVersion, probe, subscriptionAccount, subscriptionEnv, type SubscriptionAccount } from "./sdk.js";

export type { ClaudeLoginProcess } from "./login-process.js";

const SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";

export interface ClaudeLoginDependencies {
  env?: NodeJS.ProcessEnv;
  /** Defaults to this machine. Tests pass `"darwin"` to cover the Keychain sign. */
  platform?: NodeJS.Platform;
  executable?(): string;
  spawn?(executable: string, args: readonly string[], env: NodeJS.ProcessEnv, signal: AbortSignal): ClaudeLoginProcess;
  /** The signed-in account, without sending a prompt. Tests script this; the default asks the SDK. */
  account?(signal: AbortSignal): Promise<AccountInfo | undefined>;
}

/**
 * Where a Claude Code login is already visible.
 * Order: `CLAUDE_CODE_OAUTH_TOKEN` (a stored provider env counts the same as the process env),
 * then `<CLAUDE_CONFIG_DIR or ~/.claude>/.credentials.json`, then on macOS `~/.claude.json`.
 */
export async function loginSource(
  ctx: AuthContext,
  credential?: ApiKeyCredential,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  if (credential?.env?.CLAUDE_CODE_OAUTH_TOKEN || await ctx.env("CLAUDE_CODE_OAUTH_TOKEN")) return "CLAUDE_CODE_OAUTH_TOKEN";
  const directory = (await ctx.env("CLAUDE_CONFIG_DIR")) ?? "~/.claude";
  if (await ctx.fileExists(`${directory}/.credentials.json`)) return "Claude Code login";
  // macOS keeps the login in the Keychain; a Claude Code profile is the visible sign of one.
  if (platform === "darwin" && await ctx.fileExists("~/.claude.json")) return "Claude Code login";
  return undefined;
}

/**
 * Claude subscription login for Pi.
 *
 * Pi stores no Claude credential for the browser route. A long-lived token is the exception:
 * it is Pi's provider-scoped env, the same place Pi keeps any other provider variable.
 * `isSubscription` is not part of Pi's api-key type. Pi does not read it; other tools do.
 */
export function createClaudeCodeLogin(dependencies: ClaudeLoginDependencies = {}): ApiKeyAuth & { isSubscription: true } {
  const platform = dependencies.platform ?? process.platform;
  const env = dependencies.env ?? process.env;
  const account = dependencies.account ?? (signal => accountFromClaude(signal, env));
  const run = dependencies.spawn ?? spawnClaudeLogin;

  return {
    name: "Claude Code login",
    isSubscription: true,
    check: async ({ ctx, credential, signal }) => {
      signal.throwIfAborted();
      const source = await loginSource(ctx, credential, platform);
      return source ? { type: "api_key", source } : undefined;
    },
    resolve: async ({ ctx, credential, signal }) => {
      signal.throwIfAborted();
      const source = await loginSource(ctx, credential, platform);
      if (!source) return undefined;
      // No key. Claude Code holds the secret. On Pi 0.99.2 and 1.2.0 a custom stream is
      // still invoked for `{ auth: {} }`, the model stays available, and `print-api-key`
      // has nothing to print. A placeholder key would be printed.
      return credential?.env ? { auth: {}, source, env: credential.env } : { auth: {}, source };
    },
    login: interaction => signIn(interaction, { env, account, run, executable: dependencies.executable ?? claudeCodeExecutable }),
  };
}

export const claudeCodeLogin: ApiKeyAuth & { isSubscription: true } = createClaudeCodeLogin();

const signedInAs = subscriptionAccount;

function whoLabel(who: SubscriptionAccount): string {
  return who.email ? `${who.email} (${who.plan})` : who.plan;
}

async function signIn(
  interaction: ProviderAuthInteraction,
  hooks: {
    env: NodeJS.ProcessEnv;
    account: (signal: AbortSignal) => Promise<AccountInfo | undefined>;
    run: NonNullable<ClaudeLoginDependencies["spawn"]>;
    executable: () => string;
  },
): Promise<ApiKeyCredential> {
  const signal = interaction.signal;
  throwIfCancelled(signal);
  const current = await namedAccount(hooks.account, signal);
  if (current) {
    const choice = await interaction.prompt({
      type: "select",
      message: `Signed in as ${whoLabel(current)}.`,
      options: [
        { id: "keep", label: "Keep this login" },
        { id: "again", label: "Sign in again" },
      ],
    });
    throwIfCancelled(signal);
    if (choice === "keep") return { type: "api_key" };
    if (choice !== "again") throw new Error(`Unknown login choice: ${choice}`);
  }

  const route = await interaction.prompt({
    type: "select",
    message: "Sign in to Claude",
    options: [
      { id: "claude-code", label: "Sign in with Claude Code", description: "Opens a browser for your Claude subscription" },
      { id: "token", label: "Paste a long-lived token", description: "From claude setup-token, for a machine without a browser" },
    ],
  });
  throwIfCancelled(signal);
  if (route === "token") return pasteToken(interaction);
  if (route !== "claude-code") throw new Error(`Unknown login choice: ${route}`);

  // `--claudeai` is the subscription. `--console` would bill the Anthropic API instead.
  const child = hooks.run(hooks.executable(), ["auth", "login", "--claudeai"], childEnv(hooks.env), signal);
  try {
    await relayLogin(interaction, child);
  } catch (error) {
    child.kill();
    throw error;
  }
  child.kill();
  throwIfCancelled(signal);
  const signedIn = signedInAs(await hooks.account(signal));
  if (!signedIn) throw new Error("Claude Code finished signing in, but it does not report a subscription.");
  interaction.notify({ type: "info", message: `Signed in as ${whoLabel(signedIn)}.` });
  return { type: "api_key" };
}

/** A lookup failure before login must not block the two routes. Abort still does. */
async function namedAccount(
  account: (signal: AbortSignal) => Promise<AccountInfo | undefined>,
  signal: AbortSignal,
): Promise<SubscriptionAccount | undefined> {
  try {
    return signedInAs(await account(signal));
  } catch (error) {
    if (signal.aborted) throw abortError(signal);
    return undefined;
  }
}

async function pasteToken(interaction: ProviderAuthInteraction): Promise<ApiKeyCredential> {
  const token = (await interaction.prompt({
    type: "secret",
    message: "Paste the token from claude setup-token",
  })).trim();
  throwIfCancelled(interaction.signal);
  if (!token) throw new Error("A token is required.");
  return { type: "api_key", env: { CLAUDE_CODE_OAUTH_TOKEN: token } };
}

function childEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(subscriptionEnv(source, packageVersion()))) {
    if (typeof value === "string") env[name] = value;
  }
  return env;
}

/**
 * The binary the Agent SDK actually spawns: its optional platform package, resolved
 * from the SDK itself, not `claude` on `PATH`.
 */
export function claudeCodeExecutable(): string {
  const require = createRequire(import.meta.resolve(SDK_PACKAGE));
  const arch = process.arch;
  const platform = process.platform;
  const extension = platform === "win32" ? ".exe" : "";
  const packages = platform === "android"
    ? [`${SDK_PACKAGE}-linux-${arch}-android`]
    : platform === "linux"
      ? preferMusl()
        ? [`${SDK_PACKAGE}-linux-${arch}-musl`, `${SDK_PACKAGE}-linux-${arch}`]
        : [`${SDK_PACKAGE}-linux-${arch}`, `${SDK_PACKAGE}-linux-${arch}-musl`]
      : [`${SDK_PACKAGE}-${platform}-${arch}`];
  for (const name of packages) {
    try {
      const path = require.resolve(`${name}/claude${extension}`);
      if (existsSync(path)) return path;
    } catch {
      // This optional package is not installed for the current libc or platform.
    }
  }
  throw new Error(`Claude Code binary for ${platform}-${arch} was not found. Reinstall ${SDK_PACKAGE} without --omit=optional.`);
}

function preferMusl(): boolean {
  if (process.platform !== "linux") return false;
  const getReport = process.report?.getReport;
  if (typeof getReport !== "function") return false;
  const report = getReport.call(process.report) as { header?: { glibcVersionRuntime?: string } } | null;
  return report != null && report.header?.glibcVersionRuntime === undefined;
}

async function accountFromClaude(signal: AbortSignal, env: NodeJS.ProcessEnv): Promise<AccountInfo | undefined> {
  throwIfCancelled(signal);
  const visibleLogin = await loginSource({
    env: async name => env[name],
    fileExists: path => fileExists(path),
  });
  if (!visibleLogin) return undefined;
  return queryAccount(signal, env);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(expandHome(path));
    return true;
  } catch {
    return false;
  }
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

/** The SDK's handshake names the account and does not send a prompt. */
async function queryAccount(signal: AbortSignal, env: NodeJS.ProcessEnv): Promise<AccountInfo> {
  throwIfCancelled(signal);
  return probe(
    await loadQuery(),
    { cwd: process.cwd(), env: subscriptionEnv(env, packageVersion()), signal, aborted: () => abortError(signal) },
    async query => (await query.initializationResult()).account,
  );
}
