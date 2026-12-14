import assert from "node:assert/strict";

// Shared by the race build and the offline LC26 harness. Refuse a partly patched upstream.
export function powerFidelitySourcePatch(source) {
  let out = source.replaceAll("\r\n", "\n");
  const once = (from, to) => {
    assert.equal(out.split(from).length, 2, `LC26 power hook: ${from}`);
    out = out.replace(from, to);
  };
  once("import * as THREE from 'three';",
    "import * as THREE from 'three';\nimport { LC26_PU, harvestFidelityCeilingW, rearHydraulicFidelityNm, lc26DeployStrategy } from '@lc26-ab/power';\nimport { pitwallRiseAlt1Region, pitwallSepangLimited } from '../f1-energy-circuits';");
  once("  LOW_GRIP_ZONE_DELAY_M,", "  LOW_GRIP_ZONE_DELAY_M,\n  pitwallWindowAllows,");
  once("this.straightZones.some((z) => inDelayedLapWindow(p, z.start, z.end, delay));",
    "this.straightZones.some((z) => pitwallWindowAllows(p, z, this.flapsLowGrip === true, this.lapLengthM));");
  once("    const ers = cfg.ers;", `    const ers = cfg.ers;
    const pitwallPowerFidelity = (cfg as typeof cfg & { pitwallPowerFidelity?: true }).pitwallPowerFidelity === true;
    const sepangLimited = pitwallPowerFidelity && pitwallSepangLimited(this.ersCircuit, this.trackProgress, this.ersLowGrip);
    const otShare = this.ersOvertake ? Math.min(1, Math.max(0, this.ersOvertakeShare)) : 0;
    const dcMaxW = sepangLimited ? 250e3 : LC26_PU.normalW + otShare * (LC26_PU.overtakeW - LC26_PU.normalW);
    const maxDriveW = pitwallPowerFidelity ? dcMaxW * ers.deployEfficiency : Infinity;`);
  once("  public ersSession: EnergySession = 'practice';", `  public ersSession: EnergySession = 'practice';
  public pitwallTimedNonRace = false;`);
  once("        const dc = this.ers2026.step({", `        const brakeAheadM = this.ersBrakeAheadM();
        const valueSPerMJ = ersValueSPerMJ(speedKmh / 3.6, brakeAheadM, this.totalMassKg);
        const deployAboveSPerMJ = em ? em.deployAbove.evaluate(socN) : Number.NaN;
        const pitwallRiseAlt1Sector = pitwallPowerFidelity
          ? pitwallRiseAlt1Region(circuit, this.ersSession, this.trackProgress, this.ersLowGrip, this.pitwallTimedNonRace) : undefined;
        const dc = this.ers2026.step({
          pitwallStrategy: pitwallPowerFidelity ? lc26DeployStrategy(this.performanceMode, this.ersSession === 'race', socN,
            valueSPerMJ, deployAboveSPerMJ, speedKmh, brakeAheadM, this.wetness, this.ersLowGrip) : undefined,`);
  once("          alt1Sector: !!circuit && this.ersSession === 'race' && lapS >= 0 && circuit.alt1.some((w) => inStretch(lapS, w)),",
    `          pitwallRiseAlt1Sector,
          pitwallSepangLimited: sepangLimited,
          alt1Sector: pitwallRiseAlt1Sector === undefined && !!circuit && this.ersSession === 'race'
            && lapS >= 0 && circuit.alt1.some((w) => inStretch(lapS, w)),`);
  once("          valueSPerMJ: ersValueSPerMJ(speedKmh / 3.6, this.ersBrakeAheadM(), this.totalMassKg),\n          deployAboveSPerMJ: em ? em.deployAbove.evaluate(socN) : Number.NaN,",
    "          valueSPerMJ,\n          deployAboveSPerMJ,");
  once("    if (this.ers2026 && !ersStepped) this.ers2026.release();",
    "    if (this.ers2026 && !ersStepped) this.ers2026.release(pitwallPowerFidelity ? this.ersBoost : undefined);");
  once("    if (this.limiterTimer > 0 && tK > 0) tK = 0;", `    // Bound their combined output after normal deploy, Boost, Overtake and torque fill.
    if (pitwallPowerFidelity && tK > 0) tK = Math.min(tK, maxDriveW / Math.max(1, kOmega, omegaE));
    if (this.limiterTimer > 0 && tK > 0) tK = 0;`);
  once("    let pMech = tK * this.engineOmega;", `    let pMech = tK * this.engineOmega;
    if (pMech > maxDriveW) {
      const scale = maxDriveW / pMech;
      this.mgukTorque *= scale;
      this.lastMotorDriveNm *= scale;
      pMech = maxDriveW;
    }`);
  once("    const br = cfg.brakes;\n    const mig = br.migration ?? DEFAULT_BRAKE_MIGRATION;", `    const br = cfg.brakes;
    const pitwallHarvestCapNm = pitwallPowerFidelity ? harvestFidelityCeilingW(
      ers.maxHarvestW, this.ersEnergyJ, ers.ERS_MAX_CHARGE, this.ersRechargeLimitJ() - this.lapHarvestJ,
      speedKmh, ers.harvestEfficiency, h,
    ) / Math.max(1, 1.001 * omegaE + Math.abs(this.ersOmegaStep)) : Infinity;
    const mig = br.migration ?? DEFAULT_BRAKE_MIGRATION;`);
  once("      let cap = this.luts.mgukHarvest.evaluate(rpm);", `      let cap = this.luts.mgukHarvest.evaluate(rpm);
      if (pitwallPowerFidelity) cap = Math.min(cap, pitwallHarvestCapNm);`);
  once("        const lift = Math.min(liftW / omegaE, this.luts.mgukHarvest.evaluate(rpm), everyGear.maxAxleTorqueNm / Math.abs(ratio));", `        const lift = Math.min(liftW / omegaE, this.luts.mgukHarvest.evaluate(rpm), everyGear.maxAxleTorqueNm / Math.abs(ratio));
        const boundedLift = pitwallPowerFidelity ? Math.min(lift, pitwallHarvestCapNm) : lift;`);
  once("        tK = inp.brake > 0.05 ? Math.min(tK, -lift) : -lift;", "        tK = inp.brake > 0.05 ? Math.min(tK, -boundedLift) : -boundedLift;");
  once("        const mgukMaxNm = this.luts.mgukHarvest.evaluate(rpm) * wetScale;", `        const baseMgukMaxNm = this.luts.mgukHarvest.evaluate(rpm) * wetScale;
        const mgukMaxNm = pitwallPowerFidelity ? Math.min(baseMgukMaxNm, pitwallHarvestCapNm) : baseMgukMaxNm;`);
  once("      const friction = (i === dl || i === dr ? Math.max(0, demand - driveBrake) : demand) * w.brakeDisc.muFactor;", `      const friction = pitwallPowerFidelity && br.brakeByWire !== false && !w.isFront && (i === dl || i === dr)
        ? rearHydraulicFidelityNm(demand, driveBrake, inp.brake * (inp.brakeWheelScale ? inp.brakeWheelScale[i] : 1)
            * br.maxTorqueNm * (1 - this.brakeBias), w.brakeDisc.muFactor, inp.brake)
        : (i === dl || i === dr ? Math.max(0, demand - driveBrake) : demand) * w.brakeDisc.muFactor;`);
  once("        const room = Math.max(0, this.ersRechargeLimitJ() - this.lapHarvestJ);\n        if (e > room) {", `        const room = Math.max(0, pitwallPowerFidelity
          ? Math.min(this.ersRechargeLimitJ() - this.lapHarvestJ, ers.ERS_MAX_CHARGE - this.ersEnergyJ,
              ers.maxHarvestW * ers.harvestEfficiency * h)
          : this.ersRechargeLimitJ() - this.lapHarvestJ);
        if (e > room) {`);
  return out;
}
