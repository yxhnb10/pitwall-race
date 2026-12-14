import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createTimingDecoder } from './racewall/ui/live-timing.mjs';

// This test does not inject any vehicle telemetry or marshal state. The same
// real LC26 Sim object drives both the runner's HUD and the remote Watch socket.
const [stockArg, releaseArg, evidenceArg, archiveArg] = process.argv.slice(2);
assert(stockArg && releaseArg && evidenceArg,
  'Pass upstream checkout, built or exactly extracted release directory, evidence directory, optional archive');
const [stock, release, evidence] = [stockArg, releaseArg, evidenceArg].map(arg => path.resolve(arg));
const prepack = process.env.PITWALL_HALO_PREPACK === '1';
assert(!(prepack && archiveArg), 'Archive proof requires its own server and full flag path');
const moduleAt = name => import(pathToFileURL(path.join(prepack ? import.meta.dirname : release, name)).href);
let archiveSha256;
if (archiveArg) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(archiveArg)) hash.update(chunk);
  archiveSha256 = hash.digest('hex');
  assert.equal((await readFile(path.join(release, '.exact-extracted-sha256'), 'utf8')).trim(), archiveSha256);
}
const { chromium } = createRequire(path.join(stock, 'package.json'))('playwright-core');
const wire = createRequire(import.meta.url)(path.join(release, 'race-runtime.cjs'));
const [{ createPreview }, { createRaceControl }] = await Promise.all([
  moduleAt('preview.mjs'), moduleAt('racewall/control.mjs'),
]);
const scratch = await mkdtemp(path.join(tmpdir(), 'pitwall-native-halo-path-'));
await mkdir(evidence, { recursive: true });
const listen = (server, port = 0) => new Promise((done, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => done(server.address().port));
});
const close = server => new Promise(done => server.close(done));
const slot = createServer(), port = await listen(slot);
await close(slot);
const origin = `http://127.0.0.1:${port}`;
const registry = createRaceControl({ file: path.join(scratch, 'race.json'), publicOrigin: origin });
const game = createPreview(path.join(release, 'web'), { registry });
const control = createPreview(path.join(release, 'web'), { registry, controlOnly: true });
await listen(game, port);
const adminOrigin = `http://127.0.0.1:${await listen(control)}`;
const driver = 'ai_1', carCount = 3;
const telemetryTimeout = Number(process.env.PITWALL_LIVE_HALO_TIMEOUT_MS ?? 100_000);
assert(Number.isSafeInteger(telemetryTimeout) && telemetryTimeout > 0);
const proof = { ok: false, ...(archiveSha256 && { archiveSha256 }), driver, carCount, errors: [] };
const recent = [], observed = { basePackets: 0, hybridPackets: 0, positive: 0, negative: 0, zeroPower: 0, throttle: 0, brake: 0 };
const stateMemory = new wire.StateInfoMemory(), decodeTiming = createTimingDecoder();
let timing, readerSockets = 0, browser, watch;
const button = (page, name) => page.getByRole('button', { name, exact: true });
const until = async (fn, name, timeout = 30_000) => {
  const end = performance.now() + timeout;
  do { const result = await fn(); if (result) return result; await delay(70); } while (performance.now() < end);
  throw Error(`${name}: ${JSON.stringify({ readerSockets, observed, recent: recent.slice(-3) })}`);
};
const monitor = page => page.on('pageerror', error => proof.errors.push(error.message));
const browserSetup = () => {
  localStorage.setItem('bugesera.onboarded', '1');
  localStorage.setItem('bugesera.settings.v1', JSON.stringify({ graphics: { quality: 'low' }, ui: { language: 'en' } }));
};

function receive(payload) {
  if (typeof payload === 'string') {
    if (!payload.startsWith('{')) return;
    const next = decodeTiming(JSON.parse(payload));
    if (next) timing = next;
    return;
  }
  for (let off = 0; off + 2 <= payload.length;) {
    const size = payload.readUInt16LE(off); off += 2;
    if (!size || off + size > payload.length) break;
    const decoded = wire.decodeState(payload.subarray(off, off + size), stateMemory); off += size;
    if (!decoded.ok) continue;
    const packet = decoded.packet;
    if (decoded.info) stateMemory.set(packet.peerId, decoded.info);
    if (packet.peerId !== driver) continue;
    ++observed.basePackets;
    if (!Array.isArray(packet.halo)) continue;
    ++observed.hybridPackets;
    const [power, soc, modes, turn, direction] = packet.halo;
    const throttle = Number.isFinite(packet.throttle) ? Math.round(packet.throttle * 100) : null;
    const brake = Number.isFinite(packet.brake) ? Math.round(packet.brake * 100) : null;
    if (power > 0) ++observed.positive;
    if (power < 0) ++observed.negative;
    if (power === 0) ++observed.zeroPower;
    if (throttle > 0) ++observed.throttle;
    if (brake > 0) ++observed.brake;
    recent.push({ at: performance.now(), timeMs: packet.timestampMs, power, soc, throttle, brake, modes, turn, direction });
    if (recent.length > 300) recent.shift();
  }
}

async function hud() {
  return await watch.evaluate(() => {
    const instrument = document.querySelector('.broadcast-cockpit');
    const state = window.__labDrivingState?.()?.broadcast;
    if (!instrument || state?.rendered !== 'ai_1' || state.camera !== 'tv_pod') return null;
    const get = (id, attr) => instrument.querySelector(`[data-halo-piece="${id}"]`)?.getAttribute(attr) ?? null;
    const num = (id, attr) => { const value = get(id, attr); return value === null ? null : Number(value); };
    return { power: num('deploy', 'data-power-kw'), rechargeSignedPower: num('recharge', 'data-power-kw'),
      deploying: get('deploy', 'data-active'), recharging: get('recharge', 'data-active'),
      soc: num('battery', 'data-battery-percent'), throttle: num('throttle', 'data-percent'), brake: num('brake', 'data-percent') };
  });
}

try {
  browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--no-proxy-server', '--enable-gpu', '--use-angle=d3d11', '--ignore-gpu-blocklist',
      '--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 780 } });
  const admin = await context.newPage();
  monitor(admin);
  await admin.goto(adminOrigin);
  await admin.getByLabel('赛事类型').selectOption('drill');
  if (await admin.locator('#aiStart').count()) await admin.getByLabel('演练发车程序').selectOption('direct');
  await admin.getByLabel('赛事名称').fill('真实 Halo 遥测联调');
  await admin.getByLabel('赛道布局').selectOption('rwanda_official_short');
  await admin.getByLabel('AI 车手数量').fill(String(carCount));
  await admin.getByLabel('正赛圈数').fill('3');
  if (await admin.locator('#vehicle option[value=lc26]').count()) await admin.locator('#vehicle').selectOption('lc26');
  await button(admin, '发布给车手').click();
  const runnerLink = admin.getByRole('link', { name: /打开 AI 演练运行窗口/ });
  await runnerLink.waitFor();
  const driverUrl = new URL(await runnerLink.getAttribute('href'), adminOrigin);
  driverUrl.searchParams.set('proof', '1');
  const runner = await context.newPage();
  await runner.addInitScript(browserSetup);
  monitor(runner);
  await runner.bringToFront();
  await runner.goto(driverUrl.href, { waitUntil: 'domcontentloaded' });
  await runner.waitForFunction(() => window.__labDrivingState?.()?.assetsReady, null, { timeout: 105_000 });
  await runner.keyboard.press('Enter');
  await button(runner, '启用观赛窗口').click();
  await admin.getByText(`${carCount} 辆 AI 赛车已准备`, { exact: false }).waitFor({ timeout: 90_000 });
  const watchUrl = new URL(await admin.getByRole('link', { name: /打开比赛转播/ }).getAttribute('href'), adminOrigin);
  assert.notEqual(watchUrl.searchParams.get('code'), driverUrl.searchParams.get('event'));
  watchUrl.searchParams.set('proof', '1');
  watch = await browser.newPage({ viewport: { width: 1366, height: 840 } });
  monitor(watch);
  watch.on('websocket', socket => {
    if (new URL(socket.url()).pathname !== '/api/race-broadcast') return;
    ++readerSockets;
    socket.on('framereceived', ({ payload }) => {
      try { receive(payload); } catch (error) { proof.errors.push(error.message); }
    });
  });
  await watch.addInitScript(browserSetup);
  await watch.goto(watchUrl.href, { waitUntil: 'domcontentloaded' });
  await button(admin, '同步发车').click();
  await watch.waitForFunction(() => window.__labDrivingState?.()?.broadcast?.rendered, null, { timeout: 105_000 });
  await button(watch, '跟拍 AI 01').press('Enter');
  await button(watch, '车载').press('Enter');
  await runner.waitForFunction(() => window.__labDrivingState?.()?.drill?.phase === 'racing');

  const measured = {};
  await until(async () => {
    const current = await hud();
    if (!current || !Number.isInteger(current.power)) return null;
    const stage = current.power > 0 ? 'deploy' : current.power < 0 ? 'recharge' : null;
    if (current.rechargeSignedPower !== current.power || current.deploying !== String(current.power > 0) ||
        current.recharging !== String(current.power < 0) || current.soc === null || current.throttle === null || current.brake === null) return null;
    const wireSource = recent.findLast(row => performance.now() - row.at <= 2000 && row.power === current.power &&
      row.soc === current.soc && row.throttle === current.throttle && row.brake === current.brake);
    if (!wireSource) return null;
    if (stage && !measured[stage]) {
      measured[stage] = { displayed: current, wire: wireSource };
      await watch.screenshot({ path: path.join(evidence, `watch-halo-${stage}.png`), animations: 'disabled' });
    }
    if (current.brake > 0 && !measured.braking) measured.braking = { displayed: current, wire: wireSource };
    return measured.deploy && measured.recharge && measured.braking ? measured : null;
  }, 'native acceleration and regeneration appear on Watch with matching signed power, battery and unchanged pedal samples', telemetryTimeout);
  assert(observed.positive > 0 && observed.negative > 0 && observed.throttle > 0 && observed.brake > 0);
  assert(measured.recharge.displayed.recharging === 'true' && measured.deploy.displayed.deploying === 'true');
  proof.nativeWire = { samples: observed, ...measured, readerSockets };

  // Force the live server to change its official neutralization state using
  // the same Race Control action a user takes; assert wire and under-lap slot.
  if (!prepack) {
    const underLap = '.race-pylon-session + .race-pylon-flag';
    const visibleSlot = watch.locator(`${underLap}[data-tone="vsc"]`);
    await admin.locator('#live-vsc').click();
    await until(() => timing?.flag === 'vsc', 'Race Control VSC reaches the public wire');
    await visibleSlot.locator('.broadcast-flag[data-flag="vsc"]').filter({ hasText: '虚拟安全车（VSC）' }).waitFor({ state: 'attached' });
    await visibleSlot.locator('.race-pylon-flag-visual').waitFor();
    const placement = await visibleSlot.evaluate(el => {
      const lap = el.previousElementSibling;
      return Boolean(lap && el.getBoundingClientRect().top >= lap.getBoundingClientRect().bottom - 1);
    });
    assert(placement, 'flag lives beneath the timing-tower lap count');
    assert.equal(await watch.locator('.race-tv-control').count(), 0, 'flag does not replace a race-control investigation overlay');
    await watch.screenshot({ path: path.join(evidence, 'watch-pylon-vsc.png'), animations: 'disabled' });
    proof.flag = { vsc: true, underLap: true, noTopOverlay: true };
  }
  assert.deepEqual(proof.errors, []);
  proof.ok = true;
} catch (error) {
  proof.failure = error.stack ?? error.message;
  proof.nativeWire = { ...proof.nativeWire, samples: observed, readerSockets };
  if (watch) await watch.screenshot({ path: path.join(evidence, 'watch-halo-failure.png'), animations: 'disabled' }).catch(() => {});
  throw error;
} finally {
  await writeFile(path.join(evidence, 'live-halo-path-result.json'), JSON.stringify(proof, null, 2) + '\n');
  await browser?.close();
  await Promise.all([close(game), close(control)]);
}
console.log(JSON.stringify({ ok: proof.ok, archiveSha256, nativeWire: proof.nativeWire, flag: proof.flag }));
