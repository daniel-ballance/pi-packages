import { claudeCodeExecutable } from "./executable.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type {
  AccountInfo,
  EffortLevel,
  Options,
  SDKControlGetContextUsageResponse,
  SDKControlInitializeResponse,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

/** The part of an Agent SDK query this package drives. */
export interface AgentQuery extends AsyncIterable<SDKMessage> {
  initializationResult(): Promise<SDKControlInitializeResponse>;
  interrupt(): Promise<unknown>;
  applyFlagSettings(settings: { effortLevel?: EffortLevel | null }): Promise<void>;
  setModel(model?: string): Promise<void>;
  getContextUsage(options?: { detail?: "summary" | "full" }): Promise<SDKControlGetContextUsageResponse>;
  /** The data behind Claude Code's `/usage`. Anthropic marks it unstable, so it may be missing. */
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?(options?: { skipBehaviors?: boolean }): Promise<unknown>;
  close(): void;
}

/** The Agent SDK's `query()`, narrowed to streaming input. Tests substitute a scripted one. */
export type QueryFunction = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => AgentQuery;

function manifestVersion(url: URL): string {
  const manifest: unknown = JSON.parse(readFileSync(url, "utf8"));
  if (typeof manifest !== "object" || manifest === null || !("version" in manifest) || typeof manifest.version !== "string") {
    throw new Error(`No version in ${url.pathname}`);
  }
  return manifest.version;
}

let version: string | undefined;

/** This package's version, reported to Anthropic as the calling app. */
export function packageVersion(): string {
  version ??= manifestVersion(new URL("../../../package.json", import.meta.url));
  return version;
}

/**
 * The installed Agent SDK's version, read from its manifest without loading the SDK. The SDK
 * does not export `./package.json`, so the manifest is the one beside its entry point.
 */
export function installedSdkVersion(): string {
  return manifestVersion(new URL("package.json", import.meta.resolve("@anthropic-ai/claude-agent-sdk")));
}

let loaded: Promise<QueryFunction> | undefined;

/** Load the SDK on first use, so starting Pi does not pay for a provider that may go unused. */
export function loadQuery(): Promise<QueryFunction> {
  loaded ??= import("@anthropic-ai/claude-agent-sdk").then(sdk => ({ prompt, options }) =>
    sdk.query({ prompt, options: { ...options, pathToClaudeCodeExecutable: claudeCodeExecutable() } }));
  return loaded;
}

/**
 * Variables that would move Claude Code off the claude.ai login and onto an API key,
 * a gateway or a cloud provider, all of which bill per token.
 */
const API_ROUTING = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
];

/**
 * Variables a running Claude Code session sets for its own children. When Pi is started
 * from inside one, they describe that session, not the process this package starts.
 */
const PARENT_SESSION = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
];

export const SIGN_IN = "Run `claude auth login`, sign in with your Claude account, then try again.";

export interface SubscriptionAccount {
  email?: string;
  plan: string;
}

/** A first-party claude.ai subscription the SDK named. Managed gateways, cloud providers and API keys are not one. */
export function subscriptionAccount(account: AccountInfo | undefined): SubscriptionAccount | undefined {
  if (!account) return undefined;
  if (account.apiProvider && account.apiProvider !== "firstParty") return undefined;
  if (account.apiKeySource && account.apiKeySource !== "none") return undefined;
  const plan = account.subscriptionType?.trim();
  if (!plan) return undefined;
  const email = account.email?.trim();
  return { email: email || undefined, plan };
}

export function describeNonSubscription(account: AccountInfo | undefined): string {
  if (!account) return "";
  if (account.apiProvider && account.apiProvider !== "firstParty") return ` (it is using ${account.apiProvider})`;
  if (account.apiKeySource && account.apiKeySource !== "none") return ` (it is using an API key from ${account.apiKeySource})`;
  return "";
}

/** Verify the SDK handshake reported a first-party Claude subscription before sending any billable prompt. */
export function requireSubscriptionAccount(account: AccountInfo | undefined): SubscriptionAccount {
  const verified = subscriptionAccount(account);
  if (!verified) {
    throw new Error(`Claude Code is not signed in with a Claude subscription${describeNonSubscription(account)}. ${SIGN_IN}`);
  }
  return verified;
}

/**
 * Digest of the credential-selecting environment variables, without keeping secret values in memory.
 * Used to isolate pooled sessions when a token or Claude config directory changes.
 */
export function credentialScopeKey(env: Record<string, string | undefined>): string {
  return createHash("sha256")
    .update(JSON.stringify([env.CLAUDE_CODE_OAUTH_TOKEN ?? null, env.CLAUDE_CONFIG_DIR ?? null]))
    .digest("hex")
    .slice(0, 24);
}

/** Format a structured SDK startup failure (SDK 0.3.337+), or undefined when absent. */
export function formatStartupFailure(result: SDKResultMessage): string | undefined {
  const reason = "startup_failure_reason" in result && typeof result.startup_failure_reason === "string"
    ? result.startup_failure_reason : undefined;
  if (!reason) return undefined;
  const details = result.subtype === "success" ? result.result : result.errors.join("; ");
  const parts = [`Claude Code failed to start (${reason})${details ? `: ${details}` : "."}`];
  const invalid = "invalid_config_file" in result && typeof result.invalid_config_file === "object" && result.invalid_config_file !== null
    ? result.invalid_config_file as { path?: unknown; is_global?: unknown; backup_searched?: unknown; backup_path?: unknown }
    : undefined;
  if (typeof invalid?.path === "string" && invalid.path) {
    const backup = typeof invalid.backup_path === "string" && invalid.backup_path
      ? ` (backup: ${invalid.backup_path})`
      : invalid.backup_searched === true ? " (no backup found)" : "";
    parts.push(`Invalid ${invalid.is_global === true ? "global " : ""}config file: ${invalid.path}${backup}.`);
  }
  return parts.join(" ");
}

/**
 * Environment for the Claude Code process: the caller's, then the provider-scoped values Pi
 * resolved for the request, minus per-token API routing and another session's identity.
 */
export function subscriptionEnv(
  source: NodeJS.ProcessEnv, version: string, scoped: Record<string, string> = {},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...source, ...scoped };
  for (const name of [...API_ROUTING, ...PARENT_SESSION]) delete env[name];
  env.CLAUDE_AGENT_SDK_CLIENT_APP = `pi-claude-subscription/${version}`;
  return env;
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>(settle => { resolve = settle; });
  return { promise, resolve };
}

/** A cancellation that can happen before the caller starts racing its operation. */
export function cancellation() {
  let reject: (reason: Error) => void = () => {};
  const promise = new Promise<never>((_, fail) => { reject = fail; });
  promise.catch(() => {});
  return { promise, reject };
}

/** User turns for a running query: pushed whenever Pi has input, read by the SDK as they arrive. */
export class Inbox implements AsyncIterable<SDKUserMessage> {
  private readonly queue: SDKUserMessage[] = [];
  private wake: Deferred<void> | undefined;
  private ended = false;

  push(message: SDKUserMessage): void {
    this.queue.push(message);
    this.wake?.resolve();
  }

  end(): void {
    this.ended = true;
    this.wake?.resolve();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage, void> {
    for (;;) {
      const next = this.queue.shift();
      if (next) yield next;
      else if (this.ended) return;
      else {
        this.wake = deferred<void>();
        await this.wake.promise;
      }
    }
  }
}

export interface ProbeOptions {
  cwd: string;
  env: Record<string, string | undefined>;
  signal?: AbortSignal;
  /** The error a cancelled probe rejects with. */
  aborted?(): Error;
}

/**
 * Start Claude Code with no tools and none of its configuration, ask it questions over the
 * control channel without sending a prompt, and close it.
 */
export async function probe<T>(start: QueryFunction, options: ProbeOptions, use: (query: AgentQuery) => Promise<T>): Promise<T> {
  const { signal, aborted = () => new Error("Request was aborted") } = options;
  if (signal?.aborted) throw aborted();
  const inbox = new Inbox();
  const query = start({
    prompt: inbox,
    options: {
      cwd: options.cwd,
      env: options.env,
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      stderr: () => {},
    },
  });
  const stopped = cancellation();
  const stop = (): void => {
    query.close();
    stopped.reject(aborted());
  };
  signal?.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([stopped.promise, use(query)]);
  } finally {
    signal?.removeEventListener("abort", stop);
    inbox.end();
    query.close();
  }
}
