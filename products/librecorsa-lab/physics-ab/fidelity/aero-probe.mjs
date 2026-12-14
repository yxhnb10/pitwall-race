/**
 * Run from the repo root: node products/librecorsa-lab/physics-ab/fidelity/aero-probe.mjs
 * Bundles the pinned LC26 port in memory. The fixed-state probes run native force
 * functions on a flat fixture so ride height and airflow are controlled independently.
 */
import assert from "node:assert/strict";
import { Module, createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

async function run() {
  // This branch is eliminated by esbuild before it evaluates the test's port imports.
  if (typeof LC26_AERO_PROBE_BUNDLED === "undefined") {
    const source = fileURLToPath(import.meta.url);
    const upstream = path.resolve(path.dirname(source), "../../../../.sites-runtime/librecorsa-study-20261127/port");
    const { build } = createRequire(path.join(upstream, "package.json"))("esbuild");
    const { outputFiles } = await build({
      entryPoints: [source],
      absWorkingDir: upstream,
      tsconfig: path.join(upstream, "tsconfig.json"),
      bundle: true,
      platform: "node",
      format: "cjs",
      target: ["node22"],
      define: { LC26_AERO_PROBE_BUNDLED: "true" },
      write: false,
      logOverride: { "empty-import-meta": "silent" },
    });
    const filename = path.join(upstream, "aero-probe.cjs");
    const mod = new Module(filename);
    mod._compile(outputFiles[0].text, filename);
    return;
  }

  const { LC26_SIM_PROFILE: stock } = await import("@/lib/sim/f12026-car/Lc26Sim");
  const { VehiclePhysics } = await import("@/lib/sim/f12026-car/VehiclePhysics");
  const { FlatGroundQuery } = await import("@/lib/sim/f12026-car/TrackColliderQuery");
  const { withAeroFidelity } = await import("./aero.ts");
  const tuned = withAeroFidelity(stock);
  const base = stock.config.aero;
  const map = tuned.config.aero.rhMap;
  const plank = tuned.config.aero.plankPhysics;
  assert.equal(base.rhMap, undefined);
  assert.notEqual(base.wings[0], tuned.config.aero.wings[0]);
  assert.equal(base.drsTransitionS, tuned.config.aero.drsTransitionS);
  assert.equal(base.drsCloseThrottle, tuned.config.aero.drsCloseThrottle);
  assert.equal(plank.kLinearNm + plank.kExpNm, 4e6);
  assert.equal(plank.dampNsPerM, 4e4);
  const { front_target_height: fRef, rear_target_height: rRef } = base;
  const near = (actual, expected, tolerance = 1e-7) =>
    assert.ok(Math.abs(actual - expected) < tolerance, `${actual} vs ${expected}`);
  const ground = new FlatGroundQuery();
  const a = new VehiclePhysics({ config: stock.config, ground });
  const b = new VehiclePhysics({ config: tuned.config, ground });
  const read = (v) => ({
    downforceN: v.aeroDownN,
    frontDownforceN: v.aeroFrontN,
    dragN: v.aeroDragN,
    frontShare: v.aeroFrontN / v.aeroDownN,
    pitchMomentNm: v.torque.x,
  });
  const speedMps = 60;
  const state = (v, f, r, roll = 0, yaw = 0, flapBlend = 0, mode = "front-rear") => {
    v.position.set(0, -base.floorOffsetY, 0);
    v.quaternion.set(0, 0, Math.sin(roll / 2), Math.cos(roll / 2));
    v.velocity.set(Math.sin(yaw) * speedMps, 0, Math.cos(yaw) * speedMps);
    v.angularVelocity.set(0, 0, 0);
    v.updateBasis();
    v.drsBlend = flapBlend;
    v.drsFlaps = mode;
    // Clamp the native pickup distances without letting suspension motion change
    // the fixture. The actual ground remains flat for the separate plank probes.
    v.wheels.forEach((w, i) => {
      w.grounded = true;
      w.ground.height = -(i < 2 ? f : r) + v.position.y + base.floorOffsetY * Math.cos(roll);
    });
    v.force.set(0, 0, 0);
    v.torque.set(0, 0, 0);
  };
  const aero = (v, f, r, ...conditions) => {
    state(v, f, r, ...conditions);
    if (v === a) v.applyAero();
    else v.applyMapAero(1, map); // Step past the lag to compare steady state.
    return read(v);
  };
  const stockNominal = aero(a, fRef, rRef);
  const candidateNominal = aero(b, fRef, rRef);
  for (const key of Object.keys(stockNominal)) near(candidateNominal[key], stockNominal[key]);

  const flaps = Object.fromEntries(["front-rear", "front", "rear"].map(mode => {
    const stock = aero(a, fRef, rRef, 0, 0, 1, mode);
    const candidate = aero(b, fRef, rRef, 0, 0, 1, mode);
    near(candidate.downforceN, stock.downforceN);
    assert.ok(candidate.downforceN < candidateNominal.downforceN);
    assert.ok(candidate.dragN < candidateNominal.dragN);
    if (mode === "front-rear") near(candidate.dragN, stock.dragN);
    return [mode, { stock, candidate }];
  }));
  const rideHeights = [[fRef, rRef], [.013, rRef], [fRef, .013], [.013, .013], [.09, rRef], [fRef, .12]]
    .map(([frontM, rearM]) => ({
      frontM, rearM,
      stock: aero(a, frontM, rearM),
      candidate: aero(b, frontM, rearM),
    }));
  assert.ok(rideHeights[1].candidate.downforceN > candidateNominal.downforceN);
  assert.ok(rideHeights[2].candidate.frontShare > candidateNominal.frontShare);
  assert.ok(rideHeights[3].candidate.downforceN < candidateNominal.downforceN);
  let boundedCases = 0;
  for (const f of [-.04, 0, .01, .02, .041, .052, .1, .25, .3, .4]) {
    for (const r of [-.04, 0, .02, .07, .17, .28, .4]) {
      for (const rollDeg of [-5, 0, 5]) {
        for (const yawDeg of [-30, -5, 0, 5, 30]) {
          const n = aero(b, f, r, rollDeg * Math.PI / 180, yawDeg * Math.PI / 180);
          assert.ok(Object.values(n).every(Number.isFinite));
          assert.ok(n.downforceN > 0 && n.dragN > 0 && n.frontShare > 0 && n.frontShare < 1);
          boundedCases++;
        }
      }
    }
  }

  state(b, fRef, rRef);
  b.mapAeroFrontN = 0;
  b.mapAeroRearN = 0;
  b.mapAeroDragN = 0;
  const lagSamples = [];
  for (let i = 1; i <= 100; i++) {
    b.force.set(0, 0, 0);
    b.torque.set(0, 0, 0);
    b.applyMapAero(.002, map);
    if ([1, 10, 20, 50, 100].includes(i)) {
      lagSamples.push({ elapsedS: i * .002, downforceN: b.aeroDownN });
    }
  }
  assert.ok(lagSamples.every((sample, i) =>
    sample.downforceN > (lagSamples[i - 1]?.downforceN ?? 0) && sample.downforceN < candidateNominal.downforceN));

  state(b, fRef, rRef);
  b.position.y += .005;
  b.applyPlankContact(.002);
  assert.deepEqual(b.plankWearMm, [0, 0, 0, 0]);
  b.quaternion.set(0, 0, Math.sin(.03), Math.cos(.03));
  b.updateBasis();
  b.force.set(0, 0, 0);
  b.torque.set(0, 0, 0);
  b.applyPlankContact(.002);
  const rollContact = { wearMm: [...b.plankWearMm], forceN: b.force.y, rollMomentNm: b.torque.z };
  assert.equal(rollContact.wearMm[0], 0);
  assert.equal(rollContact.wearMm[2], 0);
  assert.ok(rollContact.wearMm[1] > 0 && rollContact.wearMm[3] > 0);
  assert.ok(Math.abs(rollContact.rollMomentNm) > 1);
  const compression = [.001, .01, .02].map(depthM => {
    state(b, fRef, rRef);
    b.position.y -= depthM;
    b.velocity.set(0, 0, 0);
    b.plankWearMm.fill(0);
    b.applyPlankContact(.002);
    assert.deepEqual(b.plankWearMm, [0, 0, 0, 0]);
    const stockSymmetricContactN = 4e6 * depthM;
    assert.ok(b.force.y > stockSymmetricContactN);
    return { depthM, stockSymmetricContactN, candidateForceN: b.force.y };
  });
  state(b, fRef, rRef);
  b.position.y -= .02;
  for (let i = 0; i < 6000; i++) {
    b.force.set(0, 0, 0);
    b.torque.set(0, 0, 0);
    b.applyPlankContact(.002);
  }
  assert.deepEqual(b.plankWearMm, [1, 1, 1, 1]);
  console.log(JSON.stringify({
    speedMps, boundedCases, reference: {
      frontM: fRef, rearM: rRef, liftAreaM2: map.clA, dragAreaM2: map.cdA,
      stock: stockNominal, candidate: candidateNominal,
    },
    rideHeights, flaps, lagSamples, rollContact, compression, cappedWearMm: b.plankWearMm,
  }, null, 2));
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
