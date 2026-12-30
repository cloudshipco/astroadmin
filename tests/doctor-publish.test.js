/**
 * astroadmin doctor in the editor: the publish check's own build is scanned
 * for click-to-edit coverage, the latest result is served at
 * /api/doctor/latest, and nothing about it can fail or hold up a publish.
 *
 * Drives the real publish handler against a throwaway Astro site with a bare
 * remote (this repo's Astro builds it). ~10-20 s.
 *
 *   bun tests/doctor-publish.test.js
 */

import assert from 'assert';
import { execFileSync } from 'child_process';
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createChecker } from './helpers/check.js';

const repoRoot = path.resolve(import.meta.dir, '..');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-doctor-publish-'));
const remoteDir = path.join(tempRoot, 'remote.git');
const projectRoot = path.join(tempRoot, 'site');
// The checks' temporary directories go in this test's own folder: in the
// shared one, another process's publish check looks like a leftover (#63).
const checkTmpDir = path.join(tempRoot, 'tmp');
fs.mkdirSync(checkTmpDir);
process.env.TMPDIR = checkTmpDir;

// Must be set before config loads, hence the dynamic imports below.
process.env.ASTROADMIN_PROJECT_ROOT = projectRoot;
process.env.GIT_ENABLED = 'true';
delete process.env.GIT_AUTO_PUSH;

function git(cwd, ...args) {
  return execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf-8' }).trim();
}

function writeFile(root, relativePath, content) {
  const fullPath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
}

function createJsonResponse() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

git(tempRoot, 'init', '-q', '--bare', '-b', 'main', remoteDir);
fs.mkdirSync(projectRoot);
fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(projectRoot, 'node_modules'), 'dir');
writeFile(projectRoot, 'package.json', JSON.stringify({ type: 'module' }));
writeFile(projectRoot, 'astro.config.mjs', 'export default {};\n');
writeFile(projectRoot, 'astroadmin.config.js', "export default { git: { enabled: true, paths: ['src/content/'], allowLocalRemote: true } };\n");
writeFile(projectRoot, '.gitignore', 'node_modules\n.astro\ndist\n');
writeFile(projectRoot, 'src/content.config.ts', `import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

const pages = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/pages' }),
  schema: z.object({ title: z.string(), headline: z.string(), blurb: z.string() }),
});

export const collections = { pages };
`);
writeFile(projectRoot, 'src/content/pages/home.md', '---\ntitle: Example home\nheadline: Welcome to the example site\nblurb: Everything here is an example of something.\n---\n');
// The headline is annotated, the blurb is not, and the title is only in <head>.
writeFile(projectRoot, 'src/pages/index.astro', `---
import { getEntry } from 'astro:content';
const home = await getEntry('pages', 'home');
---
<html><head><title>{home.data.title}</title></head><body>
<h1 data-aa-field="headline">{home.data.headline}</h1>
<p>{home.data.blurb}</p>
<img src="/images/large.png" alt="">
</body></html>
`);
// A large original served as-is: the command-line doctor lists it
// (unoptimised-images); the editor's scan must not.
writeFile(projectRoot, 'public/images/large.png', Buffer.alloc(400 * 1024, 7));

git(projectRoot, 'init', '-q', '-b', 'main');
git(projectRoot, 'config', 'user.name', 'Test');
git(projectRoot, 'config', 'user.email', 'test@example.com');
git(projectRoot, 'add', '-A');
git(projectRoot, 'commit', '-q', '-m', 'initial');
git(projectRoot, 'remote', 'add', 'origin', remoteDir);
git(projectRoot, 'push', '-q', '-u', 'origin', 'main');

const { publishHandler } = await import('../server/api/publish.js');
const { checkHeadWithAstro } = await import('../server/utils/astro-check.js');
const { getConfig } = await import('../server/config.js');
const { default: doctorRouter, getLatestDoctorResult, recordDoctorAfterCheck, resetLatestDoctorResult, outDirFor } = await import('../server/doctor/editor.js');

const { check, finish } = createChecker();

const checkDirsNow = () => fs.readdirSync(checkTmpDir).filter((name) => name.startsWith('astroadmin-check-'));

try {
  console.log('\n🧪 doctor: the editor scans the publish check\'s build\n' + '='.repeat(40));

  await check('the output directory comes from --outDir, else astro.config, else dist', () => {
    assert.equal(outDirFor('bunx --bun astro build --outDir dist', null), 'dist');
    assert.equal(outDirFor('astro build --outDir=out/site', 'ignored'), 'out/site');
    assert.equal(outDirFor('astro build --outDir "my out"', null), 'my out');
    assert.equal(outDirFor('astro build', 'public-build'), 'public-build');
    assert.equal(outDirFor('astro build', null), 'dist');
  });

  await check('a publish records the coverage of the commit it built', async () => {
    resetLatestDoctorResult();
    writeFile(projectRoot, 'src/content/pages/home.md', '---\ntitle: Example home\nheadline: Welcome to the example site\nblurb: Everything here is an example of something else.\n---\n');
    const res = createJsonResponse();
    await publishHandler({ body: { message: 'Content update' } }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.pushed, true);

    const result = getLatestDoctorResult();
    assert.ok(result, 'a result was recorded');
    assert.equal(result.status, 'ok', JSON.stringify(result));
    assert.equal(result.commit, git(projectRoot, 'rev-parse', 'HEAD'));
    assert.deepEqual(result.coverage, { covered: 1, total: 2, byCollection: [{ collection: 'pages', entries: 1, fields: 2, covered: 1 }] });
    assert.ok(result.durationMs < 3000, `the scan took ${result.durationMs} ms`);
    assert.ok(result.results.some((item) => item.id === 'click-to-edit-coverage' && item.severity === 'warn'));
    assert.ok(result.results.every((item) => !('data' in item)), 'the long per-entry lists stay out of the stored result');
    assert.deepEqual(checkDirsNow(), [], 'the check\'s temp dir is still deleted');
  });

  await check('GET /api/doctor/latest serves the recorded result', async () => {
    const app = express();
    app.use('/api/doctor', doctorRouter);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/doctor/latest`);
      const body = await response.json();
      assert.equal(body.success, true);
      assert.equal(body.result.coverage.covered, 1);
      assert.equal(body.result.coverage.total, 2);
    } finally {
      server.close();
    }
  });

  const fullConfig = await getConfig();

  // A scan stand-in that never yields: a synchronous loop, which no timer in
  // the same thread could interrupt.
  const busyScan = path.join(tempRoot, 'busy-scan.js');
  fs.writeFileSync(busyScan, 'while (true) {}\n');
  const isRunning = (pattern) => {
    try {
      return execFileSync('/usr/bin/pgrep', ['-f', pattern], { encoding: 'utf-8' }).trim() !== '';
    } catch {
      return false;
    }
  };

  await check('a scan stuck in a synchronous loop is cut off at its cap, the hook returns, and cleanup runs', async () => {
    resetLatestDoctorResult();
    let hookMs = null;
    let checkDirsDuring = [];
    const result = await checkHeadWithAstro(fullConfig, {
      onBuilt: async (build) => {
        checkDirsDuring = checkDirsNow();
        const hookStartedAt = Date.now();
        await recordDoctorAfterCheck(fullConfig, build, { timeoutMs: 300, scanScript: busyScan });
        hookMs = Date.now() - hookStartedAt;
      },
    });
    assert.equal(result.success, true, result.output);
    assert.equal(getLatestDoctorResult().status, 'unavailable', JSON.stringify(getLatestDoctorResult()));
    assert.match(getLatestDoctorResult().reason, /300 ms/);
    assert.ok(hookMs !== null && hookMs < 300 + 700, `the hook took ${hookMs} ms against a 300 ms cap`);
    assert.equal(checkDirsDuring.length, 1, 'the check\'s temp dir is in the folder looked at (control)');
    assert.deepEqual(checkDirsNow(), [], 'the check\'s worktree was cleaned up');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(isRunning(busyScan), false, 'the stuck scan was killed');
  });

  await check('the real scan under a 10 ms cap is cut off too (the cap covers config reading and scanning)', async () => {
    resetLatestDoctorResult();
    let hookMs = null;
    const result = await checkHeadWithAstro(fullConfig, {
      onBuilt: async (build) => {
        const hookStartedAt = Date.now();
        await recordDoctorAfterCheck(fullConfig, build, { timeoutMs: 10 });
        hookMs = Date.now() - hookStartedAt;
      },
    });
    assert.equal(result.success, true, result.output);
    assert.equal(getLatestDoctorResult().status, 'unavailable', JSON.stringify(getLatestDoctorResult()));
    assert.ok(hookMs < 10 + 500, `the hook took ${hookMs} ms against a 10 ms cap`);
  });

  await check('an error in the scan is "unavailable" with a fixed reason, the error in the server log, never a failed check', async () => {
    resetLatestDoctorResult();
    // The real scan, against a build directory whose site has no content config.
    const bareSite = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-doctor-bare-'));
    const logged = [];
    const realWarn = console.warn;
    console.warn = (...args) => logged.push(args.map(String).join(' '));
    try {
      writeFile(bareSite, 'astro.config.mjs', 'export default {};\n');
      writeFile(bareSite, 'dist/index.html', '<h1>Home</h1>');
      await recordDoctorAfterCheck(fullConfig, { siteDir: bareSite, commit: 'abc', command: 'astro build' });
      const { status, reason } = getLatestDoctorResult();
      assert.equal(status, 'unavailable');
      // Positive control: the scan really failed, for this reason, and the
      // log has its error, path and all.
      const log = logged.join('\n');
      assert.match(log, /content config/i, log);
      assert.ok(log.includes(bareSite) || log.includes(fs.realpathSync(bareSite)), `the log names the site: ${log}`);
      assert.equal(reason, 'The scan could not run; see the server log.');
    } finally {
      console.warn = realWarn;
      fs.rmSync(bareSite, { recursive: true, force: true });
    }
  });

  await check("a check's text naming the scan's directory is replaced; page paths such as /home/about stay", async () => {
    resetLatestDoctorResult();
    // A stand-in scan whose check text names the worktree (a check that one
    // day interpolates a directory) beside an ordinary page path.
    const stubScript = path.join(tempRoot, 'stub-scan.js');
    fs.writeFileSync(stubScript, `const { siteDir } = JSON.parse(process.argv[2]);
process.stdout.write('\\nASTROADMIN_DOCTOR_RESULT ' + JSON.stringify({ ok: { coverage: null, results: [
  { id: 'a', severity: 'warn', message: 'built in ' + siteDir + '/dist', details: ['/home/about: "title" is inside a link'] },
] } }) + '\\n');
`);
    const siteDir = path.join(tempRoot, 'site-check', 'worktree');
    const logged = [];
    const realError = console.error;
    console.error = (...args) => logged.push(args.map(String).join(' '));
    try {
      await recordDoctorAfterCheck(fullConfig, { siteDir, commit: 'abc', command: 'astro build' }, { scanScript: stubScript, timeoutMs: 5000 });
    } finally {
      console.error = realError;
    }
    const result = getLatestDoctorResult();
    assert.equal(result.status, 'ok', JSON.stringify(result));
    assert.equal(result.results[0].message, 'This detail named a server path; see the server log.');
    assert.ok(logged.join('\n').includes(siteDir), 'positive control: the text, directory and all, is in the server log');
    assert.deepEqual(result.results[0].details, ['/home/about: "title" is inside a link'], 'a page path is not mistaken for a server path');
    assert.ok(!JSON.stringify(result).includes(tempRoot), JSON.stringify(result));
  });

  await check('the editor scan leaves out unoptimised-images; the command-line doctor reports it', async () => {
    resetLatestDoctorResult();
    writeFile(projectRoot, 'src/content/pages/home.md', '---\ntitle: Example home\nheadline: Welcome to the example site\nblurb: An example, published to check which checks the editor runs.\n---\n');
    const res = createJsonResponse();
    await publishHandler({ body: { message: 'Content update' } }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const result = getLatestDoctorResult();
    assert.equal(result?.status, 'ok', JSON.stringify(result));
    const ids = result.results.map((item) => item.id);
    assert.ok(ids.includes('click-to-edit-coverage'), `the editor ran the built checks: ${ids}`);
    assert.ok(!ids.includes('unoptimised-images'), `the editor scan has no unoptimised-images result: ${ids}`);

    const { runDoctor } = await import('../server/doctor/index.js');
    const cli = await runDoctor({ projectRoot, phases: ['build', 'built'], loadEntries: async () => ({ entries: [] }) });
    const images = cli.results.find((item) => item.id === 'unoptimised-images');
    assert.equal(images?.severity, 'warn', JSON.stringify(images));
    assert.ok(images.details.join('\n').includes('/: /images/large.png (400 KB)'), images.details.join('\n'));
  });

  await check('the scan reads the commit it built, not an edit made since (an autosave mid-publish)', async () => {
    resetLatestDoctorResult();
    const committed = fs.readFileSync(path.join(projectRoot, 'src/content/pages/home.md'), 'utf-8');
    try {
      // On disk only: the build is of HEAD, whose blurb is what the page shows.
      writeFile(projectRoot, 'src/content/pages/home.md', committed.replace(/blurb: .*/, 'blurb: Typed after the commit and never built.'));
      writeFile(projectRoot, 'src/content/pages/about.md', '---\ntitle: About\nheadline: An uncommitted page\nblurb: Not in the commit.\n---\n');
      const result = await checkHeadWithAstro(fullConfig, { onBuilt: (build) => recordDoctorAfterCheck(fullConfig, build) });
      assert.equal(result.success, true, result.output);
      const recorded = getLatestDoctorResult();
      assert.equal(recorded.status, 'ok', JSON.stringify(recorded));
      assert.deepEqual({ covered: recorded.coverage.covered, total: recorded.coverage.total }, { covered: 1, total: 2 });
      const coverage = recorded.results.find((item) => item.id === 'click-to-edit-coverage');
      assert.doesNotMatch(coverage.details.join('\n'), /not built|no built page/, 'the uncommitted entry is not part of the snapshot');
    } finally {
      fs.writeFileSync(path.join(projectRoot, 'src/content/pages/home.md'), committed);
      fs.rmSync(path.join(projectRoot, 'src/content/pages/about.md'), { force: true });
    }
  });

  await check('even a hook that throws cannot fail the check', async () => {
    const result = await checkHeadWithAstro(fullConfig, { onBuilt: async () => { throw new Error('boom'); } });
    assert.equal(result.success, true, result.output);
  });
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

finish();
