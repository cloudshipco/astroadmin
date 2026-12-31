/**
 * AstroAdmin Astro Integration
 *
 * Provides:
 * 1. Component preview route for non-page collections (testimonials, team, etc.)
 * 2. Block focus script for scrolling to blocks when clicked in admin panel
 * 3. In a build: the originals of public/images/ that CmsImage and CmsVideo
 *    look up stay out of the output (library-images-plugin.js)
 *
 * Usage:
 *   import astroadmin from 'astroadmin/integration';
 *
 *   export default defineConfig({
 *     integrations: [astroadmin()],
 *   });
 */

import { fileURLToPath } from 'url';
import fs from 'fs';
import path from 'path';
import { libraryImagesPlugin } from './library-images-plugin.js';

/**
 * Whether this `astro dev` is the preview AstroAdmin runs for its editor.
 *
 * Both ways AstroAdmin starts the preview give it ASTROADMIN_PROJECT_ROOT,
 * naming the site it serves: `astroadmin dev` sets it before spawning the
 * site's astro (the child inherits it), and the hosted NixOS preview unit
 * has it from the instance's common environment. A developer's own
 * `astro dev` does not, so it is unaffected. The variable must name THIS
 * site's root, so one left exported for another project changes nothing.
 *
 * @param {URL|string} siteRoot - the Astro config's `root`
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function isAstroAdminPreview(siteRoot, env = process.env) {
  const projectRoot = env.ASTROADMIN_PROJECT_ROOT;
  if (typeof projectRoot !== 'string' || projectRoot === '') return false;
  const canonical = (dir) => {
    const resolved = path.resolve(dir);
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  };
  const rootPath = siteRoot instanceof URL ? fileURLToPath(siteRoot) : String(siteRoot);
  return canonical(projectRoot) === canonical(rootPath);
}

/**
 * The host the editor's browser asks the preview for, from the admin's own
 * merged configuration (`preview.url`, else PREVIEW_URL), so it is the URL the
 * admin puts in its iframe. Imported only in the preview AstroAdmin runs:
 * server/config.js reads the project root from the environment.
 *
 * @returns {Promise<string|undefined>} undefined when the URL is not a URL
 */
async function previewHost() {
  const { getConfig } = await import('../server/config.js');
  const { preview } = await getConfig();
  return URL.canParse(preview.url) ? new URL(preview.url).hostname : undefined;
}

/**
 * Script injected into pages during dev mode to handle AstroAdmin postMessages.
 * Enables clicking a block in the admin panel to scroll to it in the preview.
 * Works automatically without requiring site modifications.
 */
export const adminPreviewScript = `
// AstroAdmin preview integration - handles block focus from admin panel
(function() {
  // Only run in iframe (preview context)
  if (window.parent === window) return;

  let currentHighlight = null;

  /**
   * Find block elements using multiple strategies (no site modifications required)
   */
  function findBlocks() {
    // Strategy 1: Explicit data-block-index attributes (best, if site adds them)
    let blocks = document.querySelectorAll('[data-block-index]');
    if (blocks.length > 0) return Array.from(blocks);

    // Strategy 2: Top-level sections (common Astro pattern)
    // Find sections that are direct content blocks, not nav/header/footer
    blocks = Array.from(document.querySelectorAll('section')).filter(section => {
      // Skip if inside nav, header, or footer
      if (section.closest('nav, header, footer')) return false;
      // Skip if nested inside another section (only keep top-level)
      if (section.parentElement.closest('section')) return false;
      return true;
    });
    if (blocks.length > 0) return blocks;

    // Strategy 3: Direct children of main element
    const main = document.querySelector('main');
    if (main) {
      blocks = Array.from(main.children).filter(el =>
        !['NAV', 'HEADER', 'FOOTER', 'SCRIPT', 'STYLE'].includes(el.tagName)
      );
      if (blocks.length > 0) return blocks;
    }

    return [];
  }

  // Map field names to CSS selectors for field-level focus
  const fieldSelectors = {
    heading: 'h1, h2, h3, h4, h5, h6, [class*="heading"]',
    subheading: 'p:first-of-type, [class*="subheading"], [class*="subtitle"]',
    content: '[class*="prose"], [class*="content"]',
    description: '[class*="description"]',
    image: 'img',
    primaryCTA: 'a:first-of-type, button:first-of-type',
    secondaryCTA: 'a:nth-of-type(2), button:nth-of-type(2)',
  };

  // Click-to-edit: a site marks an editable element with data-aa-field="<name>".
  // Clicking it tells the editor to focus that control. A subtle hover
  // affordance shows those elements are clickable in the preview.
  // Style via a stylesheet + a toggle class (not inline styles), so we never
  // clobber or fail to restore a consumer's own inline outline/transition. No
  // transition shorthand either — that would override the tagged element's own.
  const affordance = document.createElement('style');
  affordance.textContent =
    '[data-aa-field]{cursor:pointer}' +
    '[data-aa-field]:hover{outline:2px dashed rgba(59,130,246,.7);outline-offset:3px}' +
    '.aa-highlight{outline:2px solid #3b82f6;outline-offset:3px}';

  // On load, and when Astro's client-side router swaps another page in: that
  // is no load, so this script does not run again, and the swap replaces <head>.
  function pageShown() {
    document.head.appendChild(affordance);
    // For AstroAdmin's entry sync: which page this is.
    window.parent.postMessage({ type: 'pageNavigation', pathname: window.location.pathname }, '*');
  }
  pageShown();
  document.addEventListener('astro:after-swap', pageShown);

  function focusField(el) {
    window.parent.postMessage({ type: 'fieldFocus', field: el.getAttribute('data-aa-field') }, '*');
  }

  // A link the site annotated, or whose own text it annotated, is there to be
  // edited (#47): a click focuses its field, and an "Open" button beside it
  // follows it. Links without an annotation of their own keep navigating.
  function editableLinkAt(target) {
    if (!target || typeof target.closest !== 'function') return null;
    const link = target.closest('a[href]');
    const el = target.closest('[data-aa-field]');
    return link && el && link.contains(el) ? { link, el } : null;
  }

  let openButton = null;
  let openLink = null; // the link the button is beside
  let hideTimer = null;
  let following = false;

  function keepOpenButton() {
    clearTimeout(hideTimer);
    hideTimer = null;
  }

  function hideOpenButton() {
    keepOpenButton();
    if (openButton) openButton.remove();
    openLink = null;
  }

  // Long enough to move the pointer from the link to the button, counted from
  // leaving the link however much the pointer moves after.
  function hideOpenButtonSoon() {
    if (hideTimer === null) hideTimer = setTimeout(hideOpenButton, 600);
  }

  function showOpenButton(link) {
    keepOpenButton();
    if (openLink === link && openButton.isConnected) return;
    if (!openButton) {
      openButton = document.createElement('button');
      openButton.type = 'button';
      openButton.textContent = 'Open \u2197';
      openButton.title = 'Open this link in the preview';
      openButton.setAttribute('data-aa-open-link', '');
      openButton.addEventListener('mouseenter', keepOpenButton);
      openButton.addEventListener('mouseleave', hideOpenButtonSoon);
      openButton.addEventListener('click', (event) => {
        event.stopPropagation();
        const link = openLink;
        hideOpenButton();
        // The link's own click, so its target and the site's router apply.
        following = true;
        try { if (link) link.click(); } finally { following = false; }
      });
    }
    // Every style inline over a reset, so the site's button styles do not
    // apply, and beside <body>, so no selector of the site's counts it.
    openButton.style.cssText = 'all:initial;position:fixed;z-index:2147483647;box-sizing:border-box;' +
      'padding:4px 10px;border-radius:6px;background:#1f2937;color:#fff;cursor:pointer;' +
      'font:500 12px/16px system-ui,sans-serif;white-space:nowrap;box-shadow:0 1px 4px rgba(0,0,0,.35)';
    document.documentElement.appendChild(openButton);
    openLink = link;
    // Above the link's right end, else below it; always inside the window.
    const box = link.getBoundingClientRect();
    const own = openButton.getBoundingClientRect();
    const top = box.top - own.height >= 0 ? box.top - own.height : Math.min(box.bottom, window.innerHeight - own.height);
    const left = Math.max(0, Math.min(box.right - own.width, window.innerWidth - own.width));
    openButton.style.top = top + 'px';
    openButton.style.left = left + 'px';
  }

  // mousemove, not mouseover: a browser sends that for a still pointer too, when
  // the page changes under it, so a mouse left on the page undid a tap.
  document.addEventListener('mousemove', (event) => {
    const found = editableLinkAt(event.target);
    if (found) showOpenButton(found.link);
    else if (openLink && event.target !== openButton) hideOpenButtonSoon();
  });
  window.addEventListener('scroll', hideOpenButton);

  // Captured, so the navigation is cancelled before a client-side router on
  // the page sees the click. A click with a modifier key is the browser's own
  // (a new tab), and so is the one "Open" makes.
  document.addEventListener('click', (event) => {
    if (following || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const found = editableLinkAt(event.target);
    if (!found) return;
    event.preventDefault();
    focusField(found.el);
    showOpenButton(found.link); // there is no hover on a touch screen
  }, true);

  // Any other click inside a link belongs to the link: it navigates as usual
  // and focuses nothing, even when an annotated element holds the link (a
  // Markdown link in a rich-text block, a button in an annotated hero).
  const NAVIGATING_LINK = 'a[href], area[href]';

  document.addEventListener('click', (event) => {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    if (target.closest(NAVIGATING_LINK)) return;
    const el = target.closest('[data-aa-field]');
    if (el) focusField(el);
  });

  // Briefly outline an element when its control is focused/clicked in the editor.
  // One shared timer, cleared on every call, so re-highlighting (even a different
  // element) can't let a stale timeout strip the newer highlight early.
  let highlightTimer = null;
  function highlightEl(el) {
    if (currentHighlight) currentHighlight.classList.remove('aa-highlight');
    if (highlightTimer) clearTimeout(highlightTimer);
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('aa-highlight');
    currentHighlight = el;
    highlightTimer = setTimeout(() => {
      el.classList.remove('aa-highlight');
      if (currentHighlight === el) currentHighlight = null;
      highlightTimer = null;
    }, 1500);
  }

  // Listen for messages from AstroAdmin
  window.addEventListener('message', (event) => {
    // Handle scroll restoration
    if (event.data?.type === 'restoreScroll') {
      window.scrollTo(0, event.data.scrollY);
      return;
    }

    // Highlight an editable element when its control is focused in the editor.
    // Compare the attribute value directly rather than interpolating it into a
    // selector — the field name is untrusted (it comes from the editor) and a
    // value with quotes/brackets/newlines would inject or crash querySelector.
    if (event.data?.type === 'highlightField') {
      const field = event.data.field;
      if (typeof field !== 'string') return;
      const el = Array.prototype.find.call(
        document.querySelectorAll('[data-aa-field]'),
        (e) => e.getAttribute('data-aa-field') === field
      );
      if (el) highlightEl(el);
      return;
    }

    // Handle block focus — reuse the SAME class-based highlight as field focus
    // so the two share one cleanup path (previously block focus used inline
    // styles while field focus used a class, leaving stale highlights when they
    // interleaved).
    if (event.data?.type === 'focusBlock') {
      const { index, fieldName } = event.data;
      const blocks = findBlocks();
      const block = blocks[index];
      if (block) {
        let targetElement = block;
        if (fieldName && fieldSelectors[fieldName]) {
          const specificEl = block.querySelector(fieldSelectors[fieldName]);
          if (specificEl) targetElement = specificEl;
        }
        highlightEl(targetElement);
      }
    }
  });

  // Report scroll position to parent for restoration after refresh
  let scrollTimeout;
  window.addEventListener('scroll', () => {
    clearTimeout(scrollTimeout);
    scrollTimeout = setTimeout(() => {
      window.parent.postMessage({ type: 'scrollPosition', scrollY: window.scrollY }, '*');
    }, 100);
  });
})();
`;

/**
 * AstroAdmin integration for component preview.
 *
 * @param {Object} options - Integration options
 * @param {boolean} [options.enabled=true] - Enable the component preview route
 * @param {boolean} [options.devToolbar=false] - Keep Astro's dev toolbar in
 *   the preview AstroAdmin runs. Off by default, so editors never see it; a
 *   developer's own `astro dev` keeps it either way.
 * @returns {import('astro').AstroIntegration}
 */
export default function astroadminIntegration(options = {}) {
  const { enabled = true, devToolbar = false } = options;
  let resolved; // what astro:config:done says, for the build's Vite plugin

  return {
    name: 'astroadmin',
    hooks: {
      'astro:config:setup': async ({ config, updateConfig, injectRoute, injectScript, command, logger }) => {
        if (command === 'build' && enabled) {
          updateConfig({ vite: { plugins: [libraryImagesPlugin(() => resolved)] } });
        }

        // Only inject in dev mode
        if (command !== 'dev') {
          return;
        }

        if (!enabled) {
          logger.info('AstroAdmin integration disabled');
          return;
        }

        // The editor's preview is for the site's editors, not its developers:
        // hide Astro's dev toolbar there. Only ever turns it OFF, so a site
        // that disabled it stays disabled. A hook sees the config with
        // Astro's defaults applied, so `devToolbar: { enabled: true }` in
        // astro.config cannot be told from the default; a site that wants
        // the toolbar in the preview says so with `astroadmin({ devToolbar: true })`.
        if (!devToolbar && config.devToolbar?.enabled !== false && isAstroAdminPreview(config.root)) {
          updateConfig({ devToolbar: { enabled: false } });
        }

        // Behind a proxy the preview is asked for by its public host, which
        // Vite refuses unless it is listed (#27). Add exactly that host to
        // the site's own list (Vite's merge appends). A site that set `true`
        // allows every host already.
        const allowsEveryHost = config.vite?.server?.allowedHosts === true || config.server?.allowedHosts === true;
        if (!allowsEveryHost && isAstroAdminPreview(config.root)) {
          try {
            const host = await previewHost();
            if (host !== undefined) updateConfig({ vite: { server: { allowedHosts: [host] } } });
          } catch (error) {
            logger.warn(`The preview host was not added to vite.server.allowedHosts: ${error.message}`);
          }
        }

        // Inject block focus script into all pages
        injectScript('page', adminPreviewScript);

        // Get the path to our preview route template
        const previewRoutePath = path.resolve(
          path.dirname(fileURLToPath(import.meta.url)),
          'preview-route.astro'
        );

        // Inject the component preview route
        injectRoute({
          pattern: '/component-preview/[block]/[...slug]',
          entrypoint: previewRoutePath,
        });
      },
      'astro:config:done': ({ config, buildOutput }) => {
        resolved = { config, buildOutput };
      },
    },
  };
}
