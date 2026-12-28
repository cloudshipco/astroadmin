/**
 * The refusal bodies Publish and the commit route send say "committed" only
 * when this request committed something. A publish with nothing new to
 * commit can still be refused (its rebase of earlier local commits
 * conflicts, or its push fails), and then the editor's changes were not
 * committed by it. <1 s.
 *
 *   bun tests/publish-bodies.test.js
 */

import assert from 'assert';
import { createChecker } from './helpers/check.js';

const { conflictBody, localChangesBody, pushFailureBody } = await import('../server/api/publish.js');

const { check, finish } = createChecker();

const commitResult = { commit: 'abc1234', summary: { changes: 1, insertions: 1, deletions: 0 } };
for (const [name, body] of [['conflictBody', conflictBody], ['localChangesBody', localChangesBody], ['pushFailureBody', pushFailureBody]]) {
  check(`${name}: committed says so`, () => {
    const sent = body({ committed: true, commitResult });
    assert.equal(sent.committed, true);
    assert.match(sent.message, /^Your changes are saved and committed, but /);
    assert.deepEqual(sent.commit, { hash: 'abc1234', summary: commitResult.summary });
  });
  check(`${name}: not committed does not claim a commit`, () => {
    const sent = body({ committed: false });
    assert.equal(sent.committed, false);
    assert.equal(sent.commit, null);
    assert.match(sent.message, /^Your changes are saved, but /);
    assert.doesNotMatch(sent.message, /committed/);
  });
}
finish();
