// Loaded by the selected Pi runtime: host-provided module aliases, no local SDK.
import { writeFileSync } from "node:fs";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { exclusions, publicModel, selected } from "./public.mjs";

export default function (pi: ExtensionAPI): void {
  pi.on("cache_warming_decision", () => ({ action: "stop" }));
  pi.on("session_start", async (_event, ctx) => {
    try {
      const output = process.env.PI_MODEL_INVENTORY_OUTPUT;
      const targetPiVersion = process.env.PI_MODEL_INVENTORY_TARGET_VERSION;
      const excluded = exclusions(process.env.PI_MODEL_INVENTORY_EXCLUDE);
      if (!output || !targetPiVersion || VERSION !== targetPiVersion) throw new Error("invalid request");
      const registry = ctx.modelRegistry;
      if (registry.getError()) throw new Error("registry unavailable");
      const models = await registry.getAvailable();
      if (registry.getError()) throw new Error("registry unavailable");
      const inventory = {
        checkedAt: new Date().toISOString(), piVersion: VERSION, targetPiVersion,
        runtimeVerified: true, schemaVersion: 1, complete: true,
        scope: "Availability from the target Pi runtime, including explicitly reviewed providers and configured authentication. Not the subagent allowlist or cycling shortlist. Availability is not a successful inference test.",
        excluded,
        models: selected(models, excluded, model => {
            const oauth = registry.isUsingOAuth(model);
            const auth = registry.getProvider(model.provider)?.auth;
            // OAuth in use follows that method's flag. Otherwise an explicit
            // api-key subscription marker counts; a plain API key does not.
            const subscription = oauth
              ? auth?.oauth?.isSubscription === true
              : auth?.apiKey?.isSubscription === true;
            return publicModel(model, getSupportedThinkingLevels(model), { oauth, subscription });
          }),
      };
      writeFileSync(output, JSON.stringify(inventory, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    } catch {
      // No provider errors, paths, credentials or endpoint diagnostics are printed.
    } finally {
      ctx.shutdown();
    }
  });
}
