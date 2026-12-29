/**
 * The shared check helper (tests/helpers/check.js, #94): what a test file's
 * exit code and last line are when its checks pass, when one fails (sync and
 * async), when none ran, when finish() is never reached, when a check was not
 * awaited, when some or all checks were skipped, and when the file records a
 * failure itself. Each case is a real child process, since the exit code is
 * the thing under test. (What the runner makes of its counts: run-files.)
 *
 *   bun tests/check-helper.test.js
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChecker } from './helpers/check.js';

const { check, finish } = createChecker();
const helper = path.join(import.meta.dir, 'helpers/check.js');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-check-helper-'));

function runCase(name, source) {
  const file = path.join(scratch, `${name}.js`);
  fs.writeFileSync(file, `import { createChecker } from ${JSON.stringify(helper)};\nconst { check, skip, finish } = createChecker();\n${source}`);
  const run = spawnSync(process.execPath, [file], { encoding: 'utf8' });
  return { status: run.status, output: `${run.stdout}${run.stderr}`, lastLine: run.stdout.trim().split('\n').pop() };
}

try {
  check('passing sync and async checks exit 0', () => {
    const run = runCase('pass', "check('a', () => {}); await check('b', async () => {}); finish();");
    assert.equal(run.status, 0, run.output);
    assert.equal(run.lastLine, '2 passed, 0 failed.');
  });

  check('a failing check exits non-zero, the rest still run and so do finally blocks', () => {
    for (const [name, failing] of [
      ['sync', "check('bad', () => { throw new Error('boom'); });"],
      ['async', "await check('bad', async () => { throw new Error('boom'); });"],
    ]) {
      const run = runCase(name, `try { ${failing} check('good', () => {}); } finally { console.log('cleaned up'); }\nfinish();`);
      assert.equal(run.status, 1, run.output);
      assert.equal(run.lastLine, '1 passed, 1 failed.');
      assert.match(run.output, /❌ bad\n.*boom/);
      assert.match(run.output, /cleaned up/);
    }
  });

  check('with stopAtFailure the first failure ends the file, after its cleanup, and the counts are reported', () => {
    for (const [name, failing] of [
      ['stop-sync', "check('bad', () => { throw new Error('boom'); });"],
      ['stop-async', "await check('bad', async () => { throw new Error('boom'); });"],
    ]) {
      const run = runCase(name, `const stopping = createChecker({ stopAtFailure: true }); { const { check } = stopping; check('first', () => {});
try { ${failing} check('later', () => {}); } finally { console.log('cleaned up'); } }\nstopping.finish(); finish();`);
      assert.equal(run.status, 1, run.output);
      assert.match(run.output, /✅ first/);
      assert.match(run.output, /❌ bad\n.*boom/);
      assert.match(run.output, /cleaned up/);
      assert.doesNotMatch(run.output, /✅ later/);
      assert.match(run.output, /without finish\(\): 1 passed, 1 failed so far/);
    }
  });

  check('a file that checked nothing exits non-zero', () => {
    const run = runCase('none', 'finish();');
    assert.equal(run.status, 1, run.output);
    assert.match(run.output, /no check ran/);
  });

  check('a skipped check is counted apart, and a file that could only skip exits 0', () => {
    const some = runCase('skip-some', "check('a', () => {}); skip('b', 'no such tool'); finish();");
    assert.equal(some.status, 0, some.output);
    assert.equal(some.lastLine, '1 passed, 0 failed, 1 not run.');
    assert.match(some.output, /NOT RUN: b \(no such tool\)/);
    const all = runCase('skip-all', "skip('b', 'no such tool'); finish(); process.exit();");
    assert.equal(all.status, 0, all.output);
    assert.equal(all.lastLine, '0 passed, 0 failed, 1 not run.');
    const failing = runCase('skip-and-fail', "skip('b', 'no such tool'); check('bad', () => { throw new Error('boom'); }); finish();");
    assert.equal(failing.status, 1, failing.output);
  });

  check('a file that ends without finish() exits non-zero', () => {
    const run = runCase('unfinished', "check('a', () => {});");
    assert.equal(run.status, 1, run.output);
    assert.match(run.output, /ended without finish\(\)/);
  });

  check('a check nobody awaited exits non-zero, though it would have passed', () => {
    const run = runCase('pending', "check('slow', async () => { await Bun.sleep(20); }); finish();");
    assert.equal(run.status, 1, run.output);
    assert.match(run.output, /not awaited/);
  });

  check('its lines are printed though the file captures console', () => {
    const run = runCase('captured', "const captured = []; console.log = console.error = (line) => captured.push(line);"
      + " check('good', () => {}); check('bad', () => { throw new Error('boom'); }); finish(); if (captured.length > 0) process.exitCode = 3;");
    assert.equal(run.status, 1, run.output);
    assert.match(run.output, /✅ good/);
    assert.match(run.output, /❌ bad\n.*boom/);
    assert.equal(run.lastLine, '1 passed, 1 failed.');
  });

  check('a failure the file records itself is not cleared', () => {
    const run = runCase('own-failure', "check('a', () => {}); process.exitCode = 1; finish();");
    assert.equal(run.status, 1, run.output);
  });
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
finish();
