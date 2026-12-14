import assert from "node:assert/strict";
import sepangOvertake from "../../practice-circuits/tools/sepang-overtake-lines.json" with { type: "json" };

// Station projections onto the simulator centreline, calibrated from FIA
// Competition Notes Doc 7 p2 (Circuit Map v4). The low-grip offsets are
// differences of the FIA's tabulated activation distances, not a generic delay.
export { sepangOvertake };
export const sepangStraightsM = [
  { id: "A1", start: sepangOvertake.straightStartM, end: 277, lowGripM: 20 },
  { id: "A2", start: 865, end: 1220, lowGripM: 40 },
  { id: "A3", start: 2440, end: 2810, lowGripM: 30 },
  { id: "A4", start: 4035, end: 4770, lowGripM: 15 },
];

export function sepangStraightModeSourcePatch(source) {
  const anchor = '  const known = cache.get(track);';
  assert.equal(source.split(anchor).length, 2);
  return source.replace(anchor, `${anchor}
  if (!known && track.id === 'sepang_practice') {
    const windows = pitwallSepangWindows(track.totalLengthM);
    cache.set(track, windows);
    return windows;
  }`).replace("  end: number;", "  end: number;\n  pitwallLowGripM?: number;") + `

export const pitwallSepangWindows = (lapM: number): LapWindow[] =>
  ${JSON.stringify(sepangStraightsM)}.map(({ start, end, lowGripM }) => ({
    start: start / lapM, end: end / lapM, pitwallLowGripM: lowGripM,
  }));

export const pitwallWindowAllows = (p: number, w: LapWindow, lowGrip: boolean, lapM: number): boolean =>
  inDelayedLapWindow(p, w.start, w.end, lowGrip && lapM > 0 ? (w.pitwallLowGripM ?? LOW_GRIP_ZONE_DELAY_M) / lapM : 0);
`;
}

export function sepangAeroSourcePatch(source, once) {
  return once(once(once(source, "    const L = track.totalLengthM;\n    this.vehicle =", `    const L = track.totalLengthM;
    const hasSepangZones = track.id === 'sepang_practice' && this.config.ers.regulations === 'f1-2026';
    const drsZones = hasSepangZones ? [] : RWANDA_DRS_ZONES;
    this.vehicle =`), "drsZones: profile.hasDrs ? RWANDA_DRS_ZONES : [],", "drsZones: profile.hasDrs ? drsZones : [],"),
    "L, straightModeWindows(track), RWANDA_DRS_ZONES);", "L, straightModeWindows(track), drsZones);");
}

export function overtakeRuleSourcePatch(source, once) {
  // 2026 B7.2.3 uses “less than”; the historic DRS comparison stays as shipped.
  return once(source, "  return s.gapAheadS !== null && s.gapAheadS <= DETECTION_GAP_S;",
    "  return s.gapAheadS !== null && (s.rules === 'straight-mode-2026' ? s.gapAheadS < DETECTION_GAP_S : s.gapAheadS <= DETECTION_GAP_S);");
}
