import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import path from "node:path";
import { startNoticeMs, startPanelState } from "./multiplayer.mjs";

const upstream = path.resolve(process.env.PITWALL_GANTRY_UPSTREAM || ".sites-runtime/librecorsa-study-20261127/port");
const require = createRequire(path.join(upstream, "package.json"));
const { outputFiles } = await require("esbuild").build({
  entryPoints: [path.join(import.meta.dirname, "start-gantry.ts")],
  nodePaths: [path.join(upstream, "node_modules")],
  bundle: true, write: false, platform: "node", format: "cjs",
});
const mod = { exports: {} };
new Function("module", "exports", "require", outputFiles[0].text)(mod, mod.exports, require);
const { startAspect } = mod.exports;
const sepang = "sepang_practice";
const grid = () => ({ event: { preset: { trackId: sepang } },
  start: { id: "race", lightsStartHostMs: startNoticeMs(sepang, false) }, outAt: 10500 });
const lamps = () => ({ stage: "lights", lightsStartHostMs: startNoticeMs(sepang, true), lightsOutHostMs: 9500 });

test("Sepang pre-start and all five reds use one host clock for direct, warmup and standing restarts", () => {
  for (const r of [grid(), { ...grid(), warmup: lamps() }, { ...grid(), restart: { ...lamps(), method: "standing" } }]) {
    const phase = r.restart ? "racing" : "grid";
    const state = startPanelState(r, phase, 0).startPanel;
    assert.equal(state.at, 5000);
    assert.equal(startAspect(state, -1).text, "");
    for (let t = 0; t < 5000; t += 125) {
      const a = startAspect(state, t);
      assert.equal(a.blue, t % 500 < 250);
      assert.equal(a.text, "Pre-Start");
      assert.equal(a.reds, 0);
    }
    for (let i = 0; i < 5; i++) {
      const time = 5000 + i * 1000;
      const a = startAspect(startPanelState(r, phase, time).startPanel, time);
      assert.deepEqual(a, { text: "", reds: i+1, blue: false, amber: false, green: false });
    }
    assert.equal(startAspect(state, state.end - 1).reds, 5);
    assert.equal(startAspect(state, state.end).reds, 0);
    assert.equal(startPanelState(r, phase, state.end).startPanel, null);
  }
});

test("Formation release, disarming and rolling restarts never start a false red sequence", () => {
  const r = { ...grid(), warmup: { stage: "lap", releaseAt: 2000 } };
  const show = t => startAspect(startPanelState(r, "grid", t).startPanel, t);
  assert.equal(show(1999).green, false);
  assert.equal(show(2000).green, true);
  assert.equal(show(12000).green, false);
  r.panelAbort = { race: "race", at: 40000 };
  assert.equal(show(40000).text, "ABORTED START");
  assert.equal(show(44999).amber, true);
  assert.equal(show(45000).amber, false);
  r.restart = { method: "rolling", stage: "formation" };
  assert.equal(startPanelState(r, "racing", 42000).startPanel, null);
  assert.equal(startPanelState({ ...grid(), timed: {} }, "grid", 500).startPanel, null);
  assert.equal(startPanelState(grid(), "finished", 0).startPanel, null);
  assert.deepEqual(startPanelState({ ...grid(), event: { preset: { trackId: "spa_francorchamps_practice" } } }, "grid", 0), {});
});

test("pit-out dial runs on Sepang time across midnight, independent of race resets", () => {
  const hands = new Map();
  for (const name of ["Hour","Minute","Second"]) {
    hands.set("Sepang_Exit"+name, {
      userData:{clockAxis:[1,0,0],restAngle:.23}, updates:0,
      quaternion:{setFromAxisAngle(axis,a){this.angle=a+.23}},
      updateMatrix(){this.updates++}
    });
  }
  const tick = mod.exports.pitClock({ getObjectByName:id => hands.get(id) });
  const utc=Date.UTC(2026,11,14,16);
  tick(utc-1000);
  assert(Math.abs(hands.get("Sepang_ExitSecond").quaternion.angle-59*Math.PI/30)<1e-8);
  tick(utc);
  tick(utc+999);
  for (const h of hands.values()) {
    assert.equal(h.updates,2);
    assert.equal(h.quaternion.angle,0);
  }
  tick(utc+3.5*3600000);
  assert(Math.abs(hands.get("Sepang_ExitHour").quaternion.angle-3.5*Math.PI/6)<1e-8);
  assert.equal(hands.get("Sepang_ExitMinute").quaternion.angle,Math.PI);
});
