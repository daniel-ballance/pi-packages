import assert from "node:assert/strict";
import { test } from "node:test";
import askUser from "../extensions/ask-user/index.js";

function harness({ hasUI = true, mode = undefined as string | undefined, answers = [] as (string | undefined)[] } = {}) {
  const tools = new Map<string, any>();
  const asked: string[] = [];
  const ui = {
    select: async (title: string, options: string[]) => { asked.push(`${title} [${options.join(" | ")}]`); return answers.shift(); },
    input: async (title: string) => { asked.push(title); return answers.shift(); },
  };
  const ctx = {
    hasUI,
    mode,
    get ui() { if (!hasUI) throw new Error("touched ui without UI"); return ui; },
  };
  askUser({
    registerTool: (tool: any) => tools.set(tool.name, tool),
  } as never);
  const call = (args: unknown, signal?: AbortSignal, overrideCtx = ctx) =>
    tools.get("ask_user").execute("call", args, signal, undefined, overrideCtx);
  return { tools, asked, ctx, call };
}

const text = (result: { content: { text: string }[] }) => result.content.map(part => part.text).join("\n");

test("ask_user asks through the UI, and without one says to apply the stated default", async () => {
  const h = harness({ answers: ["beta", "Other (type an answer)", "gamma", undefined] });
  assert.equal(h.tools.get("ask_user").exposure, "model-only");
  assert.equal(h.tools.get("ask_user").executionMode, "sequential");
  assert.match(text(await h.call({ question: "Which?", options: ["alpha", "beta"] })), /The human chose: beta/);
  assert.match(text(await h.call({ question: "Which?", options: ["alpha"], allowOther: true })), /The human answered: gamma/);
  assert.match(text(await h.call({ question: "Name?", default: "x" })), /dismissed.*apply your default \(x\)/is);

  const headless = harness({ hasUI: false });
  assert.match(text(await headless.call({ question: "Which?", options: ["a"], default: "a" })), /No one can be asked.*apply your default \(a\) and say so/is);
});

test("ask_user distinguishes a literal Other option from a free-text invitation", async () => {
  const label = "Other (type an answer)";
  const h = harness({ answers: [label, label, "custom choice"] });
  assert.equal(text(await h.call({ question: "Which?", options: [label] })), `The human chose: ${label}`);
  assert.deepEqual(h.asked, [`Which? [${label}]`]);
  assert.equal(text(await h.call({ question: "Which?", options: [label], allowOther: true })), "The human answered: custom choice");
  assert.deepEqual(h.asked.slice(1), [`Which? [${label}]`, "Which?"]);
});

test("ask_user never treats an unanswered question without a default as approval", async () => {
  for (const hasUI of [false, true]) {
    const h = harness({ hasUI });
    const answer = text(await h.call({ question: "Which?" }));
    assert.match(answer, /do not treat silence as approval/i);
    assert.match(answer, /take the option that changes least, or stop and say what is needed/i);
  }
});

test("ask_user sends the tool's abort signal to every dialog and propagates cancellation", async () => {
  const h = harness();
  for (const kind of ["select", "input", "other"]) {
    const controller = new AbortController(), seen: string[] = [];
    const dialog = (method: string, opts?: { signal?: AbortSignal }) => {
      assert.equal(opts?.signal, controller.signal);
      seen.push(method);
      if (method === "select" && kind === "other") return "Other (type an answer)";
      controller.abort();
      return undefined;
    };
    const ui = {
      select: async (_title: string, _options: string[], opts?: { signal?: AbortSignal }) => dialog("select", opts),
      input: async (_title: string, _placeholder?: string, opts?: { signal?: AbortSignal }) => dialog("input", opts),
    };
    const args = { question: "Which?", options: kind === "input" ? undefined : ["one"], allowOther: kind === "other", default: "one" };
    await assert.rejects(h.call(args, controller.signal, { ...h.ctx, ui }), { name: "AbortError" });
    assert.deepEqual(seen, kind === "other" ? ["select", "input"] : [kind]);
  }
});
