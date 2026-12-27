import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { JsonAgentSessionEvent, RpcCommand, RpcExtensionUIRequest, RpcResponse, RpcSessionState } from "@earendil-works/pi-coding-agent";

/** A negative RPC acknowledgement proves the command was not accepted. */
export class RpcRejectedError extends Error {}

/**
 * The child is another process and may run another Pi version, so only a packet's type is known.
 * Every other field stays `unknown`: the compiler then rejects code that reads one without checking it.
 */
type Unchecked<T> = T extends { type: infer Type } ? { type: Type } & { [Field in Exclude<keyof T, "type">]?: unknown } : never;
export type Packet = Unchecked<JsonAgentSessionEvent | RpcExtensionUIRequest | RpcResponse | { type: "extension_error"; error?: string }>;

function isPacket(value: unknown): value is Packet {
  return typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";
}

/** Strict LF framing in linear time. Unicode line separators are valid JSON string content. */
export class JsonlDecoder {
  private chunks: string[] = [];
  private pendingBytes = 0;
  constructor(private receive: (value: unknown) => void, private maxBytes = 8 * 1024 * 1024) {}
  push(chunk: string) {
    let start = 0;
    let newline: number;
    while ((newline = chunk.indexOf("\n", start)) >= 0) {
      const segment = chunk.slice(start, newline);
      start = newline + 1;
      const lineBytes = this.pendingBytes + Buffer.byteLength(segment);
      const rawLine = this.chunks.length ? this.chunks.join("") + segment : segment;
      this.chunks = [];
      this.pendingBytes = 0;
      const hasCr = rawLine.endsWith("\r");
      const line = hasCr ? rawLine.slice(0, -1) : rawLine;
      if ((hasCr ? lineBytes - 1 : lineBytes) > this.maxBytes) {
        throw new Error(`JSONL record exceeded ${this.maxBytes} bytes`);
      }
      if (line.trim()) this.receive(JSON.parse(line));
    }
    if (start < chunk.length) {
      const tail = start === 0 ? chunk : chunk.slice(start);
      this.pendingBytes += Buffer.byteLength(tail);
      if (this.pendingBytes > this.maxBytes) {
        this.chunks = [];
        this.pendingBytes = 0;
        throw new Error(`Unterminated JSONL record exceeded ${this.maxBytes} bytes`);
      }
      this.chunks.push(tail);
    }
  }
}

export class RpcChild {
  readonly child: ChildProcessWithoutNullStreams;
  readonly closed: Promise<void>;
  private pending = new Map<string, { resolve: (data: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private sequence = 0;
  private ended = false;
  private stopping?: Promise<void>;
  private killing?: Promise<void>;
  private failure?: Error;
  private inputFailure?: Error;
  private exitReason?: Error;
  constructor(options: {
    executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv;
    event: (packet: Packet) => void; stderr: (text: string) => void;
    exit: (error?: Error) => void;
  }) {
    this.child = spawn(options.executable, options.args, {
      cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    const fail = (error: Error) => {
      this.failure = error;
      this.rejectAll(error);
      this.abandon();
    };
    const decoder = new JsonlDecoder(packet => {
      if (!isPacket(packet)) return;
      if (packet.type === "response" && typeof packet.id === "string") {
        const waiter = this.pending.get(packet.id);
        if (waiter) {
          clearTimeout(waiter.timer);
          this.pending.delete(packet.id);
          if (packet.success) waiter.resolve("data" in packet ? packet.data : undefined);
          else waiter.reject(new RpcRejectedError("error" in packet && typeof packet.error === "string" && packet.error || "RPC command failed"));
        }
      }
      options.event(packet);
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", chunk => {
      try { decoder.push(chunk); } catch (error) { fail(error as Error); }
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", options.stderr);
    this.child.stdin.on("error", error => this.inputFailed(error));
    this.child.on("error", error => fail(error));
    this.closed = new Promise(resolve => {
      this.child.once("close", (code, signal) => {
        this.ended = true;
        const error = this.exitReason = this.failure ?? this.exitError(code, signal);
        this.rejectAll(error ?? new Error("Child exited"));
        options.exit(error);
        resolve();
      });
    });
  }
  /**
   * A failed write usually means the child is already exiting. Stop it, but let
   * close reject pending requests, because only close knows the exit code.
   */
  private inputFailed(error: Error) {
    this.inputFailure ??= error;
    this.abandon();
  }
  /** Stop without waiting. If that fails, the child stays attached until close is observed. */
  private abandon() {
    void this.stop().catch(() => {});
  }
  private exitError(code: number | null, signal: NodeJS.Signals | null): Error | undefined {
    const input = this.inputFailure?.message;
    if (code !== 0) return new Error(`Child exited: code=${code}, signal=${signal}${input ? `; ${input}` : ""}`);
    return input ? new Error(`Child closed its input: ${input}`) : undefined;
  }
  private rejectAll(error: Error) {
    for (const waiter of this.pending.values()) { clearTimeout(waiter.timer); waiter.reject(error); }
    this.pending.clear();
  }
  async state(timeoutMs?: number) {
    return await this.request({ type: "get_state" }, timeoutMs) as RpcSessionState;
  }
  /** After a failed write the child is ending: nothing more is sent, but callers still wait for close to learn why. */
  request(command: RpcCommand, timeoutMs = 30000): Promise<unknown> {
    const dying = this.inputFailure && !this.ended;
    if (!dying && (this.ended || this.stopping || this.killing)) return Promise.reject(new Error("Child is stopped or stopping"));
    const id = `request-${++this.sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC ${command.type} timed out; acceptance may be unknown. Inspect state before retrying.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      if (!dying) this.child.stdin.write(JSON.stringify({ ...command, id }) + "\n", error => { if (error) this.inputFailed(error); });
    });
  }
  /** UI responses have no protocol acknowledgement; this resolves only when transport accepts the write. */
  respond(packet: Record<string, unknown>): Promise<void> {
    if (this.inputFailure && !this.ended) return this.inputLost();
    if (this.ended || this.stopping || this.killing) return Promise.reject(new Error("Child is stopped or stopping"));
    return new Promise((resolve, reject) => {
      this.child.stdin.write(JSON.stringify(packet) + "\n", error => {
        if (!error) { resolve(); return; }
        this.inputFailed(error);
        this.inputLost().catch(reject);
      });
    });
  }
  /** Reject with the reason the child ended. stop() bounds the wait for it. */
  private async inputLost(): Promise<never> {
    await this.stop().catch(() => {});
    throw this.exitReason ?? this.inputFailure ?? new Error("Child exited");
  }
  private signal(signal: NodeJS.Signals, strict = false): Error | undefined {
    if (this.ended) return;
    try {
      if (process.platform !== "win32" && this.child.pid) process.kill(-this.child.pid, signal);
      else if (!this.child.kill(signal) && strict) return new Error(`${signal} was not sent to the child`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") this.failure = error as Error;
      if (strict) return error as Error;
    }
  }
  /** Immediate, bounded SIGKILL confirmed only after observed process close. */
  kill(timeoutMs = 2000): Promise<void> {
    if (this.ended) return Promise.resolve();
    if (this.killing) return this.killing;
    const failure = this.signal("SIGKILL", true);
    if (failure) return Promise.reject(failure);
    let timer: NodeJS.Timeout | undefined;
    const bounded = new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`SIGKILL sent but process close was not confirmed within ${timeoutMs}ms`)), timeoutMs);
      void this.closed.then(resolve, reject);
    });
    this.killing = bounded.finally(() => {
      clearTimeout(timer);
      this.killing = undefined;
    });
    return this.killing;
  }
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    if (this.killing) return this.killing;
    if (this.ended) return Promise.resolve();
    this.stopping = (async () => {
      // Pi's SIGTERM handler runs session_shutdown; bound that grace period.
      this.signal("SIGTERM");
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([this.closed, new Promise<void>((resolve, reject) => {
          timer = setTimeout(() => this.kill().then(resolve, reject), 2000);
        })]);
      } finally { clearTimeout(timer); }
    })().finally(() => { this.stopping = undefined; });
    return this.stopping;
  }
}
