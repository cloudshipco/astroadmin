/**
 * A quiet line above the form when the site's repository has changes this
 * editor does not have yet (GET /api/git/behind, #51). It offers nothing: the
 * next publish brings them in, and that is what it says. Asked when the
 * dashboard opens and after a publish.
 */

import { readJson } from './api-response.js';

const NOTICE_CLASS = 'behind-notice';

/** @param {number|null} behind - commits, or null when not known */
export function behindText(behind) {
  if (!behind) return null;
  const changes = behind === 1 ? '1 newer change' : `${behind} newer changes`;
  return `This site has ${changes} from outside this editor, not shown here yet. Publishing brings ${behind === 1 ? 'it' : 'them'} in.`;
}

export async function refreshBehindNotice() {
  let behind = null;
  try {
    const response = await fetch('/api/git/behind');
    if (response.ok) behind = (await readJson(response)).behind;
  } catch {
    // quiet: not knowing is not the editor's problem
  }
  document.querySelector(`.${NOTICE_CLASS}`)?.remove();
  const text = behindText(behind);
  const form = document.getElementById('editorForm');
  if (!text || !form) return;
  const notice = document.createElement('div');
  notice.className = NOTICE_CLASS;
  notice.setAttribute('role', 'status');
  notice.textContent = text;
  form.before(notice);
}

if (typeof document !== 'undefined' && document.querySelector('.editor-panel')) {
  refreshBehindNotice();
  window.addEventListener('astroadmin:published', refreshBehindNotice);
}
