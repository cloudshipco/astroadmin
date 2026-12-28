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
import { collectionLabel, singularCollectionLabel } from '../ui/collection-label.js';

let failures = 0;
function check(description, actual, expected) {
  if (actual === expected) {
    console.log(`  ok   ${description}`);
  } else {
    failures++;
    console.log(`  FAIL ${description}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

console.log('collectionLabel');
check('camelCase is split into words', collectionLabel('announcementBanner'), 'Announcement banner');
check('three words', collectionLabel('signUpForm'), 'Sign up form');
check('kebab and snake case too', collectionLabel('blog-posts'), 'Blog posts');
check('snake case', collectionLabel('team_members'), 'Team members');
check('a single word is only capitalised', collectionLabel('pages'), 'Pages');
check('an acronym-ish plural is left alone', collectionLabel('faqs'), 'Faqs');

console.log('singularCollectionLabel');
check('a camelCase singular', singularCollectionLabel('announcementBanner'), 'Announcement banner');
check('a plural of several words', singularCollectionLabel('blogPosts'), 'Blog post');
check('-ies', singularCollectionLabel('categories'), 'Category');
check('plain plural', singularCollectionLabel('articles'), 'Article');

if (failures > 0) {
  console.log(`\n${failures} failed`);
  process.exit(1);
}
console.log('\nall passed');
