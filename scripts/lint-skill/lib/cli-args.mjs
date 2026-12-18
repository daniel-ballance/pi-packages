// @ts-check

import { normalize, resolve } from "node:path";

/**
 * @typedef {object} CliOptions
 * @property {string[]} errors
 * @property {"text" | "json"} format
 * @property {string | undefined} resourceRoot
 * @property {string | undefined} configFile
 * @property {boolean} strict
 * @property {boolean} help
 * @returns {CliOptions}
 */
function defaultOptions() {
  return { errors: [], format: "text", resourceRoot: undefined, configFile: undefined, strict: false, help: false };
}

/**
 * @param {CliOptions} options
 * @param {string} option
 * @param {string} value
 */
function setOption(options, option, value) {
  if (option === "--format") {
    if (value !== "text" && value !== "json") {
      options.errors.push(`--format must be text or json, got ${JSON.stringify(value)}`);
    } else {
      options.format = value;
    }
  } else if (option === "--resource-root") {
    options.resourceRoot = value;
    if (!value) options.errors.push("--resource-root requires a value");
  } else {
    options.configFile = value;
    if (!value) options.errors.push("--config requires a value");
  }
}

/**
 * @param {CliOptions} options
 * @param {string[]} argv
 * @param {number} index
 */
function takeValue(options, argv, index) {
  const option = argv[index];
  if (index + 1 >= argv.length || argv[index + 1].startsWith("-")) {
    options.errors.push(`${option} requires a value`);
    return index;
  }
  const value = argv[index + 1];
  if (value === "") options.errors.push(`${option} requires a value`);
  else setOption(options, option, value);
  return index + 1;
}

/** @param {string[]} directories */
function resolveDirectories(directories) {
  const uniqueDirectories = [];
  const seenDirectories = new Set();
  for (const directory of directories) {
    const absolute = normalize(resolve(process.cwd(), directory));
    if (!seenDirectories.has(absolute)) {
      seenDirectories.add(absolute);
      uniqueDirectories.push(absolute);
    }
  }
  return uniqueDirectories;
}

/**
 * @param {string[]} argv
 * @returns {CliOptions & { directories: string[] }}
 */
export function parseArgs(argv) {
  const options = defaultOptions();
  const directories = [];
  let positionalOnly = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (positionalOnly) {
      directories.push(argument);
    } else if (argument === "--") {
      positionalOnly = true;
    } else if (argument === "--help" || argument === "-h") {
      options.help = true;
    } else if (argument === "--strict") {
      options.strict = true;
    } else if (argument === "--format" || argument === "--resource-root" || argument === "--config") {
      index = takeValue(options, argv, index);
    } else if (argument.startsWith("--format=")) {
      setOption(options, "--format", argument.slice("--format=".length));
    } else if (argument.startsWith("--resource-root=")) {
      setOption(options, "--resource-root", argument.slice("--resource-root=".length));
    } else if (argument.startsWith("--config=")) {
      setOption(options, "--config", argument.slice("--config=".length));
    } else if (argument.startsWith("-")) {
      options.errors.push(`unknown option: ${argument}`);
    } else {
      directories.push(argument);
    }
  }

  const uniqueDirectories = resolveDirectories(directories);
  if (!options.help && uniqueDirectories.length === 0) {
    options.errors.push("at least one skill directory is required");
  }
  const { configFile, errors, format, help, resourceRoot, strict } = options;
  return {
    configFile,
    directories: uniqueDirectories,
    errors,
    format,
    help,
    resourceRoot: resourceRoot === undefined ? undefined : normalize(resolve(process.cwd(), resourceRoot)),
    strict,
  };
}
