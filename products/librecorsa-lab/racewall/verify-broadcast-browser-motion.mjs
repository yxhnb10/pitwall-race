import assert from "node:assert/strict";

const dotXZ = (a, b) => a[0] * b[0] + a[2] * b[2];

export function verifiedCockpitWheel(proof, id) {
  return proof?.id === id && ["STEER_BASE", "STEER"].includes(proof.wheel) && Number.isInteger(proof.meshes) &&
    proof.meshes > 0 && Array.isArray(proof.center) && proof.center.length === 3 &&
    proof.center.every(value => Number.isFinite(value) && Math.abs(value) <= 1);
}

export async function waitForObserverWheel(page, id) {
  const result = await page.waitForFunction(id => {
    const wheel = window.__labDrivingState?.()?.observerCockpit;
    return wheel?.id === id && (wheel.wheel === "STEER_BASE" || wheel.wheel === "STEER") && wheel.meshes > 0 &&
      wheel.center?.length === 3 && wheel.center.every(value => Number.isFinite(value) && Math.abs(value) <= 1) ? wheel : false;
  }, id, { timeout: 20_000 });
  try { return await result.jsonValue(); }
  finally { await result.dispose(); }
}

export async function waitForNoObserverWheel(page) {
  const result = await page.waitForFunction(() => window.__labDrivingState?.()?.observerCockpit === null,
    null, { timeout: 10_000 });
  await result.dispose();
}

/** Confirms the loaded rig faces the actual movement in the camera under test. */
export async function checkBroadcastHeading(page, mode, id) {
  const initial = await page.waitForFunction(({ mode, id }) => {
    const b = window.__labDrivingState?.()?.broadcast;
    const m = b?.motion;
    return b?.camera === mode && m?.id === id && m.model && m.speedKmh > 18 ? m : false;
  }, { mode, id }, { timeout: 15000 });
  await initial.dispose();
  // Observe several packets and frames. A reconciliation at a packet boundary can
  // pull an interpolated pose back briefly, so a single pair is not a heading test.
  const samples = await page.evaluate(async ({ mode, id }) => {
    const result = [];
    // A car waiting in the Safety Car queue may briefly exceed the heading
    // threshold and then slow again. Allow another moving window to accrue.
    const deadline = performance.now() + 24000;
    // A temporarily slow car can give several correctly oriented samples
    // before there is enough displacement to test the signed 3 m threshold.
    for (let i = 0, moving = 0, observedM = 0;
        performance.now() < deadline && (i < 20 || result.length < 8 || moving < 3 || observedM < 3.5); i++) {
      await new Promise(resolve => setTimeout(resolve, 58));
      const b = window.__labDrivingState?.()?.broadcast, m = b?.motion;
      if (b?.camera !== mode || m?.id !== id || !m.model || m.speedKmh <= 18) continue;
      const prev = result.at(-1)?.position;
      const displacement = prev ? Math.hypot(m.position[0] - prev[0], m.position[2] - prev[2]) : 0;
      if (displacement >= .2) { moving++; observedM += displacement; }
      result.push(m);
    }
    return result;
  }, { mode, id });
  assert(samples.length >= 8, `${mode}: too few moving-model samples (${samples.length}/8)`);
  let travelledAlongNoseM = 0, forwardSteps = 0, movingSteps = 0;
  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1], next = samples[i];
    const moved = next.position.map((p, j) => p - prev.position[j]);
    if (Math.hypot(moved[0], moved[2]) < .2) continue;
    const delta = dotXZ(moved, prev.forward);
    movingSteps++;
    if (delta > 0) forwardSteps++;
    travelledAlongNoseM += delta;
  }
  const signedSpeeds = samples.map(s => dotXZ(s.velocity, s.forward)).sort((a, b) => a - b);
  const speedAlongNoseMs = signedSpeeds[Math.floor(signedSpeeds.length / 2)];
  assert(movingSteps >= 3 && forwardSteps > movingSteps / 2 && travelledAlongNoseM > 3,
    `${mode}: rendered model did not advance along its nose (${travelledAlongNoseM} m, ${forwardSteps}/${movingSteps})`);
  assert(speedAlongNoseMs > 4, `${mode}: interpolated velocity points away from the nose (${speedAlongNoseMs} m/s)`);
  const clearance = samples.map(s => s.groundClearanceM).filter(Number.isFinite);
  const minClearanceM = clearance.length ? Math.min(...clearance) : null;
  const sortedClearance = clearance.slice().sort((a, b) => a - b);
  const medianClearanceM = sortedClearance[Math.floor(sortedClearance.length / 2)] ?? null;
  if (minClearanceM != null) assert(minClearanceM >= -.15, `${mode}: rendered car sunk into the native ground (${minClearanceM} m)`);
  if (medianClearanceM != null) assert(medianClearanceM < .16, `${mode}: floating render root (${medianClearanceM} m)`);
  return { mode, travelledAlongNoseM, speedAlongNoseMs, forwardSteps, movingSteps, minClearanceM, medianClearanceM };
}
