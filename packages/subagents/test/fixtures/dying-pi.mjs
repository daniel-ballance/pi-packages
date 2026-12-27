// fake-pi.mjs, except that the process ends with code 3 after its output packet number DEATH_STEP.
// DEATH=exit ends at once. DEATH=close-input first closes stdin and lives a little longer, so the
// parent's next write fails before the exit code is known.
const { DEATH_STEP, DEATH } = process.env;
const write = process.stdout.write.bind(process.stdout);
const die = () => process.exit(3);
let packets = 0;
process.stdout.write = (...args) => {
  if (packets >= Number(DEATH_STEP)) return true;
  const written = write(...args);
  if (++packets === Number(DEATH_STEP)) {
    if (DEATH === 'exit') die();
    process.on('SIGTERM', die);
    process.stdin.destroy();
    setTimeout(die, 150);
  }
  return written;
};
await import('./fake-pi.mjs');
