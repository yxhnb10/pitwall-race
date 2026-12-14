import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { once } from "node:events";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { proveBluePanel } from "./verify-driver-blue-panel-fixture.mjs";

const release = path.resolve(process.argv[2]);
const preferred = path.join(release, "preview.mjs");
const packageRoot = process.env.PITWALL_EXTRACTED_RACE_ROOT || path.dirname(preferred);
const module = async file => import(pathToFileURL(path.join(packageRoot, file)).href).catch(error => {
  if (process.env.PITWALL_EXTRACTED_RACE_ROOT || error.code !== "ERR_MODULE_NOT_FOUND") throw error;
  return import(new URL(file, import.meta.url));
});
const { createPreview } = await module("preview.mjs");
const { createRacePass } = await module("racewall/pass.mjs");
const { createDriverNumbers } = await module("racewall/driver-numbers.mjs");
const { createRaceRelay } = await module("racewall/multiplayer.mjs");
const { qualifyingEntrant } = await module("racewall/qualifying-grid.mjs");
const { defaults } = await module("racewall/control.mjs");
const { managedContactVersion } = await module("racewall/contact-sync.mjs");
const { loadSafetyLayouts } = await module("racewall/race-safety.mjs");
const { watchCode } = await module("racewall/broadcast-feed.mjs");
const { trackMiniLayout } = await module("racewall/live-timing.mjs");

const origin = "https://race.pitwallf1.tech", host = new URL(origin).host;
const issuer = "https://pitwallf1.tech";
const testUser = (char, name) => ({ subject: char.repeat(43), name, grant: char.toLowerCase().repeat(43) });
const alpha = testUser("A", "Account Alpha"), bravo = testUser("B", "Account Bravo"), charlie = testUser("C", "Account Charlie");
const delta = testUser("D", "Account Delta"), echo = testUser("E", "Account Echo");
const valid = new Map([alpha, bravo, charlie, delta, echo].map(u => [u.grant, u])), codes = new Map(), calls = [];
const checkBluePanels = process.env.PITWALL_VERIFY_BLUE_FLAG === "1";
const fetcher = async (url, req) => {
  const endpoint = new URL(url).pathname.split("/").at(-1), b = JSON.parse(req.body);
  calls.push(endpoint);
  if (endpoint === "exchange") {
    const code = codes.get(b.code);
    if (!code || b.client_id !== code.client || b.redirect_uri !== `${origin}/auth/pitwall/${code.flow}callback`) return new Response("", { status: 403 });
    codes.delete(b.code);
    return Response.json({ issuer, ...code.user, expiresAt: Date.now() + 8 * 60 * 60 * 1000 });
  }
  if (endpoint === "race-driver-access") return Response.json({ active: valid.has(b.grant) });
  if (endpoint === "race-control-access") return Response.json({ active: b.grant === "z".repeat(43) });
  return new Response("", { status: 404 });
};
const temp = mkdtempSync(path.join(os.tmpdir(), "pitwall-driver-number-"));
const file = path.join(temp, "driver-numbers.json"), store = createDriverNumbers(file);
const pass = createRacePass({ origin, fetcher, env: {} });
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.join(release, "web"));
const event = { code: randomBytes(12).toString("base64url"), revision: 1, active: true,
  preset: { ...defaults, name: "车号验收", mode: "multiplayer", ...(checkBluePanels && { sessionType: "race" }) } };
let hostTime = Date.now();
const relay = createRaceRelay(wire, { event: () => event, layouts, ...(checkBluePanels && { now: () => hostTime }) });
const server = createPreview(path.join(release, "web"), { publicOrigin: origin, pass, driverNumbers: store,
  registry: { attachRelay: () => relay } });
server.listen(0, "127.0.0.1");
await once(server, "listening");
const localPort = server.address().port, wsBase = `ws://127.0.0.1:${localPort}`, sockets = [];
const profilePath = "/api/race/driver-number";
const http = (pathname, { method = "GET", body, headers = {} } = {}) => new Promise((resolve, reject) => {
  const req = request({ hostname: "127.0.0.1", port: localPort, path: pathname, method,
    headers: { Host: host, ...headers, ...(body != null && { "content-length": Buffer.byteLength(body) }) } }, res => {
    const parts = [];
    res.on("data", part => parts.push(part));
    res.on("end", () => { const text = Buffer.concat(parts).toString(); resolve({ status: res.statusCode,
      headers: res.headers, body: res.headers["content-type"]?.startsWith("application/json") ? JSON.parse(text) : text }); });
  });
  req.on("error", reject);
  req.end(body);
});
const claimNumber = (cookie, carNumber, from = origin) => http(profilePath, { method: "POST",
  body: JSON.stringify({ carNumber }), headers: { Cookie: cookie, Origin: from, "Content-Type": "application/json" } });
const profile = cookie => http(profilePath, { headers: { ...(cookie && { Cookie: cookie }) } });
const cookieValue = (reply, start) => reply.headers["set-cookie"].find(t => t.startsWith(start)).split(";")[0];
async function login(user, flow = "driver-") {
  const staff = !flow, client = staff ? "pitwall-race-control" : "pitwall-race-driver";
  const first = await http(`/auth/pitwall/${flow}start`, { method: "POST",
    ...(staff ? {} : { body: new URLSearchParams({ event: event.code }).toString() }),
    headers: { Origin: origin, ...(staff ? {} : { "Content-Type": "application/x-www-form-urlencoded" }) } });
  assert.equal(first.status, 303);
  const params = new URL(first.headers.location).searchParams;
  assert.equal(params.get("client_id"), client);
  assert.equal(params.get("redirect_uri"), `${origin}/auth/pitwall/${flow}callback`);
  const prefix = staff ? "__Host-pitwall_race_pass" : "__Host-pitwall_driver_pass";
  const code = randomBytes(32).toString("base64url");
  codes.set(code, { user, flow, client });
  const final = await http(`/auth/pitwall/${flow}callback?` + new URLSearchParams({ code, state: params.get("state") }),
    { headers: { Cookie: cookieValue(first, prefix + "_state=") } });
  assert.equal(final.status, 303);
  assert.equal(final.headers.location, staff ? "/race-control/" : "/drive/?event=" + event.code);
  return cookieValue(final, prefix + "=");
}
function socket(cookie, id = "peer_test_alpha", token = randomBytes(18).toString("hex"), watch = false) {
  const target = new URL(watch ? "/api/race-broadcast" : "/api/race-session", wsBase);
  target.search = new URLSearchParams(watch ? { code: watchCode(event) } :
    { event: event.code, peer: id, token, v: String(wire.PROTOCOL_VERSION), pv: managedContactVersion });
  const ws = new wire.WebSocket(target, { origin, headers: { Host: host, ...(cookie && { Cookie: cookie }) } });
  const state = [], errors = [];
  sockets.push(ws);
  ws.on("message", (data, binary) => { if (!binary) state.push(JSON.parse(data.toString())); });
  ws.on("error", error => errors.push(error.message));
  return { ws, state, errors, id, token };
}
async function until(test, forWhat = "lobby snapshot", intervalMs = 12) {
  for (let i = 0; i < 200; i++) { const value = test(); if (value) return value; await delay(intervalMs); }
  throw Error("Timed out waiting for " + forWhat);
}
async function refused(peer) {
  await until(() => peer.ws.readyState === 3);
  assert.match(peer.errors.join(), /401/);
}
try {
  assert.deepEqual((await profile()).body, { authenticated: false });
  await refused(socket());
  const staff = await login({ ...testUser("Z", "Race Admin"), grant: "z".repeat(43) }, "");
  assert.deepEqual((await profile(staff)).body, { authenticated: false });
  await refused(socket(staff));
  const a = await login(alpha), b = await login(bravo), c = await login(charlie);
  assert.deepEqual((await profile(a)).body, { authenticated: true, name: alpha.name, carNumber: null, taken: [] });
  await refused(socket(a));
  assert.equal((await claimNumber(a, "003", "https://other.example")).status, 403);
  for (const invalid of ["1", "001", "17", "017", "1000", 3, "-0", " 03"]) assert.equal((await claimNumber(a, invalid)).status, 400);
  const aliases = ["003", "03", "3"], number = process.env.PITWALL_VERIFY_BLUE_VICTIM ?? aliases[0];
  assert(aliases.includes(number), "victim fixture supports one of the three exact aliases");
  const distinct = [number, ...aliases.filter(n => n !== number)];
  const claims = await Promise.all([a, b, c].map((cookie, i) => claimNumber(cookie, distinct[i])));
  assert.deepEqual(claims.map(x => [x.status, x.body.carNumber]), distinct.map(carNumber => [200, carNumber]));
  assert.equal((await claimNumber(a, number)).status, 200, "same account same string is idempotent");
  assert.equal((await claimNumber(a, "0003")).status, 400);
  assert.equal((await claimNumber(a, "02")).status, 409, "existing permanent number cannot be replaced");

  const d = await login(delta), e = await login(echo);
  const simultaneous = await Promise.all([claimNumber(d, "077"), claimNumber(e, "077")]);
  assert.deepEqual(simultaneous.map(x => x.status).sort(), [200, 409]);
  const won = simultaneous.find(x => x.status === 200), lost = simultaneous.find(x => x.status === 409);
  assert.equal(won.body.carNumber, "077");
  assert.deepEqual(new Set(lost.body.taken), new Set([...distinct, "077"]));
  const claimWinner = simultaneous[0].status === 200 ? delta : echo, claimLoser = claimWinner === delta ? echo : delta;
  assert.equal((await claimNumber(claimLoser === delta ? d : e, "999")).status, 200);
  const reloaded = createDriverNumbers(file), participants = [...[alpha, bravo, charlie].map((p, i) => [p, distinct[i]]),
    [claimWinner, "077"], [claimLoser, "999"]];
  for (const [account, carNumber] of participants) {
    assert.equal(reloaded.get(account.subject), carNumber, "exact spelling persists across fresh store construction");
    assert.equal((await profile(await login(account))).body.carNumber, carNumber, "new login preserves exact displayed number");
  }
  assert.equal(reloaded.claim(testUser("F", "Account Foxtrot").subject, "077").status, 409,
    "newly constructed store still enforces an exact-number collision");
  assert.deepEqual(new Set(reloaded.taken()), new Set([...distinct, "077", "999"]));
  const driver = socket(a);
  await until(() => driver.state.some(s => s.t === "welcome"));
  driver.ws.send(JSON.stringify({ from: driver.id, ctl: { type: "hello", name: "Untrusted Label", code: "TST", color: "#AABBCC",
    proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION } }));
  const roster = await until(() => relay.inspect().drivers.find(d => d.id === driver.id));
  assert.equal(roster.name, alpha.name);
  assert.equal(roster.carNumber, number);
  assert(!JSON.stringify(roster).includes(alpha.subject));
  const dup = socket(a, "peer_other_browser");
  await until(() => dup.state.some(x => x.t === "pitwall-error"));
  assert.equal(relay.inspect().drivers.length, 1);
  const view = socket(null, undefined, undefined, true);
  await until(() => JSON.stringify(view.state).includes("carNumber"));
  assert.match(JSON.stringify(view.state), /carNumber/);
  assert(!JSON.stringify(view.state).includes(alpha.subject));
  const timedPreset = { qualifyingSeries: event.code };
  assert.equal(qualifyingEntrant({ passIdentity: alpha, id: driver.id, key: driver.token }, timedPreset),
    qualifyingEntrant({ passIdentity: alpha, id: "peer_other_browser", key: randomBytes(18).toString("hex") }, timedPreset));
  const blue = checkBluePanels ? await proveBluePanel({ victim: driver, attacker: socket(b, "peer_test_bravo"), view,
    relay, wire, track: layouts[event.preset.trackId], trackMiniLayout, until, release,
    victimNumber: number, attackerNumber: distinct[1], clock: () => hostTime, advance: dt => { hostTime += dt; },
    privateIds: [alpha.subject, bravo.subject] }) : null;
  valid.delete(alpha.grant);
  assert.deepEqual((await profile(a)).body, { authenticated: false });
  await refused(socket(a, "peer_after_revoke"));
  assert(calls.includes("race-driver-access"));
  const stored = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(Object.keys(stored).length, 5);
  const zero = createDriverNumbers();
  assert.equal(zero.claim(alpha.subject, "000").status, 200);
  assert.equal(zero.claim(bravo.subject, "0").status, 200);
  assert.equal(zero.claim(charlie.subject, "00").status, 200);
  assert.equal(zero.claim(delta.subject, "000").status, 409);
  const result = { ok: true, distinctProfiles: 5, noAnonymousDrivers: true, controlCookieNeverAdmitsDriver: true,
    accountNameAuthoritative: true, sameAccountQualifyingEntry: true, originalDisplayPreserved: true,
    distinctConcurrentClaims: distinct, exactCollisionRejected: "077=077", zeroSpellingsDistinct: ["0", "00", "000"],
    highestAccepted: "999", reservedAliasesRejected: ["001", "017"],
    concurrentExclusiveClaim: true, reconnectAndDiskPersistence: true, sameAccountSecondSeatRejected: true,
    publicWatchCarNumber: true, subjectNotPublic: true, revokedGrantDenied: true, ...(blue && { blue }) };
  writeFileSync(path.join(release, "driver-number-wire-result.json"), JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result));
} finally {
  for (const ws of sockets) ws.terminate();
  server.close();
  await once(server, "close");
  rmSync(file);
  rmdirSync(temp);
}
