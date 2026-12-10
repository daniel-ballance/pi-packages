import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { piSdk } from "./pi-sdk.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const sdkDir = dirname(dirname(fileURLToPath(piSdk)));
const piSchemaUrl = execFileSync(process.execPath, ["--input-type=module", "-e",
  'console.log(import.meta.resolve("@earendil-works/pi-schema"))'], {
  cwd: sdkDir, encoding: "utf8",
}).trim();

const { compile } = await import(piSchemaUrl);
const { validateMcpServerConfig, getMcpToolExposure } = await import(new URL("./core/mcp-servers.js", piSdk).href);

const CONFIGS: readonly [file: string, schema: string][] = [
  ["global/mcp.json", "mcp.schema.json"],
  ["global/settings.json", "settings.schema.json"],
  ["global/models.json", "models.schema.json"],
  [".pi/settings.json", "settings.schema.json"],
];

test("Pi configuration files conform to the installed Pi schemas", async () => {
  for (const [file, schemaFile] of CONFIGS) {
    const schema = JSON.parse(await readFile(join(sdkDir, "schemas", schemaFile), "utf8"));
    const data = JSON.parse(await readFile(join(root, file), "utf8"));
    const result = compile(schema).validate(data);
    assert.equal(result.ok, true, `${file} failed ${schemaFile}: ${JSON.stringify(result.errors)}`);
  }
});

test("global/mcp.json passes Pi runtime validation with intended effective exposures", async () => {
  const mcp = JSON.parse(await readFile(join(root, "global/mcp.json"), "utf8")) as {
    mcpServers: Record<string, unknown>;
  };
  const exposures: Record<string, string> = {};
  for (const [name, entry] of Object.entries(mcp.mcpServers)) {
    const validated = validateMcpServerConfig(name, entry);
    assert.equal(typeof validated, "object", `${name}: ${String(validated)}`);
    exposures[name] = getMcpToolExposure(validated, "example");
  }
  assert.deepEqual(exposures, {
    playwright: "deferred",
    context7: "codemode",
  });
});
