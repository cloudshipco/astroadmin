/**
 * Counts a test file's checks, so its last line and exit code cannot say
 * "passed" for a run that failed, or for one that checked nothing (#94).
 *
 *   import { createChecker } from './helpers/check.js';
 *   const { check, skip, finish } = createChecker();
 *   check('adds', () => assert.equal(1 + 1, 2));       // sync: no await needed
 *   await check('loads', async () => { ... });          // async: await it
 *   skip('reads EXIF', 'identify is not installed');    // cannot run here
 *   finish();                                           // last line of the file
 *
 * A failing check prints `❌ name` and its error to stderr and the file goes
 * on. The exit code is non-zero when a check failed, when no check ran, when
 * a check was not awaited, and when the process ends without finish() (it
 * ended early, or the file forgot it). Nothing here calls process.exit, so
 * `finally` blocks and servers' closes still run, and nothing here sets the
 * exit code back to 0, so a failure the file records itself still counts.
 *
 * A check that cannot run here (another platform, a missing tool) is skip()ped,
 * never left out in silence: finish() counts it, and a file that could only
 * skip exits 0, saying so.
 *
 * run-unit gives each file AA_TEST_RECORD, a path to which the counts are
 * written as the process exits. It takes a file's word from there and not from
 * the exit code alone, which an early process.exit(0) makes 0 (under Bun,
 * whatever the exit handler below sets).
 *
 * A file whose checks build on each other's state passes
 * `{ stopAtFailure: true }`: the first failed check then throws, so cleanup
 * runs and the file ends, without finish(), reporting the counts so far.
 *
 * Not a test file: run-unit does not run it.
 */

import { appendFileSync } from 'node:fs';

/**
 * @param {{stopAtFailure?: boolean}} [options]
 * @returns {{
 *   check: (name: string, run: () => unknown) => unknown,
 *   skip: (name: string, reason: string) => void,
 *   finish: () => {passed: number, failed: number, skipped: number},
 * }} `check` returns a promise when `run` does, else undefined.
 */
export function createChecker({ stopAtFailure = false } = {}) {
  let passed = 0;
  let failed = 0;
  const skips = [];
  let pending = 0;
  let finished = false;
  // Kept from now: a test may later replace console's methods to read what
  // the server logs, and a check's line must neither vanish nor be read as one.
  const log = console.log.bind(console);
  const logError = console.error.bind(console);

  const recordFile = process.env.AA_TEST_RECORD;

  process.on('exit', (code) => {
    // The pid tells the file from a child of its own that inherited the path.
    if (recordFile) appendFileSync(recordFile, `${JSON.stringify({ pid: process.pid, passed, failed, skips, finished })}\n`);
    if (finished) return;
    logError(`❌ The file ended without finish(): ${passed} passed, ${failed} failed so far.`);
    if (code === 0) process.exitCode = 1;
  });

  function pass(name) {
    passed++;
    log(`✅ ${name}`);
  }

  function fail(name, error) {
    failed++;
    process.exitCode = 1;
    logError(`❌ ${name}\n   ${error?.stack || error?.message || error}`);
  }

  function failCheck(name, error) {
    fail(name, error);
    if (stopAtFailure) throw new Error(`Stopped: later checks depend on "${name}"`);
  }

  function check(name, run) {
    let result;
    try {
      result = run();
    } catch (error) {
      failCheck(name, error);
      return undefined;
    }
    if (typeof result?.then !== 'function') {
      pass(name);
      return undefined;
    }
    pending++;
    return Promise.resolve(result).then(() => pass(name), (error) => failCheck(name, error)).finally(() => { pending--; });
  }

  function skip(name, reason) {
    skips.push(`${name}: ${reason}`);
    log(`⚠️  NOT RUN: ${name} (${reason})`);
  }

  function finish() {
    finished = true;
    if (pending > 0) fail(`${pending} check(s) were not awaited`, 'finish() ran while they were still running');
    else if (passed + failed + skips.length === 0) fail('no check ran', 'finish() ran and nothing had been checked');
    log(`\n${passed} passed, ${failed} failed${skips.length > 0 ? `, ${skips.length} not run` : ''}.`);
    return { passed, failed, skipped: skips.length };
  }

  return { check, skip, finish };
}
