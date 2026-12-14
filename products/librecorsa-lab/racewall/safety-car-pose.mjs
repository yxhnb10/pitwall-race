// Two 60 ms sends usually separate acknowledged samples. Allow another ~100 ms
// of ordinary delivery jitter before the model stops predicting contact.
export const safetyCarPoseHorizonMs = 220;
export const safetyCarPoseFrozenMs = 350;
const futureLeadMs = 24;
const clip = (value, bound) => Math.max(-bound, Math.min(bound, value));

/** Project one server-authored SC pose on its tangent and turn rate in host time. */
export function projectSafetyCarPose(source, at) {
  if (!source || ![source.x, source.y, source.z, source.yaw, source.speed, source.at, at].every(Number.isFinite) ||
      source.speed < 0 || source.speed > 350 || at - source.at > safetyCarPoseHorizonMs || at - source.at < -futureLeadMs) return null;
  const dt = Math.max(0, at - source.at) / 1000;
  const speed = source.speed / 3.6;
  const yawRate = Number.isFinite(source.yawRate) ? clip(source.yawRate, 1.7) : 0;
  const slope = Number.isFinite(source.verticalMs) ? clip(source.verticalMs, 9) : 0;
  const yaw = source.yaw + yawRate * dt;
  const dx = Math.abs(yawRate) < .0001 ? Math.sin(source.yaw) * speed * dt
    : speed * (Math.cos(source.yaw) - Math.cos(yaw)) / yawRate;
  const dz = Math.abs(yawRate) < .0001 ? Math.cos(source.yaw) * speed * dt
    : speed * (Math.sin(yaw) - Math.sin(source.yaw)) / yawRate;
  const fwdX = Math.sin(yaw), fwdZ = Math.cos(yaw);
  return { x: source.x + dx, y: source.y + slope * dt, z: source.z + dz, yaw, speed: source.speed,
    fwdX, fwdZ, vx: fwdX * speed, vz: fwdZ * speed, yawRateRadS: yawRate, at, sourceAt: source.at };
}
