import assert from "node:assert/strict";
import { test } from "node:test";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { ClaudeSubscription } from "../extensions/claude-subscription/src/provider.js";
import { deferred } from "../extensions/claude-subscription/src/sdk.js";
import { fakeQuery } from "./support/claude.js";

const models = [{ value: "claude-opus-5-5", displayName: "Opus", description: "" }];

function refresh(sub: ClaudeSubscription, options: Partial<RefreshModelsContext> = {}) {
  const { provider } = sub;
  assert.ok(provider.refreshModels);
  return provider.refreshModels({ signal: new AbortController().signal, allowNetwork: true, publish: async () => true, ...options });
}

test("failed context probes keep the initialized account", async () => {
  const { query, spawned } = fakeQuery(async claude => {
    claude.models = models;
    claude.getContextUsage = async () => { throw new Error("usage failed"); };
  });
  const sub = new ClaudeSubscription({ query, env: {}, version: "test" });
  sub.account = { email: "previous@example.invalid" };
  await assert.rejects(refresh(sub), /usage failed/);
  assert.equal(sub.account, spawned[0].account);
  assert.ok(spawned[0].closed);
});

test("a slow refresh preserves a newer status lookup", async () => {
  const probing = deferred<void>();
  const finish = deferred<void>();
  const { query } = fakeQuery(async claude => {
    claude.models = models;
    const usage = claude.getContextUsage.bind(claude);
    claude.getContextUsage = async () => {
      probing.resolve();
      await finish.promise;
      return usage();
    };
  }, async claude => { claude.account = { email: "new@example.invalid" }; });
  const sub = new ClaudeSubscription({ query, env: {}, version: "test" });
  const refreshing = refresh(sub);
  await probing.promise;
  const { account } = await sub.status();
  finish.resolve();
  await refreshing;
  assert.equal(sub.account, account);
});

test("refresh reads the SDK version at cache validation and publication", async () => {
  const { query } = fakeQuery(async claude => {
    claude.models = models;
    options.sdkVersion = "at publication";
  });
  const options = { query, env: {}, version: "test", sdkVersion: "cached" };
  const sub = new ClaudeSubscription(options);
  let saved: string | undefined;
  await refresh(sub, {
    stored: { models: sub.provider.getModels(), etag: "cached", checkedAt: Date.now() },
    publish: async publication => {
      if (publication.persist) saved = publication.persist.etag;
      else options.sdkVersion = "at validation";
      return true;
    },
  });
  assert.equal(saved, "at publication");
});

test("fast mode is assignable to a report record", () => {
  const sub = new ClaudeSubscription({ version: "test", env: {} });
  sub.fastMode = { state: "off", reason: "disabled" };
  const report: Record<string, unknown> = sub.fastMode;
  assert.deepEqual(report, { state: "off", reason: "disabled" });
});

test("cancellation after the last context probe skips publication without rejecting", async () => {
  const controller = new AbortController();
  const { query } = fakeQuery(async claude => {
    claude.models = models;
    const usage = claude.getContextUsage.bind(claude);
    claude.getContextUsage = () => {
      queueMicrotask(() => queueMicrotask(() => controller.abort()));
      return usage();
    };
  });
  const sub = new ClaudeSubscription({ query, env: {}, version: "test" });
  await refresh(sub, {
    signal: controller.signal,
    publish: async () => assert.fail("cancelled models were published"),
  });
  assert.ok(controller.signal.aborted);
});

test("a probe skips account lookup when cancellation setup throws", async t => {
  const { signal } = new AbortController();
  t.mock.method(signal, "addEventListener", () => { throw new Error("listener failed"); });
  const { query, spawned } = fakeQuery();
  const sub = new ClaudeSubscription({ query, env: {}, version: "test" });
  t.after(() => spawned[0]?.close());
  await assert.rejects(sub.status(signal), /listener failed/);
  assert.equal(sub.account, undefined);
});
