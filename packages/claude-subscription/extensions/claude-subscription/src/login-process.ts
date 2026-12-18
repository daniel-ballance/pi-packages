import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { ProviderAuthInteraction } from "@earendil-works/pi-ai";

/**
 * A Claude Code process started for `claude auth login`.
 * `output` is stdout. Cancelling must make `kill` end the process and `output`.
 */
export interface ClaudeLoginProcess {
  output: AsyncIterable<string>;
  write(text: string): void;
  kill(): void;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stderr(): string;
}

/**
 * Pi treats a rejection whose message is exactly "Login cancelled" as the user backing out.
 * A bare `abort()` carries a DOMException instead, which the dialog would show as a failure.
 */
export function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error && signal.reason.name !== "AbortError") return signal.reason;
  return new Error("Login cancelled");
}

export function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw abortError(signal);
}

/**
 * Relay one `claude auth login` subprocess to Pi's auth interaction.
 *
 * The login binary is not a terminal. It prints the URL, then `Paste code here if prompted >`
 * with no newline, and waits. A browser that reaches its localhost callback can finish first;
 * exiting cancels a paste prompt that lost the race, and the process exiting or the dialog
 * closing aborts the paste prompt on purpose. Output is drained first because the prompt is
 * started from that output, and judging exit before draining would drop the URL or pasted code.
 */
export async function relayLogin(interaction: ProviderAuthInteraction, child: ClaudeLoginProcess): Promise<void> {
  const signal = interaction.signal;
  throwIfCancelled(signal);
  const onAbort = (): void => child.kill();
  signal.addEventListener("abort", onAbort);
  const promptSignal = new AbortController();
  const stopPrompt = (): void => promptSignal.abort();
  signal.addEventListener("abort", stopPrompt);

  let codeFailure: unknown;
  let codeTask: Promise<void> = Promise.resolve();
  const outputTask = readLoginOutput(interaction, child, promptSignal, task => {
    codeTask = task.then(() => undefined, (error: unknown) => {
      if (signal.aborted || promptSignal.signal.aborted) return;
      codeFailure = error;
      child.kill();
    });
  });
  const exitTask = child.exited.then(result => {
    stopPrompt();
    return result;
  });

  try {
    await outputTask;
    await codeTask;
    const result = await exitTask;
    if (signal.aborted) throw abortError(signal);
    if (codeFailure) throw codeFailure;
    if (result.signal !== null || result.code !== 0) throw exitError(result, child.stderr());
  } finally {
    stopPrompt();
    signal.removeEventListener("abort", onAbort);
    signal.removeEventListener("abort", stopPrompt);
  }
}

async function readLoginOutput(
  interaction: ProviderAuthInteraction,
  child: ClaudeLoginProcess,
  promptSignal: AbortController,
  onCode: (task: Promise<void>) => void,
): Promise<void> {
  let pending = "";
  let announced = false;
  let opened = false;
  let pasting = false;
  const scan = (complete: boolean): void => {
    if (interaction.signal.aborted) return;
    if (!opened && pending.includes("Opening browser")) {
      opened = true;
      interaction.notify({ type: "progress", message: "Opening a browser to sign in with Claude." });
    }
    if (!announced) {
      const url = firstUrl(pending, complete);
      if (url) {
        announced = true;
        interaction.notify({
          type: "auth_url",
          url,
          instructions: "If the browser did not open, use this page and paste the code it shows.",
        });
      }
    }
    if (!pasting && pending.includes("Paste code here if prompted")) {
      pasting = true;
      onCode(acceptCode(interaction, child, promptSignal));
    }
  };
  for await (const chunk of child.output) {
    if (interaction.signal.aborted) return;
    pending = visible(pending + chunk).slice(-64_000);
    scan(false);
  }
  scan(true);
}

async function acceptCode(
  interaction: ProviderAuthInteraction,
  child: ClaudeLoginProcess,
  promptSignal: AbortController,
): Promise<void> {
  if (interaction.signal.aborted || promptSignal.signal.aborted) return;
  const entered = await interaction.prompt({
    type: "manual_code",
    message: "Paste code here if prompted",
    signal: promptSignal.signal,
  }).then(code => code, (error: unknown) => {
    if (interaction.signal.aborted || promptSignal.signal.aborted) return undefined;
    throw error;
  });
  if (entered === undefined || interaction.signal.aborted || promptSignal.signal.aborted) return;
  const code = entered.trim();
  if (!code) throw new Error("A code is required.");
  child.write(`${code}\n`);
}

function exitError(result: { code: number | null; signal: NodeJS.Signals | null }, stderr: string): Error {
  const why = result.signal ? `signal ${result.signal}` : `exit ${result.code ?? "unknown"}`;
  const detail = stderr.trim().slice(0, 500);
  return new Error(detail ? `Claude Code login failed (${why}): ${detail}` : `Claude Code login failed (${why}).`);
}

/** Drop ANSI colour. A terminal hyperlink is its target, not the target plus the visible copy. */
function visible(text: string): string {
  return text
    .replace(/\u001b\]8;;([^\u0007\u001b]*)(?:\u0007|\u001b\\)(.*?)\u001b\]8;;(?:\u0007|\u001b\\)/gs, "$1")
    .replace(/\u001b\]8;;([^\u0007\u001b]*)(?:\u0007|\u001b\\)/g, "$1")
    .replace(/\u001b\[[0-9;]*m/g, "");
}

/**
 * Extract the first HTTPS URL from login output.
 * A URL that runs off the end of the buffer may still be arriving in the next chunk,
 * so it is withheld until whitespace follows or `complete` signals EOF.
 */
function firstUrl(text: string, complete: boolean): string | undefined {
  const visit = /visit:\s*(https:\/\/\S+)/.exec(text);
  const match = visit ?? /https:\/\/\S+/.exec(text);
  if (!match) return undefined;
  const url = match[1] ?? match[0];
  const end = match.index + match[0].length;
  if (!complete && end >= text.length) return undefined;
  return url.replace(/[.,)>\]]+$/, "");
}

/** Signal the child's process group when detached, ignoring a process that is already gone. */
function signalProcessGroup(child: ChildProcessWithoutNullStreams, sig: NodeJS.Signals, fallbackToChild: boolean): void {
  const pid = child.pid;
  if (pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-pid, sig);
    } catch {
      if (fallbackToChild) child.kill(sig);
    }
  } else {
    child.kill(sig);
  }
}

/**
 * Spawn `claude auth login` in its own process group on POSIX so cancelling also stops
 * any browser opener it spawns.
 */
export function spawnClaudeLogin(
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  _signal: AbortSignal,
): ClaudeLoginProcess {
  const child = spawn(executable, [...args], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  let stderr = "";
  const output = stdoutOf(child);
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-4_000);
  });
  child.stdin.on("error", () => {});
  let settled = false;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    const finish = (code: number | null, exitSignal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      resolve({ code, signal: exitSignal });
    };
    child.once("error", error => {
      stderr = stderr || error.message;
      finish(1, null);
    });
    child.once("close", (code, exitSignal) => finish(code, exitSignal));
  });
  return {
    output,
    stderr: () => stderr,
    write(text) { child.stdin.write(text); },
    kill() {
      if (settled || child.exitCode !== null || child.signalCode !== null) return;
      signalProcessGroup(child, "SIGTERM", true);
      const timer = setTimeout(() => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        signalProcessGroup(child, "SIGKILL", false);
      }, 1_000);
      timer.unref();
    },
    exited,
  };
}

/** stdout chunks, ended when the process closes or fails to start. */
function stdoutOf(child: ChildProcessWithoutNullStreams): AsyncIterable<string> {
  const chunks: string[] = [];
  const waiting: Array<(result: IteratorResult<string>) => void> = [];
  let ended = false;
  const push = (text: string): void => {
    if (!text) return;
    const waiter = waiting.shift();
    if (waiter) waiter({ value: text, done: false });
    else chunks.push(text);
  };
  const end = (): void => {
    if (ended) return;
    ended = true;
    for (const waiter of waiting.splice(0)) waiter({ value: undefined, done: true });
  };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", push);
  child.once("close", end);
  child.once("error", end);
  return {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const queued = chunks.shift();
        if (queued !== undefined) {
          yield queued;
          continue;
        }
        if (ended) return;
        const next = await new Promise<IteratorResult<string>>(resolve => waiting.push(resolve));
        if (next.done) return;
        yield next.value;
      }
    },
  };
}
