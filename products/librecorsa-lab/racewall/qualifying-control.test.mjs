import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createRaceControl, defaults } from "./control.mjs";

async function setup(t, file) {
  const registry = createRaceControl({ file });
  const wire = { WebSocketServer: class { clients = new Set(); close() {} } };
  const relay = registry.attachRelay(wire, {});
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (!registry.public(req, res, url)) registry.manage(req, res, url).then(found => {
      if (!found) res.writeHead(404).end();
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    relay.close();
    return new Promise(resolve => server.close(resolve));
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  const get = relative => fetch(origin + relative).then(reply => reply.json());
  const getControl = () => get("/api/racecontrol");
  const post = async (state, action, data = {}) => {
    const reply = await fetch(origin + "/api/racecontrol", { method: "POST", headers: {
      origin, "content-type": "application/json", "x-race-control-token": state.csrf,
    }, body: JSON.stringify({ revision: state.event?.revision ?? 0,
      qualifyingRevision: state.qualifying?.revision ?? 0, action, ...data }) });
    return { status: reply.status, body: await reply.json() };
  };
  return { getControl, get, post };
}

test("Race Control opts into a separate durable meeting, sourcing public preset without credentials", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pitwall-qualifying-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "event.json");
  const app = await setup(t, file);
  const empty = await app.getControl();
  assert.equal(empty.qualifying, null);
  const created = await app.post(empty, "qualifying-create", {
    name: "八位排位车手", trackId: defaults.trackId, vehicle: "lc26", practiceSegments: [],
    capacity: { q1: 8, q2: 5, q3: 3 },
  });
  assert.equal(created.status, 200);
  const { qualifying } = created.body;
  assert.equal(qualifying.nextStage, "Q1");
  assert.equal(qualifying.revision, 1);
  assert.equal((await app.post(empty, "qualifying-create", {
    name: "过时的请求", trackId: defaults.trackId, vehicle: "lc26",
  })).status, 409);
  const q1 = { ...defaults, name: "排位赛第一节", sessionType: "qualifying", segment: "Q1",
    durationMinutes: 18, qualifyingSeries: qualifying.id };
  assert.equal((await app.post(created.body, "publish", { preset: { ...q1, segment: "Q2" } })).status, 409);
  assert.equal((await app.post(created.body, "publish", { preset: { ...q1, mode: "drill" } })).status, 400);
  const published = await app.post(created.body, "publish", { preset: q1 });
  assert.equal(published.status, 200);
  const driver = await app.get("/api/race-event?code=" + published.body.event.code);
  assert.equal(driver.qualifyingSeries, qualifying.id);
  assert.equal(driver.csrf, undefined);
  assert.equal(driver.qualifying, undefined);
  assert.equal((await app.post(published.body, "qualifying-abandon", { qualifyingId: qualifying.id })).status, 409);

  const restored = await (await setup(t, file)).getControl();
  assert.deepEqual(restored.qualifying, qualifying);
  assert.equal(restored.event.preset.qualifyingSeries, qualifying.id);
  const rejected = await app.post(published.body, "qualifying-lock", { qualifyingId: qualifying.id });
  assert.equal(rejected.status, 409);
  const closed = (await app.post(published.body, "close")).body;
  const abandoned = await app.post(closed, "qualifying-abandon", { qualifyingId: qualifying.id });
  assert.equal(abandoned.body.qualifying.nextStage, "complete");
  assert(JSON.parse(await readFile(file + ".qualifying.json", "utf8")).abandoned);
  const normal = await app.post(abandoned.body, "publish", { preset: { ...defaults, name: "单场排位",
    sessionType: "qualifying", segment: "Q3", durationMinutes: 13 } });
  assert.equal(normal.status, 200, "ordinary Q3 sessions remain independent from qualifying meetings");
  assert.equal(normal.body.event.preset.qualifyingSeries, undefined);
});

test("new full meetings prepare the linked FP on the same invite shape", async t => {
  const app = await setup(t, null);
  const empty = await app.getControl();
  const created = await app.post(empty, "qualifying-create", {
    name: "练习到正赛", trackId: defaults.trackId, vehicle: "lc26",
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.qualifying.nextStage, "FP1");
  assert.deepEqual(created.body.qualifying.practiceSegments, ["FP1"]);
  const preset = { ...defaults, name: "第一练习", sessionType: "practice", segment: "FP1", durationMinutes: 15,
    qualifyingSeries: created.body.qualifying.id };
  assert.equal((await app.post(created.body, "publish", { preset: { ...preset, segment: "FP3" } })).status, 409);
  assert.equal((await app.post(created.body, "publish", { preset: { ...preset, mode: "drill" } })).status, 400);
  const linked = await app.post(created.body, "publish", { preset });
  assert.equal(linked.status, 200);
  assert.deepEqual(await app.get("/api/race-event?code=" + linked.body.event.code), {
    code: linked.body.event.code, revision: linked.body.event.revision, ...linked.body.event.preset,
  });
});

test("tyre rule validates as opt-in for managed formula races only", async t => {
  const app = await setup(t, null);
  const empty = await app.getControl();
  const preset = { ...defaults, name: "方程式正赛", race: { ...defaults.race, tyreRule: { mandatoryCompound: "medium" } } };
  assert.equal((await app.post(empty, "publish", { preset: { ...preset, vehicle: "amg-gt3" } })).status, 400);
  assert.equal((await app.post(empty, "publish", { preset: { ...preset, sessionType: "qualifying",
    segment: "Q1", durationMinutes: 18 } })).status, 400);
  assert.equal((await app.post(empty, "publish", { preset: { ...preset, race: { ...preset.race,
    tyreRule: { mandatoryCompound: "intermediate" } } } })).status, 400);
  const formula = await app.post(empty, "publish", { preset });
  assert.equal(formula.status, 200);
  assert.deepEqual(formula.body.event.preset.race.tyreRule, { mandatoryCompound: "medium" });
  const clean = await app.post(formula.body, "publish", { preset: { ...defaults, name: "普通比赛" } });
  assert.equal(clean.body.event.preset.race.tyreRule, undefined);
  const drill = await app.post(clean.body, "publish", { preset: { ...preset, mode: "drill" } });
  assert.equal(drill.status, 200);
  assert.deepEqual(drill.body.event.preset.race.tyreRule, { mandatoryCompound: "medium" });
});

test("Race Control persists the rescue switch, interval and damage ceiling for managed rooms", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pitwall-tow-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json"), app = await setup(t, file);
  const preset = { ...defaults, name: "救援验证", autoReset: { enabled: false, holdS: 9, damageMax: .37 } };
  for (const input of [{ holdS: -1 }, { enabled: "yes" }, { damageMax: 55 }]) {
    const tested = await app.post(await app.getControl(), "publish", { preset: { ...preset, autoReset: input } });
    assert.equal(tested.status, 400);
  }
  const saved = await app.post(await app.getControl(), "publish", { preset });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.event.preset.autoReset, preset.autoReset);
  assert.deepEqual((await (await setup(t, file)).getControl()).event.preset.autoReset, preset.autoReset);
});

test("AI strengths are drawn by the server for each drill and survive reopening the saved setup", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pitwall-drill-skills-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "event.json"), app = await setup(t, file);
  const empty = await app.getControl();
  const preset = { ...defaults, name: "不同难度的 AI 演练", mode: "drill", aiSkill: 7,
    drillSkills: Array(24).fill(7), race: { ...defaults.race, opponents: 24 } };
  const published = await app.post(empty, "publish", { preset });
  assert.equal(published.status, 200);
  const { event, live } = published.body, skills = event.preset.drillSkills;
  assert.equal(skills.length, 24);
  assert(skills.every(skill => Number.isInteger(skill) && skill >= 80 && skill <= 100));
  assert(new Set(skills).size > 1);
  assert.deepEqual(live.drivers.map(d => d.aiSkill), skills);
  const restarted = await setup(t, file);
  assert.deepEqual((await restarted.getControl()).live.drivers.map(d => d.aiSkill), skills);
  const next = await app.post(published.body, "publish", { preset });
  assert.equal(next.status, 200);
  assert.notDeepEqual(next.body.event.preset.drillSkills, skills);
});
