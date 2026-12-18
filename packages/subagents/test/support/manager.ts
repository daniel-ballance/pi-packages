import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseChildLimit, type ChildLimit } from "../../extensions/subagents/src/child-limit.js";
import { SubagentManager, type Notice } from "../../extensions/subagents/src/manager.js";
import { tempRoot } from "./temp-root.js";

export const fixture = fileURLToPath(new URL("../fixtures/fake-pi.mjs", import.meta.url));

export async function setup(limit: ChildLimit = parseChildLimit(4)) {
  const dir = tempRoot("subagent-test-");
  const notices: Notice[] = [];
  const costs: number[] = [];
  const manager = new SubagentManager(dir, n => notices.push(n), () => costs.push(manager.overview().totals.reportedCost), limit);
  const spawn = (task: string) => manager.spawn({ name: task, task, cwd: dir, executable: process.execPath, executableArgs: [fixture] });
  return { dir, manager, spawn, notices, costs, async cleanup() { await manager.shutdown(); await rm(dir, { recursive: true, force: true }); } };
}

export function requireRegistry(dir: string) {
  return JSON.parse(readFileSync(join(dir, "registry.json"), "utf8"));
}
