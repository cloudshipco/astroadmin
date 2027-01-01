/**
 * Runs the tests, each file as its own `bun tests/<name>.test.js` process,
 * several at a time (tests/helpers/run-files.js), and prints one line per
 * file, the output of any that failed, and a summary, which names the files
 * that could not run here (another platform, a missing tool) apart from those
 * that passed. Exits non-zero if a file fails, times out, or ends without its
 * checks finishing, if no file matched, or if a tests/*.test.js file is in
 * none of the lists below or does not count its checks with
 * tests/helpers/check.js.
 *
 *   npm test, npm run test:unit      FAST_TESTS: every change
 *   npm run test:slow                SLOW_TESTS: before a release
 *   npm run test:db                  DB_TESTS: the shelved SQLite store
 *
 *   bun tests/run-unit.js git ui     only files whose name contains a word
 *   bun tests/run-unit.js --slow doctor
 *   bun tests/run-unit.js --jobs 1   one at a time (or ASTROADMIN_TEST_JOBS;
 *                                    default half the cores, at most 4,
 *                                    and half that on a busy machine)
 *
 * A file has 5 minutes (15 for a slow one), or ASTROADMIN_TEST_TIMEOUT_MS.
 *
 * Fast tests build no more than a trivial site. Seven need a browser:
 * image-serving checks in Chromium that an uploaded SVG runs no script, and
 * fails (never skips) without one, image-focal-browser drives the library's
 * focal point panel, image-crop-preview-browser measures the crop previews,
 * new-entry-browser creates entries, blocks and cards in the dashboard,
 * preview-links-browser clicks links in the preview, login-browser signs in, and media-warnings reads the panel of location warnings. All use CHROMIUM_PATH,
 * else a headless shell in Playwright's cache (tests/chromium-path.js); get one with
 * `npx playwright-core install chromium-headless-shell`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkerProblems, defaultJobs, listProblems, positiveInteger, runFiles } from './helpers/run-files.js';

const testsDirectory = path.dirname(fileURLToPath(import.meta.url));

// The longest first, so none of them is left running alone at the end.
const FAST_TESTS = [
  'publish-force-push', 'publish-dirty-checkout', 'publish-sync', 'git-hardening',
  'image-crop-preview-browser', 'image-focal-browser', 'image-serving',
  'git-paths-commit', 'git-nested-repos', 'publish-filters',
  'check-helper', 'run-files',
  'git-commit-route', 'media-location', 'media-metadata', 'new-entry-browser', 'media-warnings',
  'schema-parser-isolation', 'two-zods', 'nested-dates', 'file-object-collection',
  'single-entry', 'card-blocks', 'plain-warnings', 'unrendered-keys', 'library-images-plugin',
  'field-paths', 'dotted-keys', 'single-entry-translations',
  'content-files', 'content-round-trip', 'yaml-version', 'line-endings', 'byte-order-mark', 'serializer-fidelity', 'save-body', 'save-order',
  'file-entry-id', 'file-entry-keys', 'export-files', 'import-files',
  'form-generator', 'collection-label', 'extract-fields', 'untouched-fields', 'untouched-structure',
  'primitive-top-level-array', 'modal-item-save', 'legacy-alt', 'new-block-values', 'new-optional-object', 'literal-fields', 'enum-list', 'unique-ids', 'clean-nullable', 'blank-optional-round-trip', 'refused-blanks',
  'date-round-trip', 'gallery-structural', 'modal-escape', 'modal-scroll-lock',
  'ui-escaping',
  'colour-field', 'text-field-sizing', 'nested-array-indexes',
  'schema-markers', 'date-marker', 'stand-in-marks', 'schema-references',
  'schema-refinements', 'route-detection', 'content-validation',
  'content-problems', 'block-reveal', 'changes-panel-renames', 'entry-urls',
  'content-traversal', 'glob-files', 'file-collection-listing', 'live-url', 'live-status', 'preview-live-link',
  'preview-click', 'login-browser', 'preview-links-browser', 'fields-per-entry', 'commits-behind', 'preview-cache-bust', 'preview-routes',
  'markdown-transforms', 'markdown-body-not-named', 'focus-editor-field',
  'api-basics', 'api-response', 'login-log', 'rate-limit', 'untrusted-proxy', 'trust-proxy-config', 'cross-origin', 'auth',
  'error-paths', 'image-symlink', 'image-picker-astro', 'image-metadata',
  'image-service',
  'video-upload', 'heic-upload', 'git-api', 'git-subdir', 'git-subdir-routes',
  'git-paths-scope', 'git-log-limit', 'git-environment', 'checkout-lock', 'publish-worktrees', 'publish-bodies',
  'publish-message', 'publish-api', 'publish-failure', 'publish-live-status',
  'deploy', 'doctor-coverage', 'doctor-notice',
  'build-failure', 'build-deploy-responses', 'production-build',
];

// Full Astro builds, a real `astro dev`, an npm install, or a long browser run.
const SLOW_TESTS = [
  'publish-check', 'publish-refusal-reasons', 'publish-refusal-paths', 'check-linked-styles', 'astro-bin',
  'cms-image-packed', 'cms-video-packed', 'library-images-check', 'image-astro-fields', 'image-field-astro',
  'component-preview', 'dev-toolbar', 'cli-dev',
  'doctor-cli', 'doctor-publish', 'doctor-static', 'doctor-images', 'doctor-cross-device',
  'autosave-leave-browser', 'stored-keys-browser', 'video-picker-browser', 'dashboard-layout-browser',
];

// Run by `npm run test:db`, which gives each its environment.
const DB_TESTS = ['content-store', 'loader', 'schema-parser-db', 'loader-node'];

// Files that run after the rest, one at a time with nothing beside them.
const SERIAL_REASONS = {
  'cli-dev': 'fixed ports 3727, 3728, 4727 and 4729',
  'component-preview': 'fixed ports 4728 and 4729 (4729 is cli-dev\'s too)',
  'dev-toolbar': 'fixed ports 3741 and 4741-4749',
  'doctor-publish': 'asserts that a scan is cut off within 500-1000 ms',
};

const words = process.argv.slice(2);
function takeOption(name, takesValue) {
  const index = words.indexOf(name);
  if (index === -1) return undefined;
  const [, value] = words.splice(index, takesValue ? 2 : 1);
  return takesValue ? value ?? '' : true;
}

const slow = takeOption('--slow', false) === true;
const jobsOption = takeOption('--jobs', true) ?? process.env.ASTROADMIN_TEST_JOBS;
const { jobs, note } = jobsOption === undefined
  ? defaultJobs()
  : { jobs: positiveInteger(jobsOption, '--jobs / ASTROADMIN_TEST_JOBS'), note: null };
if (note !== null) console.log(note);
const timeoutOption = process.env.ASTROADMIN_TEST_TIMEOUT_MS;
const timeoutMs = timeoutOption === undefined
  ? (slow ? 15 : 5) * 60 * 1000
  : positiveInteger(timeoutOption, 'ASTROADMIN_TEST_TIMEOUT_MS');
const unknownOption = words.find((word) => word.startsWith('-'));
if (unknownOption !== undefined) throw new Error(`Unknown option ${unknownOption}`);

const list = slow ? SLOW_TESTS : FAST_TESTS;
const names = words.length === 0 ? list : list.filter((name) => words.some((word) => name.includes(word)));
if (names.length === 0) {
  console.log(`No ${slow ? 'slow' : 'fast'} test file matched; nothing ran.`);
  process.exitCode = 1;
} else {
  const { failed } = await runFiles({
    directory: testsDirectory, names, serial: Object.keys(SERIAL_REASONS), jobs, timeoutMs,
  });
  if (failed.length > 0) process.exitCode = 1;
}

const fileNames = fs.readdirSync(testsDirectory);
const testSources = Object.fromEntries(fileNames.filter((name) => name.endsWith('.test.js'))
  .map((name) => [name, fs.readFileSync(path.join(testsDirectory, name), 'utf8')]));
const problems = [...listProblems({ FAST_TESTS, SLOW_TESTS, DB_TESTS }, fileNames), ...checkerProblems(testSources)];
if (problems.length > 0) {
  console.log(`\n${problems.join('\n')}`);
  process.exitCode = 1;
}
