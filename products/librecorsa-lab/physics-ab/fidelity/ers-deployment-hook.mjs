import assert from "node:assert/strict";

/** Extend the pinned FIA controller for LC26 only. The stock branch remains the A/B reference. */
export function ersDeploymentSourcePatch(source) {
  let out = source.replaceAll("\r\n", "\n");
  const once = (from, to) => {
    assert.equal(out.split(from).length, 2, `LC26 deployment hook: ${from}`);
    out = out.replace(from, to);
  };
  out = 'import { LC26_PU, lc26LimitW } from "@lc26-ab/power";\n' + out;
  once("    const energyJ = i.soc * R.storeJ;", "    const energyJ = i.soc * (strategy ? LC26_PU.storeJ : R.storeJ);");
  once("Math.min(SUPERCLIP_DC_W, this.superclipW", "Math.min(strategy ? LC26_PU.harvestW : SUPERCLIP_DC_W, this.superclipW");
  once("  superclipRoomJ: number;", `  superclipRoomJ: number;
  pitwallRiseAlt1Sector?: boolean;
  pitwallSepangLimited?: boolean;
  pitwallStrategy?: { normalShare: number; gripShare: number; reserveJ: number };`);
  once(`    const alt1 = i.alt1Sector && this.flatS >= PENDING_S;
    let capW = ersKDeployLimitW(i.speedKmh, i.overtake, i.curves, alt1);
    if (i.overtake && i.overtakeShare < 1) {`, `    const powerLimited = this.flatS >= PENDING_S;
    const riseAlt1 = i.pitwallRiseAlt1Sector === true && powerLimited;
    const alt1 = i.pitwallSepangLimited === true || riseAlt1 || (i.alt1Sector && powerLimited);
    // During a RISE Alt 1 period the cap is tied to the sector, even if Overtake is armed.
    const overtakeCurve = i.overtake && !riseAlt1 && !i.pitwallSepangLimited;
    let capW = ersKDeployLimitW(i.speedKmh, overtakeCurve, i.curves, alt1);
    const restricted = alt1 && !overtakeCurve;
    if (i.pitwallStrategy) capW = lc26LimitW(i.speedKmh, overtakeCurve, restricted, i.curves === "rev1", capW);
    if (i.pitwallSepangLimited) capW = Math.min(capW, 250e3);
    if (overtakeCurve && i.overtakeShare < 1) {`);
  once("      const normalW = ersKDeployLimitW(i.speedKmh, false, i.curves, alt1);",
    `      const baseW = ersKDeployLimitW(i.speedKmh, false, i.curves, alt1);
      const normalW = i.pitwallStrategy ? lc26LimitW(i.speedKmh, false, alt1, i.curves === "rev1", baseW) : baseW;`);
  once("  release(): void {", `  release(boostSelected?: boolean): void {
    const keepPressPower = boostSelected === true && this.boostHeld;
    const pressedW = this.boostFromW;
    if (boostSelected === false) this.boostHeld = false;`);
  once("this.holdS = this.superclipW = this.deployCeilingW = this.fillCeilingW = this.boostFromW = this.flatS = 0;",
    `this.holdS = this.superclipW = this.deployCeilingW = this.fillCeilingW = this.boostFromW = this.flatS = 0;
    if (keepPressPower) this.boostFromW = pressedW;`);
  once("    const fullW = R.maxDcW * share;", `    const strategy = i.pitwallStrategy;
    const gripW = capW * (strategy?.gripShare ?? 1);
    const peakW = overtakeCurve ? LC26_PU.overtakeW : LC26_PU.normalW;
    const fullW = strategy ? Math.min(gripW, peakW * share) : R.maxDcW * share;
    const curveW = strategy ? fullW : capW * share;`);
  once("    else if (i.boost && !managedCut && !this.limited) this.boostFromW", "    else if (!strategy && i.boost && !managedCut && !this.limited) this.boostFromW");
  once("    wantW = Math.min(wantW, safeW);", `    if (strategy) {
      const normalW = Math.min(fullW * strategy.normalShare, maxSafeDeployW(energyJ - strategy.reserveJ, i.cutRateWps));
      // Race Boost can hold the power captured at the press or recover up to +150 kW if it was lower.
      // A falling baseline may be held, never decreased by pressing Boost. The speed/grip ceilings still win.
      wantW = boostRaises
        ? Math.max(normalW, i.boostCapped ? Math.min(fullW, Math.max(this.boostFromW, BOOST_RACE_FLOOR_W)) : fullW)
        : normalW;
    }
    wantW = Math.min(wantW, safeW);`);
  once("!wasFlatOut && wantW < Math.min(capW * share, safeW) - 1", "!wasFlatOut && wantW < Math.min(curveW, safeW) - 1");
  once("        const startW = Math.min(capW * share, safeW);", "        const startW = Math.min(curveW, safeW);");
  once("    this.deployCeilingW = Math.min(this.levelW, capW * share);", `    this.deployCeilingW = Math.min(this.levelW, curveW);`);
  once("    const fillCapW = Math.min(capW * Math.max(0, i.fillShare), safeW);", `    const fillCapW = strategy
      ? Math.min(gripW, peakW * Math.max(0, i.fillShare), safeW)
      : Math.min(capW * Math.max(0, i.fillShare), safeW);`);
  once("    const cappedFill = safeW < capW || (boostRaises && managedCut && i.boostCapped);", `    const cappedFill = strategy ? strategy.normalShare < 1 || strategy.reserveJ > 0 || (boostRaises && i.boostCapped)
      : safeW < capW || (boostRaises && managedCut && i.boostCapped);`);
  return out;
}
