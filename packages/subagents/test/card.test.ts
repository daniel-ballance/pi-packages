import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { cardLines, cardsFromDetails, paint, STATES, type AgentCard } from "../extensions/subagents/src/card.js";

const summary = (item: Record<string, unknown>): AgentCard => cardsFromDetails([{ id: "child", name: "Child", ...item }], "summary")[0];
const read = (item: Record<string, unknown>): AgentCard => cardsFromDetails([{ id: "child", name: "Child", ...item }], "read")[0];

test("one precedence decides the state: failure, then lifecycle, then review", () => {
  const cases: [Record<string, unknown>, keyof typeof STATES][] = [
    [{ status: "failed" }, "failed"],
    [{ status: "working", error: "boom" }, "failed"],
    [{ status: "waiting_input", error: "boom" }, "failed"],
    [{ status: "waiting_input", unread: 1 }, "waiting"],
    [{ status: "starting" }, "starting"],
    [{ status: "working", unread: 1 }, "working"],
    [{ status: "idle", unread: 1, resultReview: { status: "reviewed" } }, "unread"],
    [{ status: "idle", resultReview: { status: "reviewed" } }, "reviewed"],
    [{ status: "idle" }, "stopped"],
    [{ status: "idle", aborted: true }, "stopped"],
    [{ status: "stopping" }, "stopped"],
    [{ status: "stopped", unread: 1 }, "unread"],
    [{ status: "stopped", resultReview: { status: "reviewed" } }, "stopped"],
  ];
  for (const [facts, state] of cases) assert.equal(summary(facts).state, state, JSON.stringify(facts));
  assert.deepEqual(cardsFromDetails([{ status: "exploded" }, { name: "no status" }, null, "text"], "summary"), []);
});

test("each record shape has its own review rule", () => {
  assert.equal(summary({ status: "idle", unread: 2, resultReview: { status: "reviewed" } }).review, "unread", "summary: reports after the review");
  assert.equal(summary({ status: "idle", unread: 0, resultReview: { status: "unreviewed" } }).review, "unread");
  assert.equal(summary({ status: "idle", resultReview: { status: "reviewed" } }).review, "reviewed");
  assert.equal(summary({ status: "idle", unread: 0 }).review, "none");

  assert.equal(read({ status: "idle", hasMore: true, resultReview: { status: "reviewed" } }).review, "reviewed", "read: the result is reviewed independently of later updates");
  assert.equal(read({ status: "idle", resultReview: { status: "unreviewed" } }).review, "unread", "read: a shortened result stays unreviewed");
  assert.equal(read({ status: "idle", unread: 3 }).review, "none");
});

test("badges drop the provider and variant noise but keep the size", () => {
  for (const [full, short] of [
    ["claude/claude-opus-5-5", "opus-5-5"],
    ["xai/grok-4.7", "grok-4.7"],
    ["openai-codex/gpt-6-luna", "gpt-6-luna"],
    ["halogen/qwen3.8-flash-next-w4b", "qwen3.8-flash"],
    ["ollama/llama-3.1-70b", "llama-3.1-70b"],
    ["anthropic/claude-sonnet-4-20250514", "sonnet-4"],
  ]) {
    const card = summary({ status: "working", model: full, thinking: "high" });
    assert.deepEqual(card.model, { full, short, effort: "high" }, full);
  }
  assert.equal(summary({ status: "working" }).model, undefined);
});

const [stress] = cardsFromDetails([
  { id: "args", name: "Trace tool args through every redaction path in the transcript renderer", status: "working",
    activity: "bash: npm test", model: "openai-codex/gpt-6-luna", thinking: "medium",
    startedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:22Z", usage: { assistantMessages: 2, cost: 0.018 } },
], "summary");
const short = { ...stress, name: "trace tool args" };
const widths = [104, 74, 50, 36, 24];

test("tool cards give way in order: name, whole badge, activity, then elapsed and turns before cost", () => {
  for (const card of [stress, short]) for (const columns of widths) for (const { text } of cardLines(card, columns)) {
    assert.ok(visibleWidth(text) <= columns, `${columns}: ${text}`);
    assert.ok(text.includes("gpt-6-luna · medium") || !text.includes("gpt-6"), `badge whole or absent at ${columns}: ${text}`);
  }
  assert.deepEqual(cardLines(summary({ status: "idle" }), 80).map(line => line.text), ["· child stopped"]);
});

test("cards hold sanitized text and selection keeps state colours", () => {
  const card = summary({ status: "working", name: "Evil\x1b[2J\x1b]0;title\x07\nName", activity: "Tool: \x1b[31mbash" });
  assert.equal(card.name, "evil name");
  assert.equal(card.activity, "Tool: bash");
  const theme = { fg: (role: string, text: string) => `<${role}>${text}`, bold: (text: string) => `**${text}**` };
  assert.match(paint(theme, cardLines(card, 80)[0].spans, "accent"), /<accent>●<accent> \*\*<accent>evil name\*\*/);
});

test("the README status legend is the STATES table", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const section = readme.split(/^### Status legend$/m)[1];
  assert.ok(section !== undefined, "README has a ### Status legend heading");
  const rows = [...section.split(/^#/m)[0].matchAll(/^\| `(.+?)` \| (\S+) \|/gm)].map(match => `${match[1]} ${match[2]}`);
  assert.deepEqual(rows, Object.values(STATES).map(style => `${style.glyph} ${style.word}`));
});
