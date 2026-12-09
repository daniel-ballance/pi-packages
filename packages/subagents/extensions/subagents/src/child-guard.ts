import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Always loaded by the manager. Enforces the selected tool allowlist and blocks recursion. */
export default function childGuard(pi: ExtensionAPI) {
  const configured: unknown = JSON.parse(process.env.PI_SUBAGENT_ALLOWED_TOOLS ?? "[]");
  if (!Array.isArray(configured) || configured.some(v => typeof v !== "string")) {
    throw new Error("Invalid child tool policy");
  }
  const allowed = new Set<string>(configured.filter(name => !name.startsWith("subagent_")));
  const rawSources: unknown = process.env.PI_SUBAGENT_TOOL_SOURCES ? JSON.parse(process.env.PI_SUBAGENT_TOOL_SOURCES) : undefined;
  const toolSources: Record<string, string> = rawSources && typeof rawSources === "object" && !Array.isArray(rawSources)
    ? rawSources as Record<string, string>
    : {};
  const expectedModel = process.env.PI_SUBAGENT_MODEL;

  const permits = (name: string) => {
    if (name.startsWith("subagent_") || !allowed.has(name)) return false;
    const source = toolSources[name];
    return !source || pi.getAllTools().find(t => t.name === name)?.sourceInfo?.path === source;
  };

  // Prevent ambient built-in MCP client from auto-starting in children.
  pi.on("mcp_servers_change", () => {});

  const apply = () => pi.setActiveTools(pi.getActiveTools().filter(permits));
  pi.on("session_start", () => {
    const all = pi.getAllTools?.();
    pi.setActiveTools(all
      ? [...allowed].filter(name => permits(name) && all.some(t => t.name === name && t.exposure !== "hidden"))
      : pi.getActiveTools().filter(permits));
  });
  pi.on("before_agent_start", apply);
  pi.on("context", apply);
  pi.on("tool_result", apply);

  // A resource can dynamically reactivate a tool; still block execution.
  pi.on("tool_call", (event, ctx) => {
    const model = ctx?.model;
    if ((expectedModel && model && (`${model.provider}/${model.id}` !== expectedModel.slice(0, expectedModel.lastIndexOf(":")) || model.api === "pi-virtual")) || !permits(event.toolName)) {
      return { block: true, reason: "Tool excluded by managed child policy; recursive subagents are disabled." };
    }
  });

  pi.registerCommand("_child-policy-check", {
    description: "Report effective child tools to the parent manager (no model call)",
    handler: async (_args, ctx) => {
      apply();
      const all = pi.getAllTools();
      const errors: string[] = [];
      if (ctx.model?.api === "pi-virtual") errors.push("Virtual models are not permitted");
      pi.appendEntry("child-policy-check", {
        tools: all.filter(t => permits(t.name) && t.exposure !== "hidden").map(t => t.name),
        active: pi.getActiveTools(),
        errors,
      });
    },
  });
}
