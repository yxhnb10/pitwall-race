// Pit-lane penalties follow the original pit route and its collision checks. They cannot call the crew.
export function aiPitPenaltyHooks(once) {
  const edit = (source, pairs) => pairs.reduce((code, [from, to]) => once(code, from, to), source);
  return {
    ai: source => edit(source, [
      ["  private pitSideBias(car: FieldCar, me: SimulatorCar, dt: number): number | null {", `  private pitwallPitPenalty(car: FieldCar) {
    return this.pitwallManaged && car.ai && !car.removed && !car.retired && car.finishTimeS === null
      ? this.pitwallSignal?.pitPenalties?.find(row => row.driver === this.pitwallDriverId(car)) : null;
  }
  private pitwallPenaltyPitStep(car: FieldCar, dt: number): boolean {
    if (car.pitRun?.pitwallPitPenalty) { this.stepPit(car, dt); return true; }
    const command = this.pitwallPitPenalty(car), lane = this.pitLane, sim = car.ai;
    if (!command || command.serving || !this.pitwallSignal?.pitPenaltyGreen || !lane || !sim || car.pitRun ||
        car.control?.mode !== 'racing') return false;
    const box = command.kind === 'stop-go' ? lane.boxes[car.pitBox] : null;
    if (command.kind === 'stop-go' && !box) return false;
    const L = this.track.totalLengthM, toEntry = wrapHalf(lane.entryTrackS(AI_PIT_TAKEOVER_BEFORE_M) - sim.sMeters, L);
    const place = sim.telemetry.pitLane;
    if (toEntry < -21 || toEntry > AI_PIT_MOVE_OVER_M) return false;
    const limit = lane.limitKmh / 3.6;
    if (toEntry < 150) sim.aiSpeedCapMs = this.pitwallNeutralFollowCap(car,
      Math.min(sim.aiSpeedCapMs ?? Infinity, Math.sqrt(limit ** 2 + 8 * Math.max(0, toEntry))));
    if (!place && toEntry > 1) return false;
    // A new attempt must still pass the transponder entry line. Never start in the lane behind this line.
    if (place && place.laneM >= Math.max(0, lane.limitStartM - 8)) return false;
    if (!this.weatherTyres.entryOpen(car.code, this.raceTimeS, false)) return false;
    const run = new AiPitRun(lane, box, { x: sim.worldPosition.x, z: sim.worldPosition.z, speedMs: sim.vxMs, laneM: place?.laneM },
      { compound: sim.tireCompound, repairS: 0 }, car.rng);
    run.pitwallPitPenalty = { id: command.id, kind: command.kind };
    run.timedDocking = command.kind === 'stop-go';
    if (!this.pitwallTimedPitEntryClear(car, run)) return false;
    this.weatherTyres.noteEntry(car.code, this.raceTimeS);
    car.pitRun = run;
    car.learner?.interrupt();
    this.stepPit(car, dt);
    return true;
  }
  private pitSideBias(car: FieldCar, me: SimulatorCar, dt: number): number | null {`],
      ["    if (!lane || !car.pitWant || car.pitRun) return null;", `    const penalty = this.pitwallPitPenalty(car);
    if (!lane || car.pitRun || (penalty ? !this.pitwallSignal?.pitPenaltyGreen : !car.pitWant)) return null;`],
      ["    if (!lane || !sim || !car.pitWant || car.pitRun || this.phase === 'lights') return false;", `    if (!lane || !sim || !car.pitWant || car.pitRun || this.phase === 'lights' || this.pitwallPitPenalty(car)) return false;`],
      ["      if (this.pitwallTimedPitStep(car, dt)) continue;", `      if (this.pitwallPenaltyPitStep(car, dt)) continue;
      if (this.pitwallTimedPitStep(car, dt)) continue;`],
      ["    const r = run.step(dt, this.pitExitClear(car), this.pitwallManaged", `    if (run.pitwallPitPenalty) {
      const command = this.pitwallPitPenalty(car);
      run.pitwallPenaltyHold = !!command && command.id === run.pitwallPitPenalty.id && command.serving &&
        command.holdMs > 0 && !this.pitwallSignal?.neutral;
    }
    const r = run.step(dt, this.pitExitClear(car), this.pitwallManaged`],
      ["? (from, to) => run.timedParking ? this.pitwallTimedPitAdvanceClear(car, run, from, to)",
       "? (from, to) => (run.timedParking || run.pitwallPitPenalty) ? this.pitwallTimedPitAdvanceClear(car, run, from, to)"],
      ['if (peer === car || peer.removed || !peer.pitRun || !peer.pitRun.timedParking) continue;',
       'if (peer === car || peer.removed || !peer.pitRun || (!run.pitwallPitPenalty && !peer.pitRun.timedParking)) continue;'],
      ['pitWork: c.pitRun?.phase === "service",', 'pitWork: c.pitRun?.phase === "service" && !c.pitRun.pitwallPitPenalty,'],
      ["      let pit = this.pitwallPitM.get(c.id);\n      const place = sim.telemetry.pitLane;", `      let pit = this.pitwallPitM.get(c.id);
      const place = sim.telemetry.pitLane;
      if (!form && !pit && c.pitRun?.pitwallPitPenalty && place && Math.abs(place.offsetM) > .35) {
        // Red cancels the hold. Rejoin the fast lane along the existing box exit instead of snapping sideways.
        this.stepPit(c, dt);
        c.prevS = sim.sMeters;
        c.clock.pitwallNeutral(sim.sMeters);
        continue;
      }`],
    ]),
    pit: source => edit(source, [
      ["  timedDocking = false;", `  timedDocking = false;
  pitwallPitPenalty: { id: string; kind: "drive-through" | "stop-go" } | null = null;
  pitwallPenaltyHold = false;`],
      ["    let o = this.startOffsetM * (1 - smooth((m - this.startLaneM) / BLEND_IN_M));", `    // Complete the lane approach before the penalty transponder gate, even from the outside of the GP entry.
    const blendM = this.pitwallPitPenalty ? 37 : BLEND_IN_M;
    let o = this.startOffsetM * (1 - smooth((m - this.startLaneM) / blendM));`],
      ['    if (this.phase === "service") {\n      if (this.timedParking)', `    if (this.phase === "service") {
      if (this.pitwallPitPenalty) {
        const pose = this.poseAt(this.laneM);
        if (!this.pitwallPenaltyHold) this.phase = "out";
        return { pose, serviced: false, release: false };
      }
      if (this.timedParking)`],
      ["      else v = Math.min(this.timedParking ? v + PULL_AWAY * dt : v, this.limitMs);",
       "      else v = Math.min(this.timedParking || this.pitwallPitPenalty ? v + PULL_AWAY * dt : v, this.limitMs);"],
      ["      const stopAt = this.box ? this.box.laneM : (lane.limitStartM + lane.limitEndM) / 2;", `      if (this.pitwallPitPenalty?.kind === "drive-through") {
        if (m >= lane.limitStartM) this.phase = "out";
      } else {
      const stopAt = this.box ? this.box.laneM : (lane.limitStartM + lane.limitEndM) / 2;`],
      ['        return { pose: this.poseAt(this.laneM), serviced, release: false };\n      }\n    } else {\n      // Out:',
       '        return { pose: this.poseAt(this.laneM), serviced, release: false };\n      }\n      }\n    } else {\n      // Out:'],
    ]),
  };
}
