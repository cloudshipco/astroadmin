/**
 * What the server says about photos and videos after a publish or a commit
 * (`mediaWarnings`, #105): one it could not remove the location from, or
 * could not check. Shown beside the outcome, in a panel of its own that stays
 * until it is dismissed: a toast is gone in seconds, and two toasts sit on top
 * of each other.
 */

/**
 * Show a response's media warnings, or take away the last response's.
 * @param {{mediaWarnings?: Array<{file: string|null, code: string, message: string}>}} result
 */
export function showMediaWarnings(result) {
  document.querySelector('.media-warnings-panel')?.remove();
  const warnings = Array.isArray(result?.mediaWarnings) ? result.mediaWarnings : [];
  if (warnings.length === 0) return;

  const panel = document.createElement('div');
  panel.className = 'media-warnings-panel';
  panel.setAttribute('role', 'status');

  const closeButton = document.createElement('button');
  closeButton.type = 'button';
  closeButton.className = 'publish-problems-close';
  closeButton.setAttribute('aria-label', 'Dismiss');
  closeButton.textContent = '×';
  closeButton.addEventListener('click', () => panel.remove());

  const list = document.createElement('ul');
  for (const { message } of warnings) {
    const item = document.createElement('li');
    item.textContent = message; // names a file: text, never markup
    list.appendChild(item);
  }
  panel.append(closeButton, list);
  document.body.appendChild(panel);
}
