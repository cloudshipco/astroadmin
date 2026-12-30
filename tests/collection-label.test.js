/**
 * Collection labels in the entry picker, the "+ New" option, the new-entry
 * modal and the virtual-page panel (ui/collection-label.js).
 *
 * They were the collection's code name with its first letter raised, so a
 * camelCase name ran together: `announcementBanner` showed as
 * "ANNOUNCEMENTBANNER" (the picker's group headings are upper-cased) and
 * "+ New AnnouncementBanner...". Labels now go through the same humanizeName
 * as field labels. Leaves out nothing: pure functions, no DOM.
 *
 *   bun tests/collection-label.test.js
 */
import assert from 'node:assert/strict';
import { collectionLabel, singularCollectionLabel } from '../ui/collection-label.js';
import { createChecker } from './helpers/check.js';

const { check, finish } = createChecker();

console.log('collectionLabel');
check('camelCase is split into words', () => assert.equal(collectionLabel('announcementBanner'), 'Announcement banner'));
check('three words', () => assert.equal(collectionLabel('signUpForm'), 'Sign up form'));
check('kebab and snake case too', () => assert.equal(collectionLabel('blog-posts'), 'Blog posts'));
check('snake case', () => assert.equal(collectionLabel('team_members'), 'Team members'));
check('a single word is only capitalised', () => assert.equal(collectionLabel('pages'), 'Pages'));
check('an acronym-ish plural is left alone', () => assert.equal(collectionLabel('faqs'), 'Faqs'));

console.log('singularCollectionLabel');
check('a camelCase singular', () => assert.equal(singularCollectionLabel('announcementBanner'), 'Announcement banner'));
check('a plural of several words', () => assert.equal(singularCollectionLabel('blogPosts'), 'Blog post'));
check('-ies', () => assert.equal(singularCollectionLabel('categories'), 'Category'));
check('plain plural', () => assert.equal(singularCollectionLabel('articles'), 'Article'));

finish();
