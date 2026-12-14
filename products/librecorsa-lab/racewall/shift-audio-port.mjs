/** Short level envelope for optional banks, shared by the driver's and the exterior mix. */
export function shiftAudioHooks(once) {
  const edit = (source, pairs) => pairs.reduce((code, [a, b]) => once(code, a, b), source);
  return {
    driver: source => edit(source, [
      ["  shift?: { style: 'sequential' | 'manual'; clutchS?: number; cutS?: number; throttleCut?: boolean; blip?: ShiftBlipSpec };",
       "  shift?: { style: 'sequential' | 'manual'; clutchS?: number; cutS?: number; throttleCut?: boolean; blip?: ShiftBlipSpec;\n" +
       "    sequentialEnvelope?: { onFloor: number; offFloor: number } };"],
      ["const UPSHIFT_S = 0.06;", `const UPSHIFT_S = 0.06;

export type SequentialShiftProfile = { seconds: number; onFloor: number; offFloor: number };

export function readSequentialShift(shift: Lc26AudioManifest['shift']): SequentialShiftProfile | null {
  if (shift?.style !== 'sequential' || shift.throttleCut === true || !shift.sequentialEnvelope) return null;
  const { cutS } = shift;
  const { onFloor, offFloor } = shift.sequentialEnvelope;
  if (typeof cutS !== 'number' || !Number.isFinite(cutS) || cutS < .012 || cutS > .085 ||
      !Number.isFinite(onFloor) || onFloor < .55 || onFloor > 1 ||
      !Number.isFinite(offFloor) || offFloor < .75 || offFloor > 1) return null;
  return { seconds: cutS, onFloor, offFloor };
}

/** Read the envelope before consuming this frame's time, including on a slow render frame.
 * The first frame after the cut still schedules a quick return to unity on the audio clock.
 */
export class SequentialShiftPulse {
  private remaining = 0;
  private release = false;
  reset() { this.remaining = 0; this.release = false; }
  trigger(profile: SequentialShiftProfile) { this.remaining = profile.seconds; this.release = false; }
  step(profile: SequentialShiftProfile | null, dt: number): { on: number; off: number } | null {
    if (!profile) return null;
    if (this.remaining <= 0) {
      if (!this.release) return null;
      this.release = false;
      return { on: 1, off: 1 };
    }
    const p = Math.min(1, Math.max(0, 1 - this.remaining / profile.seconds));
    const regain = p * p * (3 - 2 * p);
    this.remaining = Math.max(0, this.remaining - Math.max(0, dt));
    this.release = true;
    return { on: profile.onFloor + (1 - profile.onFloor) * regain,
      off: profile.offFloor + (1 - profile.offFloor) * regain };
  }
}`],
      ["  private upshiftTimer = 0;", "  private upshiftTimer = 0;\n  private sequentialShift: SequentialShiftProfile | null = null;\n  private readonly sequentialPulse = new SequentialShiftPulse();"],
      ["    this.manifest = manifest;", "    this.manifest = manifest;\n    this.sequentialShift = readSequentialShift(manifest.shift);\n    this.sequentialPulse.reset();"],
      ["          this.upshiftLen = manual ? (m.shift?.clutchS ?? 0.25) : (m.shift?.cutS ?? UPSHIFT_S);",
       "          this.upshiftLen = manual ? (m.shift?.clutchS ?? 0.25) : (m.shift?.cutS ?? UPSHIFT_S);\n" +
       "          if (this.sequentialShift) this.sequentialPulse.trigger(this.sequentialShift);"],
      ["          this.downshiftTimer = 0.085;", "          this.sequentialPulse.reset();\n          this.downshiftTimer = 0.085;"],
      ["    this.upshiftTimer = Math.max(0, this.upshiftTimer - dt);",
       "    const sequentialFrame = this.sequentialPulse.step(this.sequentialShift, dt);\n    this.upshiftTimer = Math.max(0, this.upshiftTimer - dt);"],
      ["    } else if (this.upshiftTimer > 0) {", `    } else if (sequentialFrame) {
      shiftOnScale = sequentialFrame.on;
      shiftOffScale = sequentialFrame.off;
    } else if (this.upshiftTimer > 0) {`],
      ["    const engineTau = direct ? 0.006 : this.upshiftTimer > 0 || this.downshiftTimer > 0 ? 0.012 : tau;",
       "    const engineTau = direct || sequentialFrame ? 0.006 : this.upshiftTimer > 0 || this.downshiftTimer > 0 ? 0.012 : tau;"],
      ["    this.upshiftTimer = 0;\n    this.downshiftTimer = 0;\n    this.liftTimer = 0;",
       "    this.upshiftTimer = 0;\n    this.sequentialPulse.reset();\n    this.downshiftTimer = 0;\n    this.liftTimer = 0;"],
    ]),
    opponent: source => edit(source, [
      ["import { LoopGrid, LoopVoice, lerpTable, shiftBlipLevel, type BackfireSpec, type Lc26AudioManifest } from './lc26-audio';",
       "import { LoopGrid, LoopVoice, lerpTable, readSequentialShift, SequentialShiftPulse, shiftBlipLevel, type BackfireSpec,\n" +
       "  type Lc26AudioManifest, type SequentialShiftProfile } from './lc26-audio';"],
      ["  shift: Lc26AudioManifest['shift'] | null;", "  shift: Lc26AudioManifest['shift'] | null;\n  sequentialShift: SequentialShiftProfile | null;"],
      ["    bank.shift = direct ? (m.shift ?? null) : null;",
       "    bank.shift = direct ? (m.shift ?? null) : null;\n    bank.sequentialShift = readSequentialShift(m.shift);"],
      ["  private shiftTimer = 0;", "  private shiftTimer = 0;\n  private readonly sequentialPulse = new SequentialShiftPulse();"],
      ["    this.shiftTimer = 0;\n    this.cutT = Infinity;", "    this.shiftTimer = 0;\n    this.sequentialPulse.reset();\n    this.cutT = Infinity;"],
      ["      if (this.prevGear > 0 && gear > this.prevGear) this.shiftTimer = 0.06;",
       `      if (bank.sequentialShift) {
        if (this.prevGear > 0 && gear > this.prevGear) this.sequentialPulse.trigger(bank.sequentialShift);
        else this.sequentialPulse.reset();
      } else if (this.prevGear > 0 && gear > this.prevGear) this.shiftTimer = 0.06;`],
      ["    this.shiftTimer = Math.max(0, this.shiftTimer - dt);",
       "    const sequentialFrame = this.sequentialPulse.step(bank.sequentialShift, dt);\n    this.shiftTimer = Math.max(0, this.shiftTimer - dt);"],
      ["    const cut01 = !direct && this.shiftTimer > 0 ? 0.55 : 1;",
       "    const cut01 = sequentialFrame?.on ?? (!direct && this.shiftTimer > 0 ? 0.55 : 1);"],
      ["    const wOff = full ? gOff * (!direct && this.shiftTimer > 0 ? 0.75 : 1) : 0;",
       "    const cutOff = sequentialFrame?.off ?? (!direct && this.shiftTimer > 0 ? 0.75 : 1);\n" +
       "    const wOff = full ? gOff * cutOff : 0;"],
      ["    const engineTau = direct ? 0.006 : 0.03;", "    const engineTau = direct || sequentialFrame ? 0.006 : 0.03;"],
      ["(full ? fOn : Math.max(0.6, fOn)) * ahead, true", "(full ? fOn : Math.max(0.6, fOn)) * ahead * (sequentialFrame?.on ?? 1), true"],
      ["full ? fOff * ahead : 0, true", "full ? fOff * ahead * (sequentialFrame?.off ?? 1) : 0, true"],
      ["        shift: null,\n        gearUp: [],", "        shift: null,\n        sequentialShift: null,\n        gearUp: [],"],
    ]),
  };
}
