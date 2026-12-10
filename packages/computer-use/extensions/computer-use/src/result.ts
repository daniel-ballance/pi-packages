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

export async function present(result: CallToolResult, tempBase: string = tmpdir()): Promise<AgentToolResult<{
  isError: boolean;
  fullOutput?: string;
  fullOutputError?: string;
}> & { isError?: boolean }> {
  const content: AgentToolResult<unknown>['content'] = [];
  let textBytes = 48 * 1024;
  let images = 0;
  let imageBytes = 0;
  let truncated = false;
  const text = (value: string) => {
    const bytes = Buffer.from(value);
    if (bytes.length > textBytes) truncated = true;
    // Avoid splitting a Unicode code point at the byte limit.
    let end = Math.min(textBytes, bytes.length);
    if (end < bytes.length) while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
    if (end > 0) content.push({ type: 'text', text: bytes.subarray(0, end).toString('utf8') });
    textBytes -= end;
  };
  for (const block of result.content) {
    if (block.type === 'text') text(block.text);
    else if (block.type === 'image' &&
      ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(block.mimeType) &&
      images < 4 && imageBytes + block.data.length <= 8 * 1024 * 1024) {
      images++;
      imageBytes += block.data.length;
      content.push({ type: 'image', data: block.data, mimeType: block.mimeType });
    } else truncated = true;
  }
  if (result.structuredContent) text(JSON.stringify(result.structuredContent));
  let fullOutput: string | undefined;
  let fullOutputError: string | undefined;
  if (truncated) {
    try {
      const directory = await mkdtemp(join(tempBase, 'pi-computer-use-'));
      fullOutput = join(directory, 'result.json');
      const { _meta: _private, ...publicResult } = result;
      await writeFile(fullOutput, JSON.stringify(publicResult), { mode: 0o600 });
      content.unshift({ type: 'text', text: `Full Computer Use result: ${fullOutput} (preview limited to 48 KiB and four images).` });
    } catch (error) {
      fullOutput = undefined;
      fullOutputError = error instanceof Error ? error.message : String(error);
      content.unshift({ type: 'text', text: `Computer Use result truncated to preview (could not save full output: ${fullOutputError}).` });
    }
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
