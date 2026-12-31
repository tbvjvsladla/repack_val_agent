// Loaded into every test file by run.ts. A file that exits on its own, before its event loop has
// drained, would drop the tests it has not run yet and still count as passed.
let drained = false;
process.on('beforeExit', () => {
  drained = true;
});
process.on('exit', (code) => {
  if (!drained && code === 0) {
    process.stderr.write(`${process.argv[1]}: the process ended before all tests had run\n`);
    process.exitCode = 1;
  }
});
