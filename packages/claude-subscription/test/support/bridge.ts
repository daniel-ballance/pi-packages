import assert from "node:assert/strict";
import { type TestContext } from "node:test";
import {
  normalizeContext,
  type AssistantMessage, type AssistantMessageEvent, type Message, type SimpleStreamOptions, type Tool,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ClaudeSubscription } from "../../extensions/claude-subscription/src/provider.js";
import { fakeQuery, type Script } from "./claude.js";

export const SYSTEM = "You are a coding assistant inside Pi.";
export const TOOLS: Tool[] = [
  { name: "read", description: "Read a file", parameters: Type.Object({ path: Type.String() }) },
  { name: "bash", description: "Run a command", parameters: Type.Object({ command: Type.String() }) },
];

export function said(result: CallToolResult): string {
  return result.content.map(block => block.type === "text" ? block.text : `[${block.type}]`).join("\n");
}

/** Pi's side of the conversation: a transcript that grows, sent whole on every request. */
export function harness(t: TestContext, ...scripts: (Script | undefined)[]) {
  const { query, spawned } = fakeQuery(...scripts);
  const subscription = new ClaudeSubscription({
    version: "0.0.0-test", query, cwd: () => "/work",
    env: { PATH: "/bin", ANTHROPIC_API_KEY: "sk-test", ANTHROPIC_BASE_URL: "https://gateway.invalid", CLAUDE_CODE_OAUTH_TOKEN: "kept" },
  });
  t.after(() => subscription.closeSessions());
  const messages: Message[] = [];
  let tools = TOOLS;
  return {
    subscription, spawned, messages,
    setTools(next: Tool[]) { tools = next; },
    user(text: string) { messages.push({ role: "user", content: text, timestamp: 1 }); },
    answer(call: AssistantMessage, texts: Record<string, string>) {
      for (const block of call.content) {
        if (block.type !== "toolCall" || !(block.id in texts)) continue;
        messages.push({ role: "toolResult", toolCallId: block.id, toolName: block.name, content: [{ type: "text", text: texts[block.id] }], isError: false, timestamp: 1 });
      }
    },
    async ask(options: SimpleStreamOptions = {}, modelId = "claude-opus-5-5", onEvent?: (event: AssistantMessageEvent) => void) {
      const model = subscription.provider.getModels().find(candidate => candidate.id === modelId);
      assert.ok(model, modelId);
      const stream = subscription.provider.streamSimple(model, normalizeContext({ systemPrompt: SYSTEM, messages, tools }), options);
      const events: AssistantMessageEvent[] = [];
      for await (const event of stream) {
        events.push(event);
        onEvent?.(event);
      }
      const message = await stream.result();
      messages.push(message);
      return { events, message, text: message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("") };
    },
  };
}
