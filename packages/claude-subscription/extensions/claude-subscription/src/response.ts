import type { SDKPartialAssistantMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  calculateCost,
  ToolCallArgumentsStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
} from "@earendil-works/pi-ai";

type StreamEvent = SDKPartialAssistantMessage["event"];

/**
 * Builds one Pi assistant message from the Anthropic stream events Claude Code relays.
 * A Pi response usually spans a single API message; when Claude Code continues a turn
 * itself, the following messages append to the same response.
 */
export class Response {
  readonly output: AssistantMessage;
  /** Stop reason of the most recent API message, as Anthropic reported it. */
  rawStopReason: string | undefined;
  private started = false;
  /** API block index -> index in `output.content`, for the API message being streamed. */
  private readonly open = new Map<number, number>();
  private readonly args = new Map<number, ToolCallArgumentsStream>();
  private toolCalls: string[] = [];
  private earlierInput = 0;
  private earlierCacheRead = 0;
  private earlierCacheWrite = 0;
  private earlierCacheWrite1h = 0;
  private earlierOutput = 0;
  private earlierReasoning = 0;
  private latestInput = 0;
  private latestCacheRead = 0;
  private latestCacheWrite = 0;
  private latestCacheWrite1h = 0;
  private latestOutput = 0;
  private latestReasoning = 0;

  constructor(
    private readonly model: Model<Api>,
    private readonly stream: AssistantMessageEventStream,
    /** Pi's name for a tool the model called, or nothing for a call Pi is not to be given. */
    private readonly piName: (called: string) => string | undefined,
  ) {
    this.output = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "pending",
      timestamp: Date.now(),
    };
  }

  /** Ids of the tool calls in the API message that just ended. */
  get calledTools(): readonly string[] {
    return this.toolCalls;
  }

  /** `start` precedes every other event of a successful stream. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.stream.push({ type: "start", partial: this.output });
  }

  /** Apply one stream event; true when it completes an API message. */
  apply(event: StreamEvent): boolean {
    if (event.type === "message_start") this.onMessageStart(event);
    else if (event.type === "content_block_start") this.onBlockStart(event);
    else if (event.type === "content_block_delta") this.onBlockDelta(event);
    else if (event.type === "content_block_stop") this.onBlockStop(event);
    else if (event.type === "message_delta") {
      if (event.delta.stop_reason) {
        this.rawStopReason = event.delta.stop_reason;
        this.output.rawStopReason = event.delta.stop_reason;
      }
      this.usage(event.usage);
    } else if (event.type === "message_stop") {
      return true;
    }
    return false;
  }

  private onMessageStart(event: Extract<StreamEvent, { type: "message_start" }>): void {
    const { output } = this;
    this.start();
    this.open.clear();
    this.args.clear();
    this.toolCalls = [];
    this.rawStopReason = undefined;
    this.earlierInput = output.usage.input;
    this.earlierCacheRead = output.usage.cacheRead;
    this.earlierCacheWrite = output.usage.cacheWrite;
    this.earlierCacheWrite1h = output.usage.cacheWrite1h ?? 0;
    this.earlierOutput = output.usage.output;
    this.earlierReasoning = output.usage.reasoning ?? 0;
    this.latestInput = 0;
    this.latestCacheRead = 0;
    this.latestCacheWrite = 0;
    this.latestCacheWrite1h = 0;
    this.latestOutput = 0;
    this.latestReasoning = 0;
    output.responseId = event.message.id;
    if (event.message.model !== this.model.id) output.responseModel = event.message.model;
    this.usage(event.message.usage);
  }

  /**
   * Open one streamed content block in `output.content`.
   * Claude Code answers a call for a tool it does not have and the turn goes on; Pi sees none of it.
   */
  private onBlockStart(event: Extract<StreamEvent, { type: "content_block_start" }>): void {
    const { output, stream } = this;
    const block = event.content_block;
    const contentIndex = output.content.length;
    if (block.type === "text") {
      output.content.push({ type: "text", text: block.text });
      stream.push({ type: "text_start", contentIndex, partial: output });
    } else if (block.type === "thinking") {
      output.content.push({ type: "thinking", thinking: block.thinking, thinkingSignature: block.signature });
      stream.push({ type: "thinking_start", contentIndex, partial: output });
    } else if (block.type === "redacted_thinking") {
      output.content.push({ type: "thinking", thinking: "[Reasoning redacted]", thinkingSignature: block.data, redacted: true });
      stream.push({ type: "thinking_start", contentIndex, partial: output });
    } else if (block.type === "tool_use") {
      const name = this.piName(block.name);
      if (name === undefined) return;
      output.content.push({ type: "toolCall", id: block.id, name, arguments: {} });
      this.args.set(contentIndex, new ToolCallArgumentsStream());
      this.toolCalls.push(block.id);
      stream.push({ type: "toolcall_start", contentIndex, partial: output });
    } else return;
    this.open.set(event.index, contentIndex);
  }

  private onBlockDelta(event: Extract<StreamEvent, { type: "content_block_delta" }>): void {
    const { output, stream } = this;
    const contentIndex = this.open.get(event.index);
    const block = contentIndex === undefined ? undefined : output.content[contentIndex];
    if (contentIndex === undefined || !block) return;
    const { delta } = event;
    if (delta.type === "text_delta" && block.type === "text") {
      block.text += delta.text;
      stream.push({ type: "text_delta", contentIndex, delta: delta.text, partial: output });
    } else if (delta.type === "thinking_delta" && block.type === "thinking") {
      block.thinking += delta.thinking;
      stream.push({ type: "thinking_delta", contentIndex, delta: delta.thinking, partial: output });
    } else if (delta.type === "signature_delta" && block.type === "thinking") {
      block.thinkingSignature = (block.thinkingSignature ?? "") + delta.signature;
    } else if (delta.type === "input_json_delta" && block.type === "toolCall") {
      let argStream = this.args.get(contentIndex);
      if (!argStream) {
        argStream = new ToolCallArgumentsStream();
        this.args.set(contentIndex, argStream);
      }
      block.arguments = argStream.append(delta.partial_json);
      stream.push({ type: "toolcall_delta", contentIndex, delta: delta.partial_json, partial: output });
    }
  }

  private onBlockStop(event: Extract<StreamEvent, { type: "content_block_stop" }>): void {
    const { output, stream } = this;
    const contentIndex = this.open.get(event.index);
    const block = contentIndex === undefined ? undefined : output.content[contentIndex];
    if (contentIndex === undefined || !block) return;
    this.open.delete(event.index);
    if (block.type === "text") {
      stream.push({ type: "text_end", contentIndex, content: block.text, partial: output });
    } else if (block.type === "thinking") {
      stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: output });
    } else {
      const argStream = this.args.get(contentIndex);
      this.args.delete(contentIndex);
      if (argStream) Object.assign(block, argStream.finish());
      stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
    }
  }

  private usage(reported: {
    input_tokens?: number | null;
    output_tokens?: number | null;
    cache_read_input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
    cache_creation?: { ephemeral_1h_input_tokens?: number | null } | null;
    output_tokens_details?: { thinking_tokens?: number | null } | null;
  }): void {
    const { usage } = this.output;
    // Accumulate token fields across SDK-internal continuations for accurate turn cost,
    // while keeping totalTokens equal to the latest API message's context occupancy.
    if (reported.input_tokens != null) {
      this.latestInput = reported.input_tokens;
      usage.input = this.earlierInput + this.latestInput;
    }
    if (reported.cache_read_input_tokens != null) {
      this.latestCacheRead = reported.cache_read_input_tokens;
      usage.cacheRead = this.earlierCacheRead + this.latestCacheRead;
    }
    if (reported.cache_creation_input_tokens != null) {
      this.latestCacheWrite = reported.cache_creation_input_tokens;
      usage.cacheWrite = this.earlierCacheWrite + this.latestCacheWrite;
    }
    const longLived = reported.cache_creation?.ephemeral_1h_input_tokens;
    if (longLived != null) {
      this.latestCacheWrite1h = longLived;
      usage.cacheWrite1h = this.earlierCacheWrite1h + this.latestCacheWrite1h;
    }
    if (reported.output_tokens != null) {
      this.latestOutput = reported.output_tokens;
      usage.output = this.earlierOutput + this.latestOutput;
    }
    const thinking = reported.output_tokens_details?.thinking_tokens;
    if (thinking != null) {
      this.latestReasoning = thinking;
      usage.reasoning = this.earlierReasoning + this.latestReasoning;
    }
    // Pi reads totalTokens as the size of the current context window.
    usage.totalTokens = this.latestInput + this.latestCacheRead + this.latestCacheWrite + this.latestOutput;
    usage.cost = calculateCost(this.model, usage);
  }
}
