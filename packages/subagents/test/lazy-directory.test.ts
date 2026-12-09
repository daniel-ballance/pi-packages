import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SubagentManager } from "../extensions/subagents/src/manager.js";
import { tempRoot } from "./support/temp-root.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));
const mode = (path: string) => statSync(path).mode & 0o777;

test("a fresh session's manager leaves no directory until the first write", async () => {
  const root = tempRoot("lazy-state-");
  const session = join(root, "subagents", "session");
  const manager = new SubagentManager(session);
  try {
    assert.equal(existsSync(join(root, "subagents")), false);
    assert.equal(existsSync(session), false);
    assert.deepEqual(manager.list(), []);

    const spawned = await manager.spawn({ name: "worker", task: "go", cwd: root, executable: process.execPath, executableArgs: [fixture] });
    assert.equal(existsSync(session), true);
    if (process.platform !== "win32") assert.equal(mode(session), 0o700);
    await manager.wait([spawned.id], "all", 2000);
    await manager.close(spawned.id);
  } finally {
    await manager.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
