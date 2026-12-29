/**
 * Runs test files several at a time, each as its own `bun <file>` process
 * (never `bun test`, which sets NODE_ENV=test for every spawned astro build;
 * see CLAUDE.md). tests/run-unit.js holds the lists; this only runs them.
 *
 * Each file gets
 *   - a TMPDIR of its own, removed when it passes, so a test that looks at
 *     what is left in the temporary directory never sees another's files;
 *   - its own process group, so a timeout ends that file and what it started,
 *     and nothing else (a descendant that made its own group is not reached);
 *   - its output in a file, not a pipe: a process it leaves behind cannot hold
 *     the run open;
 *   - a record file (AA_TEST_RECORD) to which createChecker (check.js) writes
 *     its counts. A file passes only when that says its checks ran, finished
 *     and passed; exit code 0 alone is not enough. One whose checks were all
 *     skipped is reported as not run, neither passed nor failed.
 *
 * Not a test file: run-unit does not run it.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Half the cores, at least 1 and at most 4: other work shares the machine.
 * Half that again when the machine already has more to run than cores (its
 * 1-minute load average), which would otherwise push tests past their own
 * deadlines.
 * @returns {{jobs: number, note: string|null}} the note says why there are fewer
 */
export function defaultJobs(cores = os.availableParallelism(), load = os.loadavg()[0]) {
  const usual = Math.max(1, Math.min(4, Math.floor(cores / 2)));
  const jobs = load > cores ? Math.max(1, Math.floor(usual / 2)) : usual;
  if (jobs === usual) return { jobs, note: null };
  return { jobs, note: `The machine is busy (load ${load.toFixed(0)} on ${cores} cores): running ${jobs} at a time, not ${usual}.` };
}

/** A whole number above 0 from an option or environment value; throws otherwise. */
export function positiveInteger(value, name) {
  if (!/^[1-9]\d*$/.test(String(value))) throw new Error(`${name} must be a whole number above 0, not "${value}"`);
  return Number(value);
}

/**
 * What is wrong with the lists: a test file in none or in two of them, or a
 * listed name with no file. Empty when every file is accounted for once.
 * @param {Record<string, string[]>} lists - test names by list name
 * @param {string[]} fileNames - the entries of the tests directory
 * @returns {string[]}
 */
export function listProblems(lists, fileNames) {
  const listsByName = new Map();
  for (const [listName, names] of Object.entries(lists)) {
    for (const name of names) listsByName.set(name, [...(listsByName.get(name) ?? []), listName]);
  }
  const present = new Set(fileNames.filter((name) => name.endsWith('.test.js')).map((name) => name.slice(0, -'.test.js'.length)));
  return [
    ...[...present].filter((name) => !listsByName.has(name)).map((name) => `${name}.test.js is in no list in tests/run-unit.js`),
    ...[...listsByName].filter(([name]) => !present.has(name)).map(([name, inLists]) => `${name} is in ${inLists[0]}, but tests/${name}.test.js does not exist`),
    ...[...listsByName].filter(([, inLists]) => inLists.length > 1).map(([name, inLists]) => `${name} is listed more than once (${inLists.join(', ')})`),
  ].sort();
}

/**
 * The test files that keep their own count of checks. Every one must use
 * createChecker (tests/helpers/check.js), or its last line can read as green
 * after a failure (#94). This says so for every list, also one that is not
 * being run; that a file reaches finish() is read from its record as it runs.
 * @param {Record<string, string>} sources - file contents by file name
 * @returns {string[]}
 */
export function checkerProblems(sources) {
  return Object.entries(sources)
    .filter(([name, source]) => name.endsWith('.test.js') && !/^import \{ createChecker \} from '\.\/helpers\/check\.js';$/m.test(source))
    .map(([name]) => `${name} does not count its checks with createChecker() (tests/helpers/check.js)`)
    .sort();
}

/**
 * What the checkers of process `pid` wrote to its record file.
 * @returns {{problem: string|null, passed: number, skips: string[]}} the
 *   problem is why the file did not pass although it exited 0
 */
function readRecord(recordFile, pid) {
  const lines = fs.existsSync(recordFile) ? fs.readFileSync(recordFile, 'utf8').split('\n').filter(Boolean) : [];
  const records = lines.map((line) => JSON.parse(line)).filter((record) => record.pid === pid);
  const total = (key) => records.reduce((sum, record) => sum + record[key], 0);
  let problem = null;
  if (records.length === 0) problem = 'exit code 0, but it counted no checks with createChecker()';
  else if (total('failed') > 0) problem = `exit code 0, but ${total('failed')} failed`;
  else if (records.some((record) => !record.finished)) problem = 'exit code 0, but it ended without finish()';
  return { problem, passed: total('passed'), skips: records.flatMap((record) => record.skips) };
}

function lastLines(file, count) {
  return fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-count).join('\n');
}

/**
 * Run every file, print one line each and the output of those that failed,
 * then a summary.
 * @param {object} options
 * @param {string} options.directory - where `<name>.test.js` files are
 * @param {string[]} options.names - in starting order
 * @param {string[]} [options.serial] - names (of `names`) to run one at a time, with nothing else running, after the rest
 * @param {number} options.jobs
 * @param {number} options.timeoutMs - per file
 * @returns {Promise<{passed: string[], failed: string[], notRun: string[]}>} every
 *   name is in exactly one of them; `notRun` files skipped all their checks
 */
export async function runFiles({ directory, names, serial = [], jobs, timeoutMs }) {
  // Short: some tools put sockets in TMPDIR, and a socket path has a limit.
  const runDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'aat-'));
  const running = new Map();
  const results = new Map();
  let stopped = false;
  const started = Date.now();

  function killGroup(child) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // It has already exited.
    }
  }

  function runOne(name) {
    return new Promise((resolve) => {
      const temporary = path.join(runDirectory, String(names.indexOf(name)));
      const logFile = `${temporary}.log`;
      const recordFile = `${temporary}.record`;
      fs.mkdirSync(temporary);
      const log = fs.openSync(logFile, 'w');
      const fileStarted = Date.now();
      let timedOut = false;
      let timer = null;
      const settle = (reason, { passed = 0, skips = [] } = {}) => {
        if (results.has(name)) return;
        clearTimeout(timer);
        running.delete(name);
        const seconds = ((Date.now() - fileStarted) / 1000).toFixed(1);
        results.set(name, { reason, logFile, passed, skips });
        const label = reason !== null ? 'FAIL' : passed > 0 ? 'ok  ' : 'NOT RUN';
        const detail = reason ?? (skips.length > 0 ? `${skips.length} check(s) not run` : null);
        console.log(`${label} ${name} (${seconds}s)${detail === null ? '' : `: ${detail}`}`);
        if (reason === null) fs.rmSync(temporary, { recursive: true, force: true });
        resolve();
      };
      const child = spawn(process.execPath, [path.join(directory, `${name}.test.js`)], {
        detached: true,
        stdio: ['ignore', log, log],
        env: { ...process.env, TMPDIR: temporary, AA_TEST_RECORD: recordFile },
      });
      fs.closeSync(log);
      running.set(name, child);
      child.once('error', (error) => settle(`could not start (${error.code || error.message})`));
      child.once('exit', (code, signal) => {
        if (timedOut) settle(`timed out after ${timeoutMs / 1000}s`);
        else if (code !== 0) settle(signal ? `ended by ${signal}` : `exit code ${code}`);
        else {
          const { problem, ...counts } = readRecord(recordFile, child.pid);
          settle(problem, counts);
        }
      });
      timer = setTimeout(() => {
        timedOut = true;
        killGroup(child);
      }, timeoutMs);
    });
  }

  async function runQueue(queue, workers) {
    const waiting = [...queue];
    await Promise.all(Array.from({ length: workers }, async () => {
      while (waiting.length > 0 && !stopped) await runOne(waiting.shift());
    }));
  }

  // The children are in groups of their own, so Ctrl-C does not reach them.
  const stop = (signal) => {
    stopped = true;
    for (const child of running.values()) killGroup(child);
    fs.rmSync(runDirectory, { recursive: true, force: true });
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  const alone = new Set(serial);
  await runQueue(names.filter((name) => !alone.has(name)), jobs);
  await runQueue(names.filter((name) => alone.has(name)), 1);
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);

  const succeeded = names.filter((name) => results.get(name)?.reason === null);
  const passed = succeeded.filter((name) => results.get(name).passed > 0);
  const notRun = succeeded.filter((name) => results.get(name).passed === 0);
  const partly = passed.filter((name) => results.get(name).skips.length > 0);
  const failed = names.filter((name) => results.get(name)?.reason !== null);
  for (const name of failed) {
    const result = results.get(name);
    console.log(`\n--- ${name}: ${result?.reason ?? 'did not run'} ---`);
    if (result) console.log(lastLines(result.logFile, 60));
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(0);
  console.log(`\n${passed.length} of ${names.length} files passed, ${failed.length} failed${notRun.length > 0 ? `, ${notRun.length} not run` : ''}, in ${seconds}s (${jobs} at a time).`);
  const withSkips = (name) => `${name} (${results.get(name).skips.join('; ')})`;
  const skipLines = [
    notRun.length > 0 ? `Not run: ${notRun.map(withSkips).join(', ')}` : null,
    partly.length > 0 ? `Some checks not run: ${partly.map(withSkips).join(', ')}` : null,
  ].filter((line) => line !== null);
  // On GitHub a ::warning:: line is also shown on the run's own page.
  for (const line of skipLines) console.log(`${process.env.GITHUB_ACTIONS === 'true' ? '::warning::' : ''}${line}`);
  if (failed.length > 0) console.log(`Failed: ${failed.join(', ')}\nFull output and temporary files: ${runDirectory}`);
  else fs.rmSync(runDirectory, { recursive: true, force: true });
  return { passed, failed, notRun };
}
