// Mutation testing for the todo list state machine; run through scripts/mutation.sh.
// The sandbox holds the todo package only, and every mutant faces the whole package suite.
export default {
  mutate: ["packages/todo/extensions/todo/src/list.ts"],
  testRunner: "command",
  commandRunner: { command: "cd packages/todo && node --import tsx --test test/*.test.ts" },
  coverageAnalysis: "off",
  disableTypeChecks: false,
  ignorePatterns: ["/*", "!/packages", "/packages/*", "!/packages/todo"],
  tempDirName: ".stryker-tmp",
  reporters: ["json", "clear-text"],
  clearTextReporter: { reportMutants: false, reportTests: false },
  jsonReporter: { fileName: process.env.STRYKER_REPORT ?? "reports/mutation/stryker.json" },
};
