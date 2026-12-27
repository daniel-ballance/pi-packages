import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { isContextOverflow, type AssistantMessage, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { harness } from "./support/bridge.js";
import { textOf, type FakeClaude } from "./support/claude.js";

const FIRST = "first question", SECOND = "second question", THIRD = "third question";
const SONNET = "claude-sonnet-5-5";

/** How the second request, the one that is cancelled, would end without the cancellation. */
type Ending = "answer" | "api error" | "overflow" | "tool result" | "new settings";

/** Claude Code answering whatever it is asked. An interrupt ends the running turn with an error result. */
function claudeCode(ending: Ending) {
  return async (claude: FakeClaude) => {
    let handled = 0;
    const finish = (uuids: (string | undefined)[], id: string, text: string, stop?: string) => {
      if (claude.interrupts > handled) {
        handled = claude.interrupts;
        claude.result(uuids, { subtype: "error_during_execution", is_error: true, errors: ["aborted"] });
        return;
      }
      claude.text(id, text, { uuids, stop });
      claude.result(uuids);
    };
    for (let turn = 1; ; turn++) {
      const user = await claude.user();
      handled = claude.interrupts; // An interrupt with no turn running does nothing.
      const uuids = [user.uuid], asked = textOf(user), id = `msg_${turn}`;
      if (asked.includes(THIRD)) finish(uuids, id, "ready");
      else if (asked.includes(SECOND) && ending === "api error") claude.apiError("API failure", "server_error", uuids);
      else if (asked.includes(SECOND) && ending === "overflow") finish(uuids, id, "too long", "model_context_window_exceeded");
      else if (ending === "tool result" && turn === 1) {
        claude.toolUse(id, [{ id: "toolu_1", name: "mcp__pi__read", input: { path: "a" } }], uuids);
        await claude.call("toolu_1", "read", { path: "a" });
        if (claude.received.length > 1) uuids.push((await claude.user()).uuid);
        finish(uuids, `${id}_after`, uuids.length > 1 ? "ready" : "answered");
      } else finish(uuids, id, "answered");
    }
  };
}

function outcomeOf(message: AssistantMessage) {
  return { stopReason: message.stopReason, errorMessage: message.errorMessage, overflow: isContextOverflow(message), text: message.content };
}

/** Cancel the second of three requests `ticks` microtasks after its provider frame number `frame`. */
async function cancelled(t: TestContext, ending: Ending, frame: number, ticks: number) {
  const h = harness(t, claudeCode(ending), claudeCode(ending), claudeCode(ending));
  h.user(FIRST);
  const first = await h.ask();
  if (ending === "tool result") h.answer(first.message, { toolu_1: "contents" });
  else h.user(SECOND);

  const controller = new AbortController();
  let fired = false, over = false, frames = 0;
  const countdown = (left: number): void => {
    if (over) return;
    if (left > 0) queueMicrotask(() => countdown(left - 1));
    else { fired = true; controller.abort(); }
  };
  const options: SimpleStreamOptions = {
    signal: controller.signal,
    onProviderStreamEvent() { if (++frames === frame) countdown(ticks); },
    ...(ending === "new settings" ? { reasoning: "low" as const } : {}),
  };
  const model = ending === "new settings" ? SONNET : undefined;
  const asking = h.ask(options, model);
  if (frame === 0) countdown(ticks);
  const second = await asking;
  over = true;
  const interrupts = h.spawned.reduce((sum, claude) => sum + claude.interrupts, 0);

  h.user(THIRD);
  const third = await h.ask({}, model);
  const claude = h.spawned.at(-1);
  assert.ok(claude);
  const received = claude.received.map(textOf).join("\n");
  return {
    fired, frames, interrupts, second: outcomeOf(second.message), third: third.text, open: h.subscription.openSessions,
    model: claude.switched.at(-1) ?? claude.options.model,
    repeated: [FIRST, SECOND, THIRD].filter(text => received.split(text).length > 2),
    lost: [FIRST, ...(ending === "tool result" ? [] : [SECOND]), THIRD].filter(text => !received.includes(text)),
  };
}

const ABORTED = { stopReason: "aborted", errorMessage: "Request was aborted", overflow: false };

for (const ending of ["answer", "api error", "overflow", "tool result", "new settings"] as const) {
  test(`cancelling at any step gives the cancellation or the full ${ending}, and the next request works`, async t => {
    const whole = await cancelled(t, ending, -1, 0);
    assert.equal(whole.fired, false);
    const problems: string[] = [];
    let cancellations = 0, completions = 0;
    for (let frame = 0; frame <= whole.frames; frame++) {
      for (let ticks = 0; ; ticks++) {
        const run = await cancelled(t, ending, frame, ticks);
        if (!run.fired) break; // The request ended first, so later ticks are the same.
        const { text, ...ended } = run.second;
        const stopped = isDeepStrictEqual(ended, ABORTED);
        if (stopped) cancellations++;
        else completions++;
        const problem = !stopped && !isDeepStrictEqual(run.second, whole.second) ? `ended as neither: ${JSON.stringify(run.second)}`
          : !stopped && run.interrupts ? "interrupted a request that had finished"
          : run.third !== "ready" ? `the next request answered "${run.third}"`
          : run.repeated.length || run.lost.length ? `the next request repeated [${run.repeated}] and lost [${run.lost}]`
          : run.model !== whole.model ? `the next request ran on ${run.model}`
          : run.open !== 1 ? `${run.open} sessions are open` : undefined;
        if (problem) problems.push(`frame ${frame}, tick ${ticks}: ${problem}`);
      }
    }
    assert.deepEqual(problems, [], "A cancelled turn must report the cancellation or its own full result, never a mix, and leave one usable session (session.ts, session-turn.ts)");
    assert.ok(cancellations > 0 && completions > 0, `the sweep saw ${cancellations} cancellations and ${completions} full results; it needs both`);
  });
}
