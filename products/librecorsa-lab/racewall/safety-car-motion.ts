import type { SafetyCarPose } from "./safety-car-state";
import { projectSafetyCarPose, safetyCarPoseFrozenMs, safetyCarPoseHorizonMs } from "./safety-car-pose.mjs";

const bufferMs = 300; // One 240 ms driver update plus a short jitter budget.
const maxPredictMs = 85;
const resyncMs = 650;
const maxSamples = 24;
const tau = 2 * Math.PI;
const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));
const mix = (a: number, b: number, f: number) => a + (b - a) * f;
const headingStep = (from: number, to: number) => Math.atan2(Math.sin(to - from), Math.cos(to - from));

type Sample = { t: number; p: SafetyCarPose };
type VisualPose = Pick<SafetyCarPose, "x" | "y" | "z" | "yaw" | "speed"> & { wheelRadians: number };

/** Collision-enabled drivers follow the same host-clock projection as their checked kinematic rig. */
export function createDriverSafetyCarMotion() {
  let last: SafetyCarPose | null = null, previous: VisualPose | null = null;
  let offset = { x: 0, z: 0, yaw: 0, at: 0 };
  let state: { mode: "live" | "holding" | "frozen" | "buffered"; sourceAt: number | null; sourceAgeMs: number | null; correctionM: number } =
    { mode: "buffered", sourceAt: null, sourceAgeMs: null, correctionM: 0 };
  function reset() {
    last = previous = null;
    offset = { x: 0, z: 0, yaw: 0, at: 0 };
    state = { mode: "buffered", sourceAt: null, sourceAgeMs: null, correctionM: 0 };
  }
  return {
    reset,
    proof: () => state,
    update(p: SafetyCarPose, hostMs: number): VisualPose | null {
      if (!Number.isFinite(hostMs) || typeof p.at !== "number") { reset(); return null; }
      if (last?.at !== undefined && p.at < last.at) p = last;
      const at = p.at!, age = hostMs - at;
      const projected = projectSafetyCarPose(p, Math.min(hostMs, at + safetyCarPoseHorizonMs));
      if (!projected) { reset(); return null; }
      if (last && last.at !== at) {
        const old = projectSafetyCarPose(last, Math.min(hostMs, last.at! + safetyCarPoseHorizonMs));
        const x = old ? old.x - projected.x : 0, z = old ? old.z - projected.z : 0;
        const error = Math.hypot(x, z), fraction = error > .38 ? 0 : Math.min(1, .08 / Math.max(error, .001));
        // Blend only sub-decimetre corrections; a long blend would put the visible car outside its actual contact rig.
        offset = { x: x * fraction, z: z * fraction, yaw: old && fraction ? clamp(headingStep(projected.yaw, old.yaw), -.018, .018) : 0, at: hostMs };
      }
      last = p;
      const weight = 1 - clamp((hostMs - offset.at) / 55, 0, 1);
      const dx = offset.x * weight, dz = offset.z * weight;
      const visual = { x: projected.x + dx, y: projected.y, z: projected.z + dz,
        yaw: projected.yaw + offset.yaw * weight, speed: projected.speed, wheelRadians: previous?.wheelRadians ?? 0 };
      if (previous && age <= safetyCarPoseHorizonMs) {
        visual.wheelRadians = (visual.wheelRadians + Math.min(3, Math.hypot(visual.x - previous.x, visual.z - previous.z)) / .34) % tau;
      }
      previous = visual;
      state = { mode: age > safetyCarPoseFrozenMs ? "frozen" : age > safetyCarPoseHorizonMs ? "holding" : "live",
        sourceAt: at, sourceAgeMs: age, correctionM: Math.hypot(dx, dz) };
      return visual;
    },
  };
}

/** Follow a continuous source clock, allowing packet arrival times to vary without restarting each segment. */
export function createSafetyCarMotion() {
  const history: Sample[] = [];
  const visual: VisualPose = { x: 0, y: 0, z: 0, yaw: 0, speed: 0, wheelRadians: 0 };
  let playhead = 0, arrival = 0, frame = 0, offset = 0;
  let clocked = false, ready = false;
  const reset = () => { history.length = 0; ready = false; visual.wheelRadians = 0; };
  function restart(p: SafetyCarPose, t: number, now: number, sourceClock: boolean) {
    reset();
    history.push({ t, p });
    clocked = sourceClock;
    playhead = t - bufferMs;
    offset = now - t;
    arrival = frame = now;
    Object.assign(visual, { x: p.x, y: p.y, z: p.z, yaw: p.yaw, speed: p.speed });
  }

  return {
    reset,
    update(p: SafetyCarPose, now: number): VisualPose {
      const last = history.at(-1);
      const sourceClock = typeof p.at === "number" && Number.isFinite(p.at);
      const t = sourceClock ? p.at! : now;
      const changed = !last || (sourceClock ? t > last.t : p !== last.p &&
        (p.x !== last.p.x || p.y !== last.p.y || p.z !== last.p.z || p.yaw !== last.p.yaw || p.speed !== last.p.speed));
      if (!last || sourceClock !== clocked || changed && (now - arrival > resyncMs || t - last.t > resyncMs * 3 ||
          Math.hypot(p.x - last.p.x, p.z - last.p.z) > Math.max(40, (t - last.t) * .08))) {
        restart(p, t, now, sourceClock);
      } else if (changed) {
        history.push({ t, p });
        // Estimate one clock translation from the best recent arrival. A
        // delayed packet can enlarge the gap, never shift the whole clock.
        offset = Math.min(offset, now - t);
        arrival = now;
        if (history.length > maxSamples) history.shift();
      }

      const dt = Math.max(0, now - frame);
      frame = now;
      const ideal = now - offset - bufferMs;
      const error = ideal - (playhead + dt);
      // Absorb better clock samples gradually with no backward seeks.
      playhead += dt + clamp(error, -dt * .10, dt * .10);
      while (history.length > 2 && history[1].t <= playhead) history.shift();
      const a = history[0], b = history[1];
      let x = a.p.x, y = a.p.y, z = a.p.z, yaw = a.p.yaw, speed = a.p.speed;
      if (b && playhead > a.t) {
        const f = clamp((playhead - a.t) / (b.t - a.t), 0, 1);
        x = mix(x, b.p.x, f); y = mix(y, b.p.y, f); z = mix(z, b.p.z, f);
        yaw += headingStep(a.p.yaw, b.p.yaw) * f;
        speed = mix(speed, b.p.speed, f);
        // Bridge a single late update only. Use the observed displacement
        // vector rather than the heading on a bend or at the pit boundary.
        const ahead = clamp(playhead - b.t, 0, maxPredictMs);
        if (ahead > 0 && speed > 0) {
          const dx = b.p.x - a.p.x, dz = b.p.z - a.p.z;
          const dist = Math.hypot(dx, dz), segmentMs = b.t - a.t;
          const scale = dist > .001 ? ahead * Math.min(1 / segmentMs, speed / (3600 * dist)) : 0;
          x += dx * scale; z += dz * scale;
        }
      }
      if (ready) {
        const moved = Math.hypot(x - visual.x, z - visual.z);
        visual.wheelRadians = (visual.wheelRadians + moved / .34) % tau;
      }
      ready = true;
      visual.x = x; visual.y = y; visual.z = z; visual.yaw = yaw; visual.speed = speed;
      return visual;
    },
  };
}
