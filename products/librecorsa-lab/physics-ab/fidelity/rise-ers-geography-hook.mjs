import assert from "node:assert/strict";
import { sepangOvertake } from "./sepang-ers-geography-hook.mjs";

/** The RISE league uses its Straight Mode stretches as the main ERS zones in Sprint and Race. */
export function riseErsGeographySourcePatch(source) {
  let out = source.replaceAll("\r\n", "\n");
  const once = (from, to) => {
    assert.equal(out.split(from).length, 2, `RISE ERS geography hook: ${from}`);
    out = out.replace(from, to);
  };
  once("import type { LapWindow } from './straight-mode-zones';",
    "import { inLapWindow, mergeLapWindows, pitwallWindowAllows, type LapWindow } from './straight-mode-zones';");
  once("  alt1: LapStretch[];", `  alt1: LapStretch[];
  /** RISE league's geographic main zones, before any driver input or flap restrictions. */
  pitwallRiseMainZones?: readonly LapWindow[];
  /** Also used for geographic Straight Mode, bound even if flaps are closed. */
  pitwallSepangZones?: { lapM: number; windows: readonly LapWindow[] };`);
  once("  perId.set(trackId, out);", `  if (trackId === 'sepang_practice') {
    out.pitwallSepangZones = { lapM, windows: straights };
    out.alt1 = []; // Sepang's league complement applies in every session.
    // FIA Doc 4 reports distances against the event centreline. Use equivalent
    // progress on the simulator layout, for both player and AI controllers.
    out.detectionM = ${sepangOvertake.detectionM} * lapM / ${sepangOvertake.lengthM};
    out.activationM = ${sepangOvertake.activationM} * lapM / ${sepangOvertake.lengthM};
  }
  perId.set(trackId, out);`);
  return out + `
/** False in a main zone or with unknown progress. Undefined where the existing circuit/low-grip rules apply. */
export function pitwallRiseAlt1Region(circuit: F1EnergyCircuit | null, session: EnergySession,
  progress: number, lowGrip: boolean, timedNonRace = false): boolean | undefined {
  const main = circuit?.pitwallRiseMainZones;
  if (!main?.length || session !== 'race') return undefined;
  if (timedNonRace) return false;
  if (lowGrip) return undefined;
  return progress >= 0 && progress <= 1 && !main.some((w) => inLapWindow(progress, w.start, w.end));
}

export function pitwallSepangLimited(circuit: F1EnergyCircuit | null, p: number, lowGrip: boolean): boolean {
  const zones = circuit?.pitwallSepangZones;
  return !!zones && !zones.windows.some(w => p >= 0 && p <= 1 && pitwallWindowAllows(p, w, lowGrip, zones.lapM));
}
`;
}

export function riseErsTimedSessionSourcePatch(once) {
  return {
    rules: source => once(source, "  readonly racing: boolean;", `  readonly racing: boolean;
  /** PitWall timed sessions reuse the multiplayer Race transport but have no RISE Race/Sprint power sectors. */
  readonly pitwallTimedNonRace?: boolean;`),
    car: source => once(once(source, "    v.ersSession = racing ? 'race' : this.energyTimeTrial ? 'timeTrial' : 'practice';", `    v.ersSession = racing ? 'race' : this.energyTimeTrial ? 'timeTrial' : 'practice';
    v.pitwallTimedNonRace = this.raceControl?.pitwallTimedNonRace === true;`),
      "t.overtakeRace = rules2026 && this.rules === 'straight-mode-2026' && !!this.raceControl?.racing;",
      "t.overtakeRace = rules2026 && this.rules === 'straight-mode-2026' && !!this.raceControl?.racing && !v.pitwallTimedNonRace;"),
    drive: source => once(source, "          earnedAtDetection: () => {", `          get pitwallTimedNonRace() {
            return raceNow().kind === "mp" && timedSession(multiplayerSync.pitwallRoom) !== null;
          },
          earnedAtDetection: () => {`),
  };
}
