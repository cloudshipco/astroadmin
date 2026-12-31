/**
 * Links in the preview (#47), in Chromium: the script the integration injects,
 * in a real iframe, driven with a real mouse and a touch screen.
 *
 * A click on an annotated link focuses its field and stays on the page; the
 * "Open" button beside it follows it. Any other link still navigates. The
 * button must be reachable: inside the window, on top at its centre, and still
 * there once the pointer has moved to it.
 *
 *   bun tests/preview-links-browser.test.js     (~4 s)
 */

import assert from 'node:assert';
import http from 'node:http';
import { chromium } from 'playwright-core';
import { adminPreviewScript } from '../integration/index.js';
import { launchChromium } from './chromium-path.js';
import { createChecker } from './helpers/check.js';

const SITE_PAGE = `<!doctype html><meta name="viewport" content="width=device-width">
<style>body{margin:0;font:16px sans-serif} button{background:red;width:400px;height:90px} nav{overflow:hidden;padding-left:40px} main{padding:60px 20px 2000px}</style>
<nav><a id="nav" href="/nav" data-aa-field="nav">Menu</a><a id="far" href="/far" data-aa-field="far" style="float:right">Far</a></nav>
<main data-aa-field="body">
  <p id="text">Words with <a id="plain" href="/plain">a plain link</a>.</p>
  <a id="cta" href="/contact" data-aa-field="ctaLabel" style="display:inline-block;padding:12px">Get in touch</a>
  <a id="card" href="/card" style="display:block;margin-top:80px"><h3 id="card-title" data-aa-field="cardTitle">Card</h3><p id="card-rest">Read more</p></a>
</main>
<script>document.addEventListener('click',(e)=>{const a=e.target.closest('a');if(a&&!e.defaultPrevented)window.routed=a.getAttribute('href')})</script>
<script type="module">${adminPreviewScript}</script>`;
const server = http.createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html');
  if (request.url === '/admin') {
    response.end(`<!doctype html><style>body{margin:0}iframe{width:100vw;height:90vh;border:0}</style><script>window.fields=[];addEventListener('message',(e)=>{if(e.data.type==='fieldFocus')fields.push(e.data.field)})</script><iframe id="f" src="/home"></iframe>`);
  } else if (request.url === '/home') response.end(SITE_PAGE);
  else response.end(`<h1>${request.url}</h1>`);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/admin`;

const { check, finish } = createChecker();
let browser;
try {
  browser = await launchChromium(chromium);
  async function open(options = {}) {
    const context = await browser.newContext({ viewport: { width: 700, height: 500 }, ...options });
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    await page.goto(url);
    const frame = page.frames().find((candidate) => candidate.url().endsWith('/home'));
    await frame.waitForSelector('#cta');
    await page.waitForTimeout(100); // the module script
    await page.mouse.move(1, 1); // a pointer left on the page, not on a link
    const button = frame.locator('[data-aa-open-link]');
    /** The button's box, having checked it can be clicked there. */
    const reachable = async () => button.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const inside = box.top >= 0 && box.left >= 0 && box.bottom <= innerHeight && box.right <= innerWidth;
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return { inside, onTop: hit === element, small: box.width < 120 && box.height < 40 };
    });
    return { context, page, frame, button, reachable, fields: () => page.evaluate(() => window.fields), path: () => new URL(page.frames()[1].url()).pathname };
  }
  const GOOD = { inside: true, onTop: true, small: true };

  await check('a click on an annotated link focuses its field and does not navigate', async () => {
    const { context, page, frame, fields, path } = await open();
    await frame.click('#cta');
    await frame.click('#card-title');
    await page.waitForTimeout(150);
    assert.deepEqual(await fields(), ['ctaLabel', 'cardTitle']);
    assert.equal(path(), '/home');
    assert.equal(await frame.evaluate(() => window.routed), undefined, 'a router on the page sees a cancelled click');
    await context.close();
  });

  await check('a link without an annotation of its own navigates, and focuses nothing', async () => {
    for (const [selector, target] of [['#plain', '/plain'], ['#card-rest', '/card']]) {
      const { context, page, frame, fields, path } = await open();
      await frame.click(selector);
      await page.waitForTimeout(200);
      assert.equal(path(), target);
      assert.deepEqual(await fields(), []);
      await context.close();
    }
  });

  await check('"Open" appears on hover, survives the move to it, and follows the link', async () => {
    const { context, page, frame, button, reachable, fields, path } = await open();
    assert.equal(await button.count(), 0, 'nothing until a link is pointed at');
    await frame.hover('#text');
    assert.equal(await button.count(), 0, 'nor for ordinary text');
    await frame.hover('#cta');
    assert.deepEqual(await reachable(), GOOD);
    const box = await button.boundingBox();
    await frame.hover('#text'); // off the link, then back to the button in time
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
    await page.waitForTimeout(800);
    assert.equal(await button.count(), 1);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(200);
    assert.equal(path(), '/contact');
    assert.deepEqual(await fields(), []);
    await context.close();
  });

  await check('it stays inside the window at the page\'s edges, and goes when the pointer leaves', async () => {
    const { context, page, frame, button, reachable } = await open();
    for (const selector of ['#nav', '#far']) {
      await frame.hover(selector);
      assert.deepEqual(await reachable(), GOOD, selector);
    }
    await frame.hover('#text');
    for (let step = 0; step < 16; step += 1) { // a pointer that keeps moving, too
      await page.mouse.move(5 + step, 430);
      await page.waitForTimeout(60);
    }
    assert.equal(await button.count(), 0);
    await context.close();
  });

  await check('on a touch screen a tap edits, and "Open" is then there to tap', async () => {
    const { context, page, frame, button, reachable, fields, path } = await open({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 700 } });
    await frame.tap('#cta');
    await page.waitForTimeout(800);
    assert.deepEqual(await fields(), ['ctaLabel']);
    assert.deepEqual(await reachable(), GOOD);
    await button.tap();
    await page.waitForTimeout(200);
    assert.equal(path(), '/contact');
    await context.close();
  });
} finally {
  await browser?.close();
  server.close();
}
finish();
