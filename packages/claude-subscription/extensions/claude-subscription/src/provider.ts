import { randomUUID } from "node:crypto";
import type { AccountInfo, ModelUsage, SDKRateLimitInfo, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  createAssistantMessageEventStream,
  lazyStream,
  type Api,
  type AssistantMessageEventStream,
  type Model,
  type Provider,
  type RefreshModelsContext,
  type SimpleStreamOptions,
  type StreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { refreshSubscriptionModels } from "./catalog.js";
import { claudeCodeLogin } from "./login.js";
import { API_ID, PROVIDER_ID, PROVIDER_NAME, baselineModels, thinkingFor, type SubscriptionModel, type Thinking } from "./models.js";
import { SessionPool } from "./pool.js";
import { lookupResume, type SessionReader, type SessionStore } from "./resume.js";
import { credentialScopeKey, loadQuery, probe, subscriptionEnv, type AgentQuery, type QueryFunction } from "./sdk.js";
import { AgentSession, type SessionHost } from "./session.js";
import { applyTurnSpend, usageTotals, type FastModeStatus, type Spend } from "./spend.js";
import { readTranscript, type Entry, type Transcript } from "./transcript.js";

export type { Spend } from "./spend.js";

export interface SubscriptionOptions {
  /** Package version, reported to Anthropic as the calling app. */
  version: string;
  /** Installed Agent SDK version. A catalog another version reported is fetched again. */
  sdkVersion?: string;
  /** Substitute for the Agent SDK's `query()`. */
  query?: QueryFunction;
  env?: NodeJS.ProcessEnv;
  cwd?: () => string;
  /**
   * Keep conversations on disk in Claude Code and continue them after a restart: where the
   * records of what each kept session holds are filed, and how Claude Code's own copy is read.
   */
  resume?: { store: SessionStore; read(): Promise<SessionReader> };
  /** Names of every tool Pi has registered, including ones not active now. */
  knownTools?(): readonly string[];
  /** Called whenever Claude Code reports a plan rate-limit event. */
  onRateLimit?(info: SDKRateLimitInfo): void;
}

interface SessionBinding {
  session: AgentSession | undefined;
  /** Claude Code reports totals for the whole process; this is what earlier turns already counted. */
  counted: Record<string, ModelUsage> | undefined;
}

type ResumeOption = NonNullable<SubscriptionOptions["resume"]>;

/** The provider and the Claude Code sessions behind it. */
export class ClaudeSubscription {
  readonly provider: Provider<typeof API_ID>;
  account: AccountInfo | undefined;
  rateLimit: SDKRateLimitInfo | undefined;
  /** Fast mode as Claude Code last reported it, with the reason when it is unavailable. */
  fastMode: FastModeStatus | undefined;
  readonly spend: Spend = { costUsd: 0, turns: 0, models: {} };
  private readonly baseline = baselineModels();
  private models: readonly SubscriptionModel[] = this.baseline.map(model => ({ ...model }));
  private readonly pool = new SessionPool();
  /** Totals already counted for Claude Code sessions run outside the pool, by session id. */
  private readonly runs = new Map<string, Record<string, ModelUsage>>();

  constructor(private readonly options: SubscriptionOptions) {
    this.provider = {
      id: PROVIDER_ID,
      name: PROVIDER_NAME,
      auth: { apiKey: claudeCodeLogin },
      getModels: () => this.models,
      refreshModels: context => this.refreshModels(context),
      // No option here is specific to this API; a typed stream runs at the model's default thinking.
      stream: (model, context, request) => this.stream(model, context, request, {}),
      streamSimple: (model, context, request) => this.stream(model, context, request, request ?? {}),
    };
  }

  get openSessions(): number {
    return this.pool.size;
  }

  private get query(): Promise<QueryFunction> {
    return this.options.query ? Promise.resolve(this.options.query) : loadQuery();
  }

  private env(scoped?: Record<string, string>): Record<string, string | undefined> {
    return subscriptionEnv(this.options.env ?? process.env, this.options.version, scoped);
  }

  private stream(
    model: Model<Api>, context: TranscriptContext, request: StreamOptions | undefined,
    simple: Pick<SimpleStreamOptions, "reasoning" | "thinkingBudgets" | "toolChoice">,
  ): AssistantMessageEventStream {
    const transcript = readTranscript(context, simple.toolChoice !== "none");
    const thinking = thinkingFor(model, simple);
    const cwd = this.options.cwd?.() ?? process.cwd();
    const env = this.env(request?.env);
    const scopeKey = `${credentialScopeKey(env)}:${cwd}:${request?.sessionId ?? ""}`;
    const continuing = this.pool.findContinuing(transcript, thinking, scopeKey);
    if (continuing) return continuing.session.respond(model, transcript, continuing.fresh, false, thinking, request);
    const { epoch } = this.pool;
    return lazyStream(model, () => this.openStream(model, transcript, thinking, cwd, env, request, epoch));
  }

  private cancelledStream(
    model: Model<Api>, request: StreamOptions | undefined, epoch: number,
  ): AssistantMessageEventStream | undefined {
    if (request?.signal?.aborted) return ended(model, "aborted", "Request was aborted");
    if (epoch !== this.pool.epoch) return ended(model, "error", "The Pi session ended before this request started.");
    return undefined;
  }

  /**
   * Build the host callbacks for a session. Totals are saved alongside each resume record so
   * a later process that resumes the session counts on from them.
   */
  private createSessionHost(
    query: QueryFunction,
    env: Record<string, string | undefined>,
    cwd: string,
    request: StreamOptions | undefined,
    resume: ResumeOption | undefined,
    binding: SessionBinding,
  ): SessionHost {
    return {
      query,
      env,
      cwd,
      sessionScope: request?.sessionId,
      onAccount: account => {
        this.account = account;
      },
      onRateLimit: info => {
        this.noteRateLimit(info);
      },
      onResult: result => {
        this.count(result, binding.counted);
        binding.counted = result.modelUsage ?? binding.counted ?? {};
      },
      knownTools: this.options.knownTools,
      onSettled: () => {
        const record = binding.session?.record;
        if (record) void resume?.store.save({ ...record, totals: binding.counted });
        this.pool.sweep();
      },
    };
  }

  /**
   * Look up and start a persisted Claude Code session matching a prefix of `transcript`.
   * The resumed session enters the pool immediately so closing Pi closes it and aborts do not
   * wait on startup; if Claude Code refuses a session it no longer has, it is dropped so the
   * caller starts over from Pi's transcript.
   */
  private async tryResumeSession(
    kept: ResumeOption,
    host: SessionHost,
    model: Model<Api>,
    transcript: Transcript,
    thinking: Thinking,
    cwd: string,
    request: StreamOptions | undefined,
    epoch: number,
  ): Promise<{ cancelled: AssistantMessageEventStream } | { session: AgentSession; fresh: readonly Entry[]; totals: unknown } | undefined> {
    const found = await this.resumable(kept, transcript, thinking, cwd);
    const afterLookup = this.cancelledStream(model, request, epoch);
    if (afterLookup) return { cancelled: afterLookup };
    if (!found) return undefined;
    const resumed = new AgentSession(host, model, transcript, thinking, { sessionId: found.record.sessionId, absorbed: found.record.keys });
    this.pool.add(resumed);
    const started = await this.pool.untilStarted(resumed, request?.signal);
    const afterStart = this.cancelledStream(model, request, epoch);
    if (afterStart) {
      this.pool.drop(resumed);
      return { cancelled: afterStart };
    }
    if (!started) {
      this.pool.drop(resumed);
      return undefined;
    }
    return { session: resumed, fresh: found.fresh, totals: found.record.totals };
  }

  /**
   * Load the SDK, resume or start a session, and begin streaming. Nothing is started if the
   * request or Pi session ends during setup. One-off requests without tools are not kept on
   * disk, and `respond` starts before `sweep` so an answering session is never evicted.
   */
  private async openStream(
    model: Model<Api>,
    transcript: Transcript,
    thinking: Thinking,
    cwd: string,
    env: Record<string, string | undefined>,
    request: StreamOptions | undefined,
    epoch: number,
  ): Promise<AssistantMessageEventStream> {
    const query = await this.query;
    const beforeStart = this.cancelledStream(model, request, epoch);
    if (beforeStart) return beforeStart;
    const { resume } = this.options;
    const binding: SessionBinding = { session: undefined, counted: {} };
    const host = this.createSessionHost(query, env, cwd, request, resume, binding);
    const kept = resume && transcript.tools.length > 0 ? resume : undefined;
    let fresh: readonly Entry[] = transcript.entries;
    if (kept) {
      const resumed = await this.tryResumeSession(kept, host, model, transcript, thinking, cwd, request, epoch);
      if (resumed && "cancelled" in resumed) return resumed.cancelled;
      if (resumed) {
        binding.session = resumed.session;
        fresh = resumed.fresh;
        binding.counted = usageTotals(resumed.totals);
      }
    }
    const seed = binding.session === undefined;
    const session = binding.session ?? new AgentSession(host, model, transcript, thinking, kept ? { sessionId: randomUUID() } : undefined);
    binding.session = session;
    this.pool.add(session);
    const stream = session.respond(model, transcript, fresh, seed, thinking, request);
    this.pool.sweep();
    this.pool.ensureSweeper();
    return stream;
  }

  /** A session Claude Code kept that holds exactly the start of this transcript, checked against its own copy. */
  private async resumable(
    resume: ResumeOption, transcript: Transcript, thinking: Thinking, cwd: string,
  ): Promise<{ record: { sessionId: string; keys: string[]; totals?: unknown }; fresh: Entry[] } | undefined> {
    try {
      return await lookupResume(resume.store, transcript, thinking, cwd, await resume.read());
    } catch {
      return undefined;
    }
  }

  /**
   * Count a turn of a Claude Code process this provider did not start itself: a delegated
   * task or a web tool. A resumed session reports totals since it began, so they are
   * differenced by session.
   */
  countRun(result: SDKResultMessage): void {
    const before = this.runs.get(result.session_id) ?? {};
    this.count(result, before);
    this.runs.set(result.session_id, result.modelUsage ?? before);
  }

  /** Take a plan-limit notice from any Claude Code process. */
  noteRateLimit(info: SDKRateLimitInfo): void {
    this.rateLimit = info;
    this.options.onRateLimit?.(info);
  }

  private count(result: SDKResultMessage, counted: Record<string, ModelUsage> | undefined): void {
    const fastMode = applyTurnSpend(this.spend, this.models, result, counted);
    if (fastMode) this.fastMode = fastMode;
  }

  closeSessions(): void {
    this.pool.closeAll();
  }

  /** Start Claude Code without sending a prompt; its handshake names the account and models. */
  private async handshake<T>(
    signal: AbortSignal | undefined,
    use: (query: AgentQuery) => Promise<T>,
    scoped?: Record<string, string>,
    cwd?: string,
  ): Promise<T> {
    return probe(await this.query, { cwd: cwd ?? this.options.cwd?.() ?? process.cwd(), env: this.env(scoped), signal }, use);
  }

  /**
   * The signed-in account and the data behind Claude Code's `/usage` (plan windows, extra usage,
   * per-model limits), both from one process. The plan is undefined when Claude Code cannot say:
   * that call is unstable upstream and never fails a caller.
   */
  async status(signal?: AbortSignal, scoped?: Record<string, string>, cwd?: string): Promise<{ account: AccountInfo; plan: unknown }> {
    return this.handshake(signal, async query => {
      const { account } = await query.initializationResult();
      this.account = account;
      try {
        return { account, plan: await query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?.({ skipBehaviors: true }) };
      } catch {
        return { account, plan: undefined };
      }
    }, scoped, cwd);
  }

  private refreshModels(context: RefreshModelsContext): Promise<void> {
    return refreshSubscriptionModels(context, {
      baseline: this.baseline,
      sdkVersion: this.options.sdkVersion,
      setModels: models => { this.models = models; },
      setAccount: account => { this.account = account; },
      handshake: (signal, use, scoped) => this.handshake(signal, use, scoped),
    });
  }
}

/** A response that ended before any Claude Code process was involved. */
function ended(model: Model<Api>, reason: "aborted" | "error", errorMessage: string): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const error = {
    role: "assistant" as const, content: [], api: model.api, provider: model.provider, model: model.id,
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: reason, errorMessage, timestamp: Date.now(),
  };
  stream.push({ type: "error", reason, error });
  stream.end();
  return stream;
}
