// @ts-check
/** Explicit SDK-only metadata. Never claims validation of a Pi executable. */
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { exclusions, publicModel, selected } from "./public.mjs";

/** @import { Model, ThinkingLevel } from "./public.mjs" */
/**
 * @typedef {object} Runtime
 * @property {() => string | undefined} getError
 * @property {() => Promise<readonly Model[]>} getAvailable
 * @property {(provider: string) => boolean} isUsingOAuth
 * @property {(provider: string) => boolean} isUsingSubscription
 */

try {
  // Resolve at a caller-selected installed SDK root, not pi-packages' tree.
  const require = createRequire(resolve(process.argv[2], "pareto-sdk-anchor.cjs"));
  /** @type {{ ModelRuntime: { create(options: { allowModelNetwork: boolean }): Promise<Runtime> }, VERSION: string }} */
  const { ModelRuntime, VERSION } = await import(pathToFileURL(require.resolve("@earendil-works/pi-coding-agent")).href);
  /** @type {{ getSupportedThinkingLevels(model: Model): readonly ThinkingLevel[] }} */
  const { getSupportedThinkingLevels } = await import(pathToFileURL(require.resolve("@earendil-works/pi-ai")).href);
  const excluded = exclusions(process.argv[3]);
  const runtime = await ModelRuntime.create({ allowModelNetwork: false });
  if (runtime.getError()) throw new Error("runtime unavailable");
  const models = await runtime.getAvailable();
  if (runtime.getError()) throw new Error("runtime unavailable");
  const inventory = {
    checkedAt: new Date().toISOString(), piVersion: VERSION, targetPiVersion: null,
    runtimeVerified: false, schemaVersion: 1, complete: true,
    scope: "Current Pi SDK availability (configured models and authentication). No extension-registered providers; not an exact-executable check, subagent allowlist, cycling shortlist or successful inference test.",
    excluded,
    models: selected(models, excluded, model => publicModel(model, getSupportedThinkingLevels(model), {
      oauth: runtime.isUsingOAuth(model.provider), subscription: runtime.isUsingSubscription(model.provider),
    })),
  };
  process.stdout.write(JSON.stringify(inventory));
} catch {
  process.exitCode = 1;
}
