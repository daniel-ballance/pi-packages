import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentToolResult } from '@earendil-works/pi-coding-agent';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Type } from 'typebox';

export const ComputerUseOutputSchema = Type.Object({
  isError: Type.Boolean(),
  text: Type.String(),
  images: Type.Array(Type.Object({
    type: Type.Literal('image'),
    data: Type.String(),
    mimeType: Type.String(),
  })),
  fullOutput: Type.Optional(Type.String()),
  fullOutputError: Type.Optional(Type.String()),
});

const PREVIEW_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

/** Truncate UTF-8 text to at most maxBytes without splitting a Unicode code point. */
function sliceUtf8(value: string, maxBytes: number): { text?: string; bytes: number; truncated: boolean } {
  const bytes = Buffer.from(value);
  const truncated = bytes.length > maxBytes;
  let end = Math.min(maxBytes, bytes.length);
  if (end < bytes.length) while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return { text: end > 0 ? bytes.subarray(0, end).toString('utf8') : undefined, bytes: end, truncated };
}

function buildPreview(result: CallToolResult): { content: AgentToolResult<unknown>['content']; truncated: boolean } {
  const content: AgentToolResult<unknown>['content'] = [];
  let textBytes = 48 * 1024;
  let images = 0;
  let imageBytes = 0;
  let truncated = false;
  const appendText = (value: string) => {
    const slice = sliceUtf8(value, textBytes);
    if (slice.truncated) truncated = true;
    if (slice.text !== undefined) content.push({ type: 'text', text: slice.text });
    textBytes -= slice.bytes;
  };
  for (const block of result.content) {
    if (block.type === 'text') appendText(block.text);
    else if (block.type === 'image' &&
      PREVIEW_IMAGE_TYPES.includes(block.mimeType) &&
      images < 4 && imageBytes + block.data.length <= 8 * 1024 * 1024) {
      images++;
      imageBytes += block.data.length;
      content.push({ type: 'image', data: block.data, mimeType: block.mimeType });
    } else truncated = true;
  }
  if (result.structuredContent) appendText(JSON.stringify(result.structuredContent));
  return { content, truncated };
}

async function saveFullOutput(result: CallToolResult, tempBase: string): Promise<{
  notice: string;
  fullOutput?: string;
  fullOutputError?: string;
}> {
  try {
    const directory = await mkdtemp(join(tempBase, 'pi-computer-use-'));
    const fullOutput = join(directory, 'result.json');
    const { _meta: _private, ...publicResult } = result;
    await writeFile(fullOutput, JSON.stringify(publicResult), { mode: 0o600 });
    return {
      fullOutput,
      notice: `Full Computer Use result: ${fullOutput} (preview limited to 48 KiB and four images).`,
    };
  } catch (error) {
    const fullOutputError = error instanceof Error ? error.message : String(error);
    return {
      fullOutputError,
      notice: `Computer Use result truncated to preview (could not save full output: ${fullOutputError}).`,
    };
  }
}

export async function present(result: CallToolResult, tempBase: string = tmpdir()): Promise<AgentToolResult<{
  isError: boolean;
  fullOutput?: string;
  fullOutputError?: string;
}> & { isError?: boolean }> {
  const { content, truncated } = buildPreview(result);
  let fullOutput: string | undefined;
  let fullOutputError: string | undefined;
  if (truncated) {
    const saved = await saveFullOutput(result, tempBase);
    fullOutput = saved.fullOutput;
    fullOutputError = saved.fullOutputError;
    content.unshift({ type: 'text', text: saved.notice });
  }
  if (!content.length) content.push({ type: 'text', text: '(No output)' });
  const previewText = content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
  const previewImages = content.flatMap(block => block.type === 'image' ? [{ type: 'image' as const, data: block.data, mimeType: block.mimeType }] : []);
  const structuredContent: {
    isError: boolean;
    text: string;
    images: { type: 'image'; data: string; mimeType: string }[];
    fullOutput?: string;
    fullOutputError?: string;
  } = {
    isError: result.isError === true,
    text: previewText,
    images: previewImages,
  };
  if (fullOutput) structuredContent.fullOutput = fullOutput;
  if (fullOutputError) structuredContent.fullOutputError = fullOutputError;
  return {
    content,
    structuredContent,
    details: {
      isError: result.isError === true,
      ...(fullOutput ? { fullOutput } : {}),
      ...(fullOutputError ? { fullOutputError } : {}),
    },
    ...(result.isError ? { isError: true } : {}),
  };
}
