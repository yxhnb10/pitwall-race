import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createPreview, driveMount } from "./preview.mjs";

const [dep, release, out] = process.argv.slice(2).map(v => path.resolve(v));
await mkdir(out, { recursive: true });
const { chromium } = createRequire(path.join(dep, "package.json"))("playwright-core");
const server = createPreview(path.join(release, "web"));
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
const results = [];
let browser;
try {
  browser = await chromium.launch({ channel:"chrome", args:["--no-proxy-server","--enable-gpu","--use-angle=d3d11","--ignore-gpu-blocklist"] });
  for (const [trackId, count] of [["sepang_practice",19],["spa_francorchamps_practice",21]]) {
    const context = await browser.newContext({ viewport:{width:1280,height:800},locale:"en-US" });
    await context.addInitScript(() => {
      localStorage.setItem("bugesera.onboarded", "1");
      localStorage.setItem("bugesera.settings.v1", JSON.stringify({graphics:{quality:"low"},ui:{language:"en"}}));
    });
    await context.route("http*/**", r => r.request().url().startsWith(origin+"/") ? r.continue() : r.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(28000);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    const read = () => page.evaluate(() => window.__labDrivingState());
    const awaitFlag = async flag => (await page.waitForFunction(flag => {
      const s=window.__labDrivingState?.();
      return s?.marshalPanels?.displayed?.find(v=>v.flag===flag) || false;
    }, flag)).jsonValue();
    await page.goto(origin+driveMount+"?proof=1&track="+trackId,{waitUntil:"domcontentloaded"});
    await page.locator("span:visible").filter({hasText:/^press any key to continue$/i}).first().waitFor();
    await page.keyboard.press("Enter");
    await page.waitForFunction(({trackId,count}) => {
      const s = window.__labDrivingState?.();
      return s?.trackId===trackId && s?.assetStatus?.track==="done" && s?.marshalPanels?.ledInstances===count;
    }, {trackId,count});
    await page.getByRole("button",{name:/^drive\b/i}).first().click();
    await page.waitForFunction(() => window.__labDrivingState?.()?.phase==="driving");
    assert((await read()).marshalPanels.displayed.every(p=>p.flag==="off"));
    await page.keyboard.down("ArrowUp");
    await page.waitForFunction(() => window.__labDrivingState?.()?.speed>18);
    await page.keyboard.up("ArrowUp");
    await page.keyboard.down("ArrowDown");
    const yellow=await awaitFlag("yellow");
    const double=await awaitFlag("double");
    await page.keyboard.up("ArrowDown");
    assert.equal(yellow.station,double.station);
    assert(await page.evaluate(n=>window.__labFocusMarshalPanel(n,true),double.station));
    await page.waitForTimeout(300);
    await page.screenshot({path:path.join(out,trackId+"-double-yellow.png")});
    await page.keyboard.down("ArrowUp");
    const green=await awaitFlag("green");
    assert.equal(green.station, double.station % count + 1);
    assert(await page.evaluate(n=>window.__labFocusMarshalPanel(n,true),green.station));
    await page.keyboard.up("ArrowUp");
    await page.screenshot({path:path.join(out,trackId+"-green.png")});
    await page.waitForFunction(()=>window.__labDrivingState?.()?.marshalPanels?.displayed?.every(v=>v.flag==="off")===true);
    assert.deepEqual(errors,[]);
    results.push({trackId,count, yellow: yellow.station, double:double.station, green:green.station, clear:true, errors});
    await context.close();
  }
  await writeFile(path.join(out,"practice-flags-browser-result.json"),JSON.stringify({ok:true,results},null,2)+"\n");
  console.log(JSON.stringify({ok:true,results}));
} finally {
  await browser?.close();
  await new Promise(resolve=>server.close(resolve));
}
