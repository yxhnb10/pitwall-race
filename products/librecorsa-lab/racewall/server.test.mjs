import assert from "node:assert/strict";
import test from "node:test";
import { createPreview } from "../preview.mjs";
import { parseInvite } from "./ui/protocol.mjs";

test("private paired seats, telemetry and radio lifecycle", async () => {
  let clock = Date.UTC(2026, 11, 2);
  const server = createPreview(undefined, { now: () => clock });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  const extension = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const request = async (route, { id, token, data, origin = base, method } = {}) => {
    const response = await fetch(base + "/api/racewall/" + route + (id ? "?id=" + id : ""), {
      method: method ?? (data ? "POST" : "GET"),
      headers: { Origin: origin, ...(token && { Authorization: "Bearer " + token }), ...(data && { "Content-Type": "application/json" }) },
      body: data ? JSON.stringify(data) : undefined,
    });
    return { status: response.status, body: response.status === 204 ? null : await response.json(), cors: response.headers.get("access-control-allow-origin") };
  };
  try {
    const circuit = { id: "sepang_practice", lengthM: 5545.21, line: Array.from({ length: 38 }, (_, i) => [i * 18, i * i]) };
    const open = () => request("open", { data: { name: "试跑车手", circuit } });
    assert.equal((await request("open", { data: { name: "外部", circuit }, origin: "https://irrelevant.example" })).status, 403);
    assert.equal((await request("open", { data: { name: "扩展", circuit }, origin: extension })).status, 403);
    const created = await open();
    assert.equal(created.status, 201);
    const { id, driverKey, engineerKey } = created.body;
    const link = base + "/engineer/#" + id + "." + engineerKey;
    assert.deepEqual(parseInvite(link, base), { origin: base, id, key: engineerKey });
    assert.deepEqual(parseInvite(link, extension, true), { origin: base, id, key: engineerKey });
    assert.throws(() => parseInvite(link.replace(base, "https://unrelated.example"), extension, true));
    const driver = { id, token: driverKey };
    const engineer = { id, token: engineerKey };
    const other = await open();
    assert.equal((await request("view", { ...engineer, id: other.body.id })).status, 401);
    assert.equal((await request("view", { id })).status, 401);
    assert.equal((await request("view", driver)).status, 403);
    assert.equal((await request("view", { ...engineer, origin: extension, method: "OPTIONS" })).cors, extension);
    assert.equal((await request("view", { ...engineer, origin: extension })).body.driver, "试跑车手");
    assert.equal((await request("call", { ...engineer, data: { kind: "box" } })).status, 409);
    const raw = { circuit: circuit.id, phase: "driving", epoch: "test:0", mode: "practice", manual: true, location: [20, 25], s: 45,
      speed: 118, gear: -1, lap: 0, sector: 1, temps: [70, 71, 72, 73], wear: [2, 2.3, 3, 4], throttle: .52, brake: .08, pit: false };
    const frame = (seq, extra = {}) => request("frame", { ...driver, data: { ...raw, seq, ...extra } });
    const sight = () => request("view", engineer).then(r => r.body);
    const call = (kind = "box") => request("call", { ...engineer, data: { kind } });
    const ack = (call, state) => request("ack", { ...driver, data: { call, state } });
    assert.equal((await request("frame", { ...engineer, data: { ...raw, seq: 0 } })).status, 403);
    assert.equal((await frame(0, { circuit: "spa_francorchamps_practice" })).status, 400);
    assert.equal((await frame(0)).status, 200);
    assert.equal((await sight()).frame.gear, -1);
    assert.equal((await sight()).frame.lastMs, null);
    assert.deepEqual((await sight()).frame.temps, raw.temps);
    assert.equal((await sight()).frame.ahead, null);
    assert.equal((await call()).status, 201);
    const cue = (await frame(1)).body.pending[0];
    assert.equal(cue.kind, "box");
    assert.equal((await ack(cue.id, "delivered")).body.state, "delivered");
    assert.equal((await ack(cue.id, "confirmed")).body.state, "confirmed");
    assert.equal((await sight()).calls[0].state, "confirmed");
    assert.equal((await call("push")).status, 429);
    clock += 2000;
    await frame(2, { pit: true, inLimitZone: true, pitLimit: 60, limiter: true, speed: 59, lap: 1, lastMs: 94500, lastValid: false,
      field: [{ id: "one", code: "ANT", location: [40, 60] }, { id: "broken", code: "ERR", location: [90000, 10] }],
      splits: { ahead: { driverCode: "ANT", gapS: 1.124, estimated: true }, behind: { driverCode: "MAX", gapS: -.810 } } });
    assert.equal((await sight()).frame.field.length, 1);
    assert.deepEqual((await sight()).frame.ahead, { code: "ANT", estimated: true, gap: 1.124 });
    assert.equal((await sight()).frame.behind, null);
    assert.equal((await sight()).recentLaps[0].valid, false);
    assert.equal((await sight()).events[0].event, "pitIn");
    assert.equal((await sight()).frame.limiter, true);
    await frame(3, { lap: 1 });
    assert.equal((await sight()).events[0].event, "pitOut");
    assert.equal((await call("stay")).status, 201);
    await frame(4, { phase: "paused", lap: 1 });
    assert.equal((await sight()).calls[0].state, "expired");
    assert.equal((await call()).status, 409);
    await frame(5, { phase: "replay", lap: 1 });
    assert.equal((await call()).status, 409);
    await frame(6, { manual: false, lap: 1 });
    assert.equal((await call()).status, 409);
    await frame(7, { epoch: "test:1" });
    assert.equal((await sight()).recentLaps.length, 0);
    assert.equal((await sight()).events[0].event, "restart");
    await frame(2, { speed: 444 });
    assert.equal((await sight()).frame.speed, 118);
    clock += 4000;
    assert.equal((await sight()).live, false);
    assert.equal((await call()).status, 409);
    await frame(8, { epoch: "test:1" });
    assert.equal((await sight()).live, true);
    const tooOld = (await call()).body.call;
    clock += 45000;
    await frame(9, { epoch: "test:1" });
    assert.equal((await ack(tooOld.id, "confirmed")).body.state, "expired");
    assert.equal((await request("close", { ...driver, method: "POST" })).status, 200);
    assert.equal((await sight()).closed, true);
    assert.equal((await frame(10)).status, 410);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
