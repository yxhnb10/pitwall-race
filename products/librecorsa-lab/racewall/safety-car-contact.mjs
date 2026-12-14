import { projectSafetyCarPose } from "./safety-car-pose.mjs";

const maxReportAgeMs = 350;
const maxClockLeadMs = 60;
const maxBracketMs = 130;
const penetrationSlopM = .035;
const correctionIntervalMs = 75;
const clearIntervalMs = 120;
const minImpactMs = .27;
const vector = (x, size) => Array.isArray(x) && x.length === size && x.every(Number.isFinite);
const cap = (x, max) => Math.max(-max, Math.min(max, x));

function humanBody(packet, spec) {
  const { pos, quat, linVel, angVel } = packet ?? {};
  if (!vector(pos, 3) || !vector(quat, 4) || !vector(linVel, 3) || !vector(angVel, 3)) return null;
  const norm = Math.hypot(...quat);
  if (norm < .1) return null;
  const [qx, qy, qz, qw] = quat.map(value => value / norm);
  const x = 2 * (qx * qz + qw * qy), z = 1 - 2 * (qx * qx + qy * qy);
  const flat = Math.hypot(x, z);
  if (flat < .5) return null;
  return { ...spec, x: pos[0], y: pos[1], z: pos[2], vx: linVel[0], vz: linVel[2],
    fwdX: x / flat, fwdZ: z / flat, yawRateRadS: -angVel[1] };
}

function continuous(a, b, ms) {
  if (ms <= 0 || ms > maxBracketMs || Math.abs(a.y - b.y) > 3) return false;
  const seconds = ms / 1000;
  const dx = b.x - a.x, dz = b.z - a.z;
  const maxVelocity = Math.max(Math.hypot(a.vx, a.vz), Math.hypot(b.vx, b.vz));
  return Math.hypot(dx, dz) <= (maxVelocity + 8) * seconds + .65 &&
    Math.hypot(dx - (a.vx + b.vx) * seconds / 2, dz - (a.vz + b.vz) * seconds / 2) <= .9 + maxVelocity * seconds * .25;
}

function limitVector(x, z, max) {
  const magnitude = Math.hypot(x, z), fraction = magnitude > max ? max / magnitude : 1;
  return [x * fraction, z * fraction];
}

/** A moving, non-reciprocal AMG rig; the caller hands in the source actually presented to this driver. */
export function createSafetyCarContact(resolve, driverSpec, amgSpec) {
  if (typeof resolve !== "function" || !driverSpec || !amgSpec) throw Error("Safety car contact requires the authoritative SAT solver and both rigs");
  const driverState = new Map();
  const maxReach = driverSpec.reachM + amgSpec.reachM;
  let sequence = 0;
  const forget = id => driverState.delete(id);
  return {
    forget,
    clear() { driverState.clear(); },
    add({ driver, packet, now, pose, epoch, emit }) {
      const at = packet?.timestampMs;
      if (!Number.isFinite(at) || !Number.isFinite(now) || now - at > maxReportAgeMs || at - now > maxClockLeadMs ||
          !Number.isInteger(epoch) || epoch < 1 || typeof emit !== "function") { forget(driver); return; }
      const actual = Math.min(at, now), sc = projectSafetyCarPose(pose, actual), car = humanBody(packet, driverSpec);
      if (!sc || !car) { forget(driver); return; }
      let prev = driverState.get(driver);
      if (prev?.epoch === epoch && at <= prev.t) return;
      if (!prev || prev.epoch !== epoch || !continuous(prev.body, car, at - prev.t)) {
        driverState.set(driver, { epoch, t: at, body: car, touching: false, separationAt: null, lastCorrectionAt: -Infinity });
        return;
      }
      prev.t = at;
      prev.body = car;
      const close = Math.abs(sc.y + .025 - car.y) <= 1.4 && Math.hypot(sc.x - car.x, sc.z - car.z) <= maxReach;
      const hit = close ? resolve(car, { ...amgSpec, ...sc, y: sc.y + .025,
        massKg: Infinity, yawInertiaKgM2: Infinity }, .12) : null;
      if (!hit?.collided || hit.penetrationM <= penetrationSlopM) {
        if (prev.separationAt === null) prev.separationAt = actual;
        else if (actual - prev.separationAt >= clearIntervalMs) prev.touching = false;
        return;
      }
      prev.separationAt = null;
      const impact = !prev.touching && hit.impactSpeedMs >= minImpactMs;
      if (!impact && actual - prev.lastCorrectionAt < correctionIntervalMs) return;
      prev.lastCorrectionAt = actual;
      if (impact) prev.touching = true;
      const [dx, dz] = limitVector(...hit.posDeltaA, .12);
      const [dvx, dvz] = impact ? limitVector(...hit.velDeltaA, 60) : [0, 0];
      emit({ id: `sc:${++sequence}`, peerId: "safety-car", at: actual, nx: -hit.nx, nz: -hit.nz,
        dx, dz, dvx, dvz, dyaw: impact ? cap(hit.yawDeltaA, 6) : 0, closingMs: impact ? cap(hit.impactSpeedMs, 250) : 0 });
    },
  };
}
