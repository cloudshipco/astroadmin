/**
 * The test runner (tests/run-unit.js, tests/helpers/run-files.js), driven with
 * throwaway test files: a passing run exits 0 and names every file; a failing
 * file, a hanging one, one killed by a signal and a missing one each fail the
 * run and are named; a timeout ends that file's children and nothing else;
 * a process left behind does not hold the run open; no more than `jobs` run
 * at once, and a serial file runs with nothing beside it; each file has its own
 * TMPDIR; a file that exits 0 without its checks having run, finished and
 * passed fails, and one that skipped them is named as not run; a filter that
 * matches nothing, a bad --jobs and a test file in no list are refused.
 *
 *   bun tests/run-files.test.js
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChecker } from './helpers/check.js';
import { checkerProblems, defaultJobs, listProblems, positiveInteger } from './helpers/run-files.js';

const { check, finish } = createChecker();
const engine = path.join(import.meta.dir, 'helpers/run-files.js');
const runUnit = path.join(import.meta.dir, 'run-unit.js');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-run-files-'));
let runs = 0;

const imported = `import { createChecker } from ${JSON.stringify(path.join(import.meta.dir, 'helpers/check.js'))};\n`;
/** A test file that does `body`, then passes one check. */
const passing = (body = '') => `${imported}${body}\nconst { check, finish } = createChecker(); check('ran', () => {}); finish();\n`;

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Write the files, run the engine on them in a process of its own, as run-unit does. */
function run(files, { names = Object.keys(files), serial = [], jobs = 4, timeoutMs = 60_000, env = {} } = {}) {
  const directory = path.join(scratch, `run-${++runs}`);
  fs.mkdirSync(directory);
  for (const [name, source] of Object.entries(files)) fs.writeFileSync(path.join(directory, `${name}.test.js`), source);
  const driver = path.join(directory, 'driver.js');
  fs.writeFileSync(driver, `import { runFiles } from ${JSON.stringify(engine)};
const { passed, failed, notRun } = await runFiles(${JSON.stringify({ directory, names, serial, jobs, timeoutMs })});
console.log('RESULT ' + JSON.stringify({ passed, failed, notRun }));
process.exitCode = failed.length > 0 ? 1 : 0;\n`);
  const child = spawnSync(process.execPath, [driver], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, GITHUB_ACTIONS: '', ...env } });
  const result = child.stdout.match(/^RESULT (.*)$/m);
  assert.ok(result, `the run ended without a result:\n${child.stdout}${child.stderr}`);
  return { status: child.status, output: child.stdout, directory, ...JSON.parse(result[1]) };
}

/** A test file that records when it started and ended, in a shared log. */
const timeline = path.join(scratch, 'timeline.log');
const timed = (name, ms) => passing(`import fs from 'node:fs';
const note = (event) => fs.appendFileSync(${JSON.stringify(timeline)}, ${JSON.stringify(name)} + ' ' + event + '\\n');
note('start'); await Bun.sleep(${ms}); note('end');`);

/** For each start in the timeline, the names running just after it. */
function runningAtEachStart() {
  const running = new Set();
  const starts = [];
  for (const line of fs.readFileSync(timeline, 'utf8').trim().split('\n')) {
    const [name, event] = line.split(' ');
    if (event === 'end') running.delete(name);
    else {
      running.add(name);
      starts.push({ name, running: [...running] });
    }
  }
  fs.rmSync(timeline);
  return starts;
}

try {
  check('a passing run exits 0 and reports every file', () => {
    const result = run({ one: passing(), two: passing() });
    assert.equal(result.status, 0, result.output);
    assert.deepEqual(result.passed, ['one', 'two']);
    assert.match(result.output, /^ok {3}one /m);
    assert.match(result.output, /2 of 2 files passed, 0 failed, in/);
    assert.doesNotMatch(result.output, /not run/i);
  });

  check('exit code 0 is not a pass: a file that never counted, ended early or hid a failure fails', () => {
    const checker = `${imported}const { check, finish } = createChecker();\n`;
    const result = run({
      silent: "console.log('all fine');",
      early: `${checker}check('a', () => {}); process.exit(0);`,
      hidden: `${checker}check('bad', () => { throw new Error('boom'); }); process.exit(0);`,
      cleared: `${checker}check('bad', () => { throw new Error('boom'); }); finish(); process.exitCode = 0;`,
      'child-only': `import { spawnSync } from 'node:child_process'; import fs from 'node:fs'; import os from 'node:os';
fs.writeFileSync(os.tmpdir() + '/child.js', ${JSON.stringify(passing())});
process.exitCode = spawnSync(process.execPath, [os.tmpdir() + '/child.js'], { stdio: 'inherit' }).status;`,
      good: passing(),
    });
    assert.equal(result.status, 1, result.output);
    assert.deepEqual(result.passed, ['good']);
    assert.deepEqual(result.failed, ['silent', 'early', 'hidden', 'cleared', 'child-only']);
    assert.match(result.output, /FAIL silent .*counted no checks/);
    assert.match(result.output, /FAIL child-only .*counted no checks/);
  });

  check("a file's own children may count checks too: only the file's count is read", () => {
    const result = run({
      parent: passing(`import { spawnSync } from 'node:child_process'; import fs from 'node:fs'; import os from 'node:os';
fs.writeFileSync(os.tmpdir() + '/child.js', ${JSON.stringify(`${imported}const { check, finish } = createChecker(); check('bad', () => { throw new Error('expected'); }); finish();`)});
if (spawnSync(process.execPath, [os.tmpdir() + '/child.js']).status !== 1) process.exitCode = 1;`),
    });
    assert.equal(result.status, 0, result.output);
  });

  check('a file that skipped its checks is named as not run, one that skipped some as passed; neither fails the run', () => {
    const skipping = (more) => `${imported}const { check, skip, finish } = createChecker(); skip('needs a tool', 'not installed'); ${more} finish(); process.exit();`;
    const files = { none: skipping(''), some: skipping("check('a', () => {});"), good: passing() };
    const result = run(files);
    assert.equal(result.status, 0, result.output);
    assert.deepEqual(result.passed, ['some', 'good']);
    assert.deepEqual(result.notRun, ['none']);
    assert.deepEqual(result.failed, []);
    assert.match(result.output, /^NOT RUN none /m);
    assert.match(result.output, /^ok {3}some .*1 check\(s\) not run/m);
    assert.match(result.output, /2 of 3 files passed, 0 failed, 1 not run, in/);
    assert.match(result.output, /^Not run: none \(needs a tool: not installed\)\nSome checks not run: some \(needs a tool: not installed\)$/m);
    assert.match(run(files, { env: { GITHUB_ACTIONS: 'true' } }).output, /^::warning::Not run: none \(needs a tool: not installed\)$/m);
  });

  check('a failing, a killed and a missing file each fail the run and are named, with their output', () => {
    const result = run({
      good: passing(),
      bad: "console.error('the reason it failed'); process.exitCode = 1;",
      killed: "process.kill(process.pid, 'SIGKILL'); await Bun.sleep(10_000);",
    }, { names: ['good', 'bad', 'killed', 'missing'] });
    assert.equal(result.status, 1, result.output);
    assert.deepEqual(result.passed, ['good']);
    assert.deepEqual(result.failed, ['bad', 'killed', 'missing']);
    assert.match(result.output, /--- bad: exit code 1 ---\nthe reason it failed/);
    assert.match(result.output, /FAIL killed .*SIGKILL/);
  });

  check('a hanging file is timed out with the process it started, and nothing else is ended', () => {
    const bystander = spawn('sleep', ['60'], { stdio: 'ignore' });
    try {
      const pidFile = path.join(scratch, 'hanging-child.pid');
      const result = run({
        hangs: `import { spawn } from 'node:child_process'; import fs from 'node:fs';
const child = spawn('sleep', ['60'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
console.log('hanging now'); await Bun.sleep(60_000);`,
        good: passing('await Bun.sleep(50);'),
      }, { timeoutMs: 5000 });
      assert.equal(result.status, 1, result.output);
      assert.deepEqual(result.failed, ['hangs']);
      assert.deepEqual(result.passed, ['good']);
      assert.match(result.output, /FAIL hangs .*timed out after 5s/);
      assert.match(result.output, /hanging now/);
      assert.equal(isAlive(Number(fs.readFileSync(pidFile, 'utf8'))), false, 'the process it started is gone');
      assert.equal(isAlive(bystander.pid), true, 'a process it did not start is still there');
    } finally {
      bystander.kill();
    }
  });

  check('a process a file leaves behind does not hold the run open', () => {
    const pidFile = path.join(scratch, 'left-behind.pid');
    const startedAt = Date.now();
    const result = run({
      leaves: passing(`import { spawn } from 'node:child_process'; import fs from 'node:fs';
const child = spawn('sleep', ['30'], { stdio: 'inherit', detached: true }); child.unref();
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`),
    });
    process.kill(Number(fs.readFileSync(pidFile, 'utf8')));
    assert.equal(result.status, 0, result.output);
    assert.ok(Date.now() - startedAt < 25_000, 'the run did not wait for the 30 s process');
  });

  check('no more than `jobs` files run at once, more than one do, and a serial file runs alone, last', () => {
    const names = ['alone', 'a', 'b', 'c', 'd', 'e'];
    const result = run(Object.fromEntries(names.map((name) => [name, timed(name, 700)])), { jobs: 3, serial: ['alone'] });
    assert.equal(result.status, 0, result.output);
    const starts = runningAtEachStart();
    assert.equal(starts.length, 6);
    const most = Math.max(...starts.map(({ running }) => running.length));
    assert.ok(most > 1 && most <= 3, `${most} at once`);
    assert.deepEqual(starts.at(-1), { name: 'alone', running: ['alone'] });
  });

  check('one job is a serial run in the listed order', () => {
    const result = run({ a: timed('a', 20), b: timed('b', 20), c: timed('c', 20) }, { jobs: 1 });
    assert.equal(result.status, 0, result.output);
    assert.deepEqual(runningAtEachStart(), ['a', 'b', 'c'].map((name) => ({ name, running: [name] })));
  });

  check('each file has a TMPDIR of its own, removed after the run', () => {
    const record = path.join(scratch, 'tmpdirs.log');
    const source = passing(`import fs from 'node:fs'; import os from 'node:os';
if (fs.readdirSync(os.tmpdir()).length > 0) process.exitCode = 1;
fs.writeFileSync(os.tmpdir() + '/leftover', ''); fs.appendFileSync(${JSON.stringify(record)}, os.tmpdir() + '\\n');`);
    const result = run({ a: source, b: source });
    assert.equal(result.status, 0, result.output);
    const directories = fs.readFileSync(record, 'utf8').trim().split('\n');
    assert.equal(new Set(directories).size, 2);
    assert.deepEqual(directories.filter((directory) => fs.existsSync(directory)), []);
  });

  check('run-unit refuses a filter that matches nothing, a bad --jobs and an unknown option', () => {
    for (const [args, message] of [
      [['no-such-test'], /nothing ran/],
      [['--slow', 'no-such-test'], /nothing ran/],
      [['--jobs', '0', 'live-url'], /whole number above 0/],
      [['--jobz', 'live-url'], /Unknown option --jobz/],
    ]) {
      const child = spawnSync(process.execPath, [runUnit, ...args], { encoding: 'utf8' });
      assert.notEqual(child.status, 0, args.join(' '));
      assert.match(child.stdout + child.stderr, message);
    }
    const control = spawnSync(process.execPath, [runUnit, '--jobs', '1', 'live-url'], { encoding: 'utf8' });
    assert.match(control.stdout, /1 of 1 files passed/, control.stdout + control.stderr);
  });

  check('a test file in no list, a listed name with no file and a name listed twice are problems', () => {
    const files = ['a.test.js', 'b.test.js', 'new.test.js', 'helper.js'];
    assert.deepEqual(listProblems({ FAST: ['a', 'b'], SLOW: ['b', 'gone'] }, files), [
      'b is listed more than once (FAST, SLOW)',
      'gone is in SLOW, but tests/gone.test.js does not exist',
      'new.test.js is in no list in tests/run-unit.js',
    ]);
    assert.deepEqual(listProblems({ FAST: ['a', 'b'], SLOW: ['new'] }, files), []);
  });

  check('a test file that keeps its own count is a problem, whether or not it is run; every real one is fine (#94)', () => {
    const importLine = "import { createChecker } from './helpers/check.js';\n";
    assert.deepEqual(checkerProblems({
      'own-count.test.js': 'let passed = 0;\nfinish();\n',
      'mentions-it.test.js': '// createChecker, one day\nfinish();\n',
      'good.test.js': `${importLine}const { check, finish } = createChecker();\nfinish();\n`,
      'helper.js': '',
    }).map((problem) => problem.split(' ')[0]), ['mentions-it.test.js', 'own-count.test.js']);
    const testFiles = fs.readdirSync(import.meta.dir).filter((name) => name.endsWith('.test.js'));
    assert.ok(testFiles.length > 100, 'control: the real files were read');
    assert.deepEqual(checkerProblems(Object.fromEntries(testFiles.map((name) => [name, fs.readFileSync(path.join(import.meta.dir, name), 'utf8')]))), []);
  });

  check('jobs: half the cores, between 1 and 4, and half that on a busy machine, said aloud; a bad number is refused', () => {
    assert.deepEqual([1, 2, 4, 10, 64].map((cores) => defaultJobs(cores, 0)), [1, 1, 2, 4, 4].map((jobs) => ({ jobs, note: null })));
    assert.deepEqual(defaultJobs(10, 10), { jobs: 4, note: null });
    assert.deepEqual(defaultJobs(10, 325), { jobs: 2, note: 'The machine is busy (load 325 on 10 cores): running 2 at a time, not 4.' });
    assert.equal(defaultJobs(2, 50).jobs, 1);
    for (const bad of ['0', '-1', '2.5', 'x', '']) assert.throws(() => positiveInteger(bad, 'jobs'), /jobs must be/);
    assert.equal(positiveInteger('3', 'jobs'), 3);
  });
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
finish();
