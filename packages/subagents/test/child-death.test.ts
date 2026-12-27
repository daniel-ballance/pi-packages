import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { setup } from "./support/manager.js";

const dying = fileURLToPath(new URL("./fixtures/dying-pi.mjs", import.meta.url));

/** Spawn a child that asks a question, answer it and use the child until it dies at the given packet. */
async function runUntilDeath(death: "exit" | "close-input", step: number) {
  const { dir, manager, cleanup } = await setup();
  const calls: string[] = [];
  try {
    try {
      const { id } = await manager.spawn({
        name: "dying", task: "ui", cwd: dir, executable: process.execPath, executableArgs: [dying],
        env: { DEATH: death, DEATH_STEP: String(step) },
      });
      calls.push("spawned");
      const alive = () => manager["children"].has(id);
      while (alive() && !manager.get(id).uiRequests.length) await setTimeout(2);
      if (alive()) {
        await manager.respond(id, "ui-1", { confirmed: true });
        calls.push("answered");
      }
    } catch (error) { calls.push(String(error)); }
    while (manager["children"].size) {
      await manager.refreshUsageSnapshots();
      await setTimeout(2);
    }
    const [record] = manager.list(true);
    const problems = [
      ...calls.filter(call => call.startsWith("Error") && !call.includes("code=3")).map(call => `the caller was told "${call}"`),
      ...(record.error?.includes("code=3") ? [] : [`the record says "${record.error}"`]),
      ...(record.status === "failed" ? [] : [`status is ${record.status}`]),
      ...(record.assignment && (record.assignment.status === "running" || !record.assignment.finishedAt) ? ["the assignment is still running"] : []),
      ...(record.pid || record.unconfirmedStop || record.uiRequests.length || manager.overview().totals.live ? ["it still holds a slot, a pid or a question"] : []),
    ];
    return { problems: problems.map(problem => `${death} after packet ${step}: ${problem}`), reached: calls.at(-1), assignment: record.assignment?.status };
  } finally { await cleanup(); }
}

test("a child that dies at any point reports its exit code and leaves nothing behind", { timeout: 60_000 }, async () => {
  const steps = Array.from({ length: 13 }, (_, index) => index + 1);
  const runs = (await Promise.all((["exit", "close-input"] as const).map(async death => {
    const results = [];
    for (const step of steps) results.push(await runUntilDeath(death, step));
    return results;
  }))).flat();
  assert.deepEqual(runs.flatMap(run => run.problems), [],
    "Only the close event knows why a child ended. Wait for it in rpc.ts and report that reason, not the failed write or missing process");
  for (const status of ["failed", "completed"]) assert.ok(runs.some(run => run.assignment === status), `no child died with a ${status} assignment; adjust the steps`);
  assert.ok(runs.some(run => run.reached?.startsWith("Error")) && runs.some(run => run.reached === "spawned") && runs.some(run => run.reached === "answered"));
});
