import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { writeFile } from "node:fs/promises";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";
import { safetyCarContactPose } from "./racewall/safety-car.mjs";
import { createSafetyCarContact } from "./racewall/safety-car-contact.mjs";
import { projectSafetyCarPose, safetyCarPoseHorizonMs } from "./racewall/safety-car-pose.mjs";

const [upstream, candidate] = process.argv.slice(2);
assert(upstream && candidate, "Usage: node verify-safety-car-contact.mjs <upstream> <candidate>");
const release = path.resolve(candidate), product = import.meta.dirname;
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const { build } = createRequire(path.resolve(upstream, "package.json"))("esbuild");
const { outputFiles: [ui] } = await build({ entryPoints: [path.join(product, "racewall/safety-car-motion.ts")],
  bundle: true, format: "esm", write: false, logLevel: "error" });
const { createSafetyCarMotion, createDriverSafetyCarMotion } = await import("data:text/javascript;base64," + Buffer.from(ui.contents).toString("base64"));
const layouts = loadSafetyLayouts(path.join(release, "web"));
const scRig = wire.raceContactSpec("amg-gt3"), details = [];
const t0 = 15_000;

for (const [track, layout] of Object.entries(layouts)) {
  for (const route of ["track", "enter", "exit"]) {
    const room = { layout, sc: { route, roadM: 160, pitM: layout.merge - 87,
      speed: route === "track" ? 24 : 14, updatedAt: t0 } };
    const source = safetyCarContactPose(room);
    const copy = structuredClone(room.sc);
    assert(source && source.at === t0 && Number.isFinite(source.yawRate) && Number.isFinite(source.verticalMs));
    const outputs = {};
    for (const vehicle of ["lc26", "lc25", "amg-gt3"]) {
      const rig = wire.raceContactSpec(vehicle);
      const driver = `peer_${vehicle}`, events = [];
      const contact = createSafetyCarContact(wire.resolveCarToCarObbCollision, rig, scRig);
      const emit = hit => events.push(hit);
      const bumperGap = rig.halfLengthM + scRig.halfLengthM + (rig.centreAheadM ?? 0) - (scRig.centreAheadM ?? 0);
      const packet = (t, gap, speed, side = 0, deck = 0) => {
        const sc = projectSafetyCarPose(source, t);
        assert(sc);
        return { timestampMs: t, pos: [sc.x - gap * sc.fwdX + side * sc.fwdZ, sc.y + deck, sc.z - gap * sc.fwdZ - side * sc.fwdX],
          quat: [0, Math.sin(sc.yaw / 2), 0, Math.cos(sc.yaw / 2)], linVel: [speed * sc.fwdX, 0, speed * sc.fwdZ], angVel: [0, 0, 0] };
      };
      const sample = (p, sourcePose = source, now = p.timestampMs + 25, epoch = 1) =>
        contact.add({ driver, packet: p, now, pose: sourcePose, epoch, emit });
      const speed = source.speed / 3.6 + 30;
      sample(packet(t0 + 20, bumperGap + .32, speed));
      sample(packet(t0 + 42, bumperGap - .34, speed));
      assert.equal(events.length, 1, [track, route, vehicle].join("/"));
      const h = events[0];
      assert(h.id.startsWith("sc:") && h.peerId === "safety-car" && h.closingMs > 18);
      assert(Math.hypot(h.dx, h.dz) <= .120001 && Math.hypot(h.dvx, h.dvz) <= 60.000001 && Math.abs(h.dyaw) <= 6);
      const sc = projectSafetyCarPose(source, t0 + 42);
      assert(h.dvx * sc.fwdX + h.dvz * sc.fwdZ < -12, "actual impact slows the trailing race car");
      // Still touching: a repeat is allowed only as a bounded position correction.
      sample(packet(t0 + 68, bumperGap - .55, source.speed / 3.6 + 5));
      sample(packet(t0 + 125, bumperGap - .86, source.speed / 3.6 + 5));
      assert(events.length >= 1 && events.slice(1).every(item => item.closingMs === 0 && item.dvx === 0 && item.dvz === 0));
      assert.deepEqual(room.sc, copy, "the kinematic steward route does not respond to a car impact");

      contact.clear(); events.length = 0;
      const clearance = rig.halfWidthM + scRig.halfWidthM + .35;
      sample(packet(t0 + 20, bumperGap + .25, speed, clearance));
      sample(packet(t0 + 45, bumperGap - .32, speed, clearance));
      assert.equal(events.length, 0, "an adjacent lane is never a lateral wall");
      contact.clear();
      sample(packet(t0 + 20, bumperGap + .25, speed, 0, 4));
      sample(packet(t0 + 45, bumperGap - .32, speed, 0, 4));
      assert.equal(events.length, 0, "different ground levels cannot collide");
      contact.clear();
      sample(packet(t0 + 20, bumperGap + .25, speed));
      sample(packet(t0 + 45, bumperGap - .32, speed), { ...source, at: t0 - 300 });
      sample(packet(t0 + 68, bumperGap - .6, speed), source, t0 + 650);
      sample(packet(t0 + 89, bumperGap - .82, speed), source, t0 + 95, 2);
      assert.equal(events.length, 0, "stale ack, severe uplink and reset epochs fail safely");
      outputs[vehicle] = { headOnClosureMs: h.closingMs, authoritativeRigUnaffected: true, separateLaneSafe: true, staleAckSafe: true };
    }
    details.push({ track, route, outputs });
  }
  assert.equal(safetyCarContactPose({ layout, sc: { route: "parked" } }), null);
}

const source = { x: 11, y: 3, z: 17, yaw: -.3, speed: 103.2, s: 50, at: t0, yawRate: .21, verticalMs: .4 };
const driver = createDriverSafetyCarMotion(), broadcast = createSafetyCarMotion();
const shownAt = t0 + 60;
driver.update(source, shownAt);
broadcast.update(source, 0);
const exact = projectSafetyCarPose(source, shownAt + 35);
const view = driver.update(source, shownAt + 35);
assert(Math.hypot(view.x - exact.x, view.z - exact.z) < .000001);
const base = projectSafetyCarPose(source, t0 + 70);
const refreshed = { ...source, x: base.x + .06, y: base.y, z: base.z, yaw: base.yaw, at: t0 + 70 };
const newerView = driver.update(refreshed, shownAt + 80);
const newerBody = projectSafetyCarPose(refreshed, shownAt + 80);
assert(Math.hypot(newerView.x - newerBody.x, newerView.z - newerBody.z) <= .080001);
const observerView = broadcast.update(refreshed, 80);
assert(Math.hypot(observerView.x - newerView.x, observerView.z - newerView.z) > 2, "observer retains its smooth buffered presentation");
const held = driver.update(refreshed, refreshed.at + safetyCarPoseHorizonMs + 7);
assert.equal(driver.proof().mode, "holding");
const frozen = driver.update(refreshed, refreshed.at + 441);
assert.equal(driver.proof().mode, "frozen");
assert.equal(frozen.x, held.x);
assert.equal(frozen.z, held.z);
assert.equal(projectSafetyCarPose(refreshed, refreshed.at + safetyCarPoseHorizonMs + 1), null, "server also stops extrapolating stale source geometry");

const report = { ok: true, bothRiseLayouts: true, cases: details, driverUsesSameProjection: true,
  spectatorBufferUnchanged: true, smallCorrectionsRemainUnder8cm: true, sourceHoldMs: safetyCarPoseHorizonMs, frozenAfter350ms: true };
await writeFile(path.join(release, "safety-car-contact-result.json"), JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify({ ok: true, trackRouteCases: details.length, nativeSatCombinations: details.length * 3,
  driverUsesSameProjection: true, spectatorBufferUnchanged: true }));
