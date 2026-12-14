import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [upstream, exact, evidence, publicOrigin] = process.argv.slice(2);
assert(upstream && exact && evidence, 'Pass upstream, exact release, evidence file, and optional public origin');
const { chromium } = createRequire(resolve(upstream, 'package.json'))('playwright-core');
let server, browser;
try {
  let origin = publicOrigin;
  if (!origin) {
    const { createPreview } = await import(pathToFileURL(resolve(exact, 'preview.mjs')));
    server = createPreview(resolve(exact, 'web'));
    await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
    origin = `http://127.0.0.1:${server.address().port}`;
  }
  browser = await chromium.launch({channel:'chrome', headless:true});
  const states = [];
  for (const enabled of [true, false]) {
    const page = await browser.newPage();
    const requests = [];
    page.on('request', request => requests.push(request.url()));
    if (!enabled) {
      // Simulate a device that has none of the faces with a test-only stylesheet
      // substitution. The same app bundle must observe the failed CSS loads.
      await page.route('**/assets/game.css', async route => {
        const response = await route.fetch();
        const source = await response.text();
        const body = source.replace(/local\("Formula1[^"]+"\)/g, 'local("PITWALL test font unavailable 6f25")');
        assert.notEqual(body, source);
        await route.fulfill({response,body});
      });
    }
    const response = await page.goto(`${origin}/watch/`, {waitUntil:'domcontentloaded'});
    assert.equal(response.status(), 200);
    await page.getByText('使用裁判台分享的观赛链接，或输入观赛码。',{exact:true}).waitFor();
    const state = await page.evaluate(async () => {
      // Wait for the same two native CSS faces requested by the app.
      await Promise.allSettled([400,700].map(weight => document.fonts.load(`${weight} 16px "PITWALL Local Broadcast"`, 'AB12')));
      const weights = [...document.fonts].filter(font => font.family.includes('PITWALL Local Broadcast'))
        .map(({weight,status}) => ({weight,status}));
      return { active:document.documentElement.hasAttribute('data-pitwall-local-broadcast-font'), weights };
    });
    assert.equal(state.active, enabled, JSON.stringify(state));
    assert(!requests.some(url => /formula1\.com|formula1.*\.(?:woff2?|ttf|otf)/i.test(url)), JSON.stringify(requests));
    states.push({ localFontsAvailable:enabled, ...state });
    await page.close();
  }
  const report = {ok:true,origin,states,networkFontDownloadsFromF1:0};
  await writeFile(resolve(evidence), JSON.stringify(report, null, 2)+'\n');
  console.log(JSON.stringify(report));
} finally {
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise(done=>server.close(done)); }
}
