import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import path from "node:path";

const [upstream, out] = process.argv.slice(2);
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const race = "https://race.pitwallf1.tech", main = "https://pitwallf1.tech";
const record = {};
let browser;
try {
  browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--no-proxy-server"] });
  const session = await browser.newContext();
  const page = await session.newPage();
  await page.goto(race + "/race-control/");
  assert.equal((await session.request.get(race + "/api/racecontrol")).status(), 401);
  assert.equal((await session.request.post(race + "/api/racecontrol/issue")).status(), 405);
  assert.equal((await session.request.post(main + "/api/auth/pass/race-control-access", { data: {} })).status(), 404);
  await page.getByRole("button", { name: "使用 PITWALL 通行令牌" }).click();
  await page.waitForURL(url => url.origin === main && url.pathname === "/login", { timeout: 14000 });
  const url = new URL(page.url());
  const back = new URL(url.searchParams.get("returnTo"), main);
  assert.equal(back.pathname, "/api/auth/pass/authorize");
  assert.equal(back.searchParams.get("client_id"), "pitwall-race-control");
  assert.equal(back.searchParams.get("redirect_uri"), race + "/auth/pitwall/callback");
  assert.equal(back.searchParams.get("code_challenge_method"), "S256");
  record.ok = true;
  record.browserReachedMainLogin = true;
  record.anonymousWriteBlocked = true;
  record.independentIssuerRemoved = true;
  record.permissionCheckNotPublic = true;
} catch (error) {
  record.error = String(error.message).replace(/(state|code_challenge)=[\w-]{10,}/g, "$1=[private]");
  process.exitCode = 1;
} finally {
  await browser?.close();
  await writeFile(path.resolve(out, "pitwall-pass-online.json"), JSON.stringify(record, null, 2));
  console.log(JSON.stringify(record));
}
