import assert from "node:assert/strict";

export function pitEntryCaptureSourcePatch(source) {
  let out = source.replaceAll("\r\n", "\n");
  const once = (before, after) => {
    assert.equal(out.split(before).length, 2, `pit-entry capture hook: ${before}`);
    out = out.replace(before, after);
  };
  once("  rejoinM?: number;", `  rejoinM?: number;
  /** Optional capture through an authored long approach, at most 20 m past the limit line. */
  entryCaptureM?: number;`);
  once("  readonly leaveM: number;", "  readonly leaveM: number;\n  readonly entryCaptureM: number;");
  once("    leaveM: number;", "    leaveM: number;\n    entryCaptureM?: number;");
  once("    this.leaveM = args.leaveM;", `    this.leaveM = args.leaveM;
    this.entryCaptureM = args.entryCaptureM ?? args.leaveM + ENTRY_REGION_M;`);
  once("      leaveM,\n      rejoinM,", `      leaveM,
      entryCaptureM: Number.isFinite(data.entryCaptureM)
        ? Math.max(leaveM, Math.min(rejoinM, limitStartM + 20, data.entryCaptureM!)) : undefined,
      rejoinM,`);
  once("    return d <= 210;", `    const authored = wrapPos(this.trackSAt(this.entryCaptureM) - this.leaveTrackS, this.trackLen);
    return d <= Math.max(210, authored + 62);`);
  once("at.laneM <= this.lane.leaveM + ENTRY_REGION_M", "at.laneM <= this.lane.entryCaptureM");
  // Keep the garage extension local. A symmetric enlargement would capture
  // cars on the other side of the divider and at the two pit mouths.
  once("  rejoinM?: number;", "  rejoinM?: number;\n  garageApron?: number[];");
  once("  readonly corridorM: number;", "  readonly corridorM: number;\n  readonly garageApron?: number[];");
  once("    boxes: PitBox[];", "    boxes: PitBox[];\n    garageApron?: number[];");
  once("      boxes,\n", "      boxes,\n      garageApron: data.garageApron,\n");
  once("    this.corridorM = Math.max(5, maxBox + 2.5);", `    this.garageApron = args.garageApron;
    this.corridorM = args.garageApron ? 6.1 : Math.max(5, maxBox + 2.5);`);
  once("    if (Math.abs(pr.offsetM) > this.corridorM || pr.distM > this.corridorM) return null;", `    if (Math.abs(pr.offsetM) > this.corridorM || pr.distM > this.corridorM) {
      if (!this.garageApron) return null;
      const [ax,az,tx,tz,span,depth] = this.garageApron;
      const u = (x-ax)*tx + (z-az)*tz, v = (x-ax)*tz - (z-az)*tx;
      // The first and last stalls need a turn-in transition onto the apron
      // before/after the garage doors. Match the relay's inPit boundary.
      if (u < -24 || u > span + 24 || v < 0 || v > depth) return null;
    }`);
  return out;
}
