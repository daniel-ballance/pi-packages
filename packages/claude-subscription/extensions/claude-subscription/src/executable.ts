import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

const SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";

/** Keep wrappers intact and never search the project via a relative PATH entry. */
export function claudeCodeExecutable(path = process.env.PATH ?? ""): string {
  for (const directory of path.split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    const candidate = join(directory, process.platform === "win32" ? "claude.exe" : "claude");
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
    }
  }

  const require = createRequire(import.meta.resolve(SDK_PACKAGE));
  const arch = process.arch;
  const platform = process.platform;
  const extension = platform === "win32" ? ".exe" : "";
  const packages = platform === "android"
    ? [`${SDK_PACKAGE}-linux-${arch}-android`]
    : platform === "linux"
      ? preferMusl()
        ? [`${SDK_PACKAGE}-linux-${arch}-musl`, `${SDK_PACKAGE}-linux-${arch}`]
        : [`${SDK_PACKAGE}-linux-${arch}`, `${SDK_PACKAGE}-linux-${arch}-musl`]
      : [`${SDK_PACKAGE}-${platform}-${arch}`];
  for (const name of packages) {
    try {
      const path = require.resolve(`${name}/claude${extension}`);
      if (existsSync(path)) return path;
    } catch {
    }
  }
  throw new Error("Install Claude Code and put claude on PATH to use claude-subscription.");
}

function preferMusl(): boolean {
  if (process.platform !== "linux") return false;
  const getReport = process.report?.getReport;
  if (typeof getReport !== "function") return false;
  const report = getReport.call(process.report) as { header?: { glibcVersionRuntime?: string } } | null;
  return report != null && report.header?.glibcVersionRuntime === undefined;
}

export async function cliVersion(signal: AbortSignal): Promise<string | undefined> {
  try {
    const { stdout } = await promisify(execFile)(claudeCodeExecutable(), ["--version"], { signal, timeout: 3000 });
    return stdout.trim().match(/^\d+\.\d+\.\d+\S*/)?.[0];
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}
