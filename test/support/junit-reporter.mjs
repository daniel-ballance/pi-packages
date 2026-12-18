// @ts-check
import { createWriteStream, mkdirSync } from "node:fs";
import { join } from "node:path";
import { junit } from "node:test/reporters";

/**
 * A node:test reporter that writes JUnit XML for the slop-guard report gates.
 * scripts/check.sh names the suite; the host pass is read here because package
 * test scripts run the same files twice, as a terminal launch and under T3.
 *
 * @param {Parameters<typeof junit>[0]} source
 * @returns {AsyncGenerator<string, void>}
 */
export default async function* junitReport(source) {
  const directory = process.env.JUNIT_REPORT_DIR;
  const suite = process.env.JUNIT_REPORT_SUITE;
  if (!directory || !suite) throw new Error("JUNIT_REPORT_DIR and JUNIT_REPORT_SUITE are required");
  mkdirSync(directory, { recursive: true });
  const pass = process.env.T3_MCP_URL ? "t3" : "cli";
  const report = createWriteStream(join(directory, `${suite}.${pass}.xml`), { flags: "wx" });
  for await (const chunk of junit(source)) report.write(chunk);
  await new Promise(resolve => report.end(resolve));
}
