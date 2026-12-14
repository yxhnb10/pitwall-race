// Native display/physics consumes official progress; only the relay can award a red lap.
export function redLapHooks(once) {
  const edit = (source, pairs) => pairs.reduce((code, [from, to]) => once(code, from, to), source);
  return {
    results: source => edit(source, [
      ["  private pitwallEpoch = 0;", `  private pitwallEpoch = 0;
  private pitwallUntimedLap = false;

  private pitwallApplyCountedDistance(countedLaps?: number, countedDistM?: number | null): boolean {
    const length = this.lapLengthM;
    if (typeof countedLaps !== "number" || !Number.isSafeInteger(countedLaps) || countedLaps < 0 ||
        typeof countedDistM !== "number" || !Number.isFinite(countedDistM) ||
        countedDistM < (countedLaps - 1) * length || countedDistM >= (countedLaps + 1) * length) return false;
    if (this.finishTimeS === null) {
      this.lapsDone = countedLaps;
      this.distM = countedDistM;
    }
    return true;
  }

  pitwallRedProgress(s: number, raceTimeS: number, countedLaps?: number, countedDistM?: number | null): void {
    this.pitwallNeutral(s);
    this.pitwallApplyCountedDistance(countedLaps, countedDistM);
    this.pitwallUntimedLap = true;
    this.lastCrossingLapMs = null;
    if (Number.isFinite(raceTimeS)) this.lapStartS = raceTimeS;
  }

  pitwallRedResume(s: number, epoch: number, countedLaps?: number, countedDistM?: number | null): void {
    if (this.pitwallEpoch === epoch) return;
    if (!this.pitwallApplyCountedDistance(countedLaps, countedDistM)) {
      this.pitwallAlign(s, epoch);
      return;
    }
    this.pitwallEpoch = epoch;
    const length = this.lapLengthM;
    const previousS = ((this.distM % length) + length) % length;
    // Carry the short, normal movement since the latest relay sample, including
    // a real green crossing. A placement or larger gap only anchors the sample.
    const distanceSince = wrapHalf(s - previousS, length);
    this.prevS = Math.abs(distanceSince) <= 24 ? previousS : s;
    // A rolling release may coincide with the relay's verified line crossing.
    // That starts the next fully green lap with the frozen clock as its origin.
    const startsOnLine = previousS <= 8 && Math.abs(distanceSince) <= 24 &&
      Math.floor(this.distM / length) === this.lapsDone && this.lapsDone > 0;
    this.pitwallUntimedLap = !startsOnLine;
    this.currentLapInvalid = !startsOnLine;
  }`],
      ["    this.startDistM = this.distM;\n    this.finishTimeS = null;", "    this.startDistM = this.distM;\n    this.pitwallEpoch = 0;\n    this.pitwallUntimedLap = false;\n    this.finishTimeS = null;"],
      [`    this.distM += wrapHalf(sMeters - this.prevS, L);
    this.prevS = sMeters;
    const laps = Math.floor(this.distM / L);`, `    const previousS = this.prevS;
    this.distM += wrapHalf(sMeters - previousS, L);
    this.prevS = sMeters;
    const laps = Math.floor(this.distM / L);
    // A standing restart can re-anchor behind the line. The first green
    // crossing starts the next timed lap without awarding a duplicate lap.
    if (this.pitwallUntimedLap && laps === this.lapsDone && previousS > L * .8 && sMeters < L * .2 &&
        wrapHalf(sMeters - previousS, L) > 0) {
      this.pitwallUntimedLap = false;
      this.currentLapInvalid = false;
      this.lapStartS = raceTimeS;
    }`],
      [`      const lapMs = (raceTimeS - this.lapStartS) * 1000;
      this.lastCrossingLapMs = lapMs;
      const valid = !this.currentLapInvalid;
      this.currentLapInvalid = false;
      this.completedLaps.push({ lap: laps, startS: this.lapStartS, endS: raceTimeS, lapMs, valid });
      // The first lap starts from the grid: still a lap, as on a timing screen
      if (valid && lapMs > 1000 && (this.bestLapMs === null || lapMs < this.bestLapMs)) this.bestLapMs = Math.round(lapMs);
      if (lapMs > 1000) this.lastLapMs = Math.round(lapMs);`, `      if (this.pitwallUntimedLap) {
        // Returning and forming count for distance. A lap interrupted by red is
        // not comparable to a timed lap, including its final fraction after green.
        this.lastCrossingLapMs = null;
      } else {
        const lapMs = (raceTimeS - this.lapStartS) * 1000;
        const valid = !this.currentLapInvalid;
        this.lastCrossingLapMs = lapMs;
        this.completedLaps.push({ lap: laps, startS: this.lapStartS, endS: raceTimeS, lapMs, valid });
        if (valid && lapMs > 1000 && (this.bestLapMs === null || lapMs < this.bestLapMs)) this.bestLapMs = Math.round(lapMs);
        if (lapMs > 1000) this.lastLapMs = Math.round(lapMs);
      }
      this.pitwallUntimedLap = false;
      this.currentLapInvalid = false;`],
    ]),
    driver: source => edit(source, [
      [`      if (mpRace && warmup) mpRace.pitwallWarmupPosition(physics.sMeters);
      if (mpRace && mpFrame && mpFrame.phase === "racing" && !warmup && !frozen && !stewards?.hold) {
        if (stewards?.neutral) mpRace.lapClock.pitwallNeutral(physics.sMeters);
        else {
          if (stewards?.epoch) mpRace.lapClock.pitwallAlign(physics.sMeters, stewards.epoch);
          mpRace.lapClock.update(physics.sMeters, mpFrame.raceTimeS, timed ? Infinity : mpRace.start.laps, !timed && mpRace.flagOut);
        }
      }`, `      if (mpRace && warmup) mpRace.pitwallWarmupPosition(physics.sMeters);
      if (mpRace && mpFrame?.phase === "racing" && !warmup && stewards?.neutral && !timed) {
        mpRace.lapClock.pitwallRedProgress(physics.sMeters, mpFrame.raceTimeS, stewards.countedLaps, stewards.countedDistM);
      } else if (mpRace && mpFrame?.phase === "racing" && !warmup && !frozen && !stewards?.hold) {
        if (stewards?.neutral) mpRace.lapClock.pitwallNeutral(physics.sMeters);
        else {
          if (stewards?.epoch && !timed) mpRace.lapClock.pitwallRedResume(physics.sMeters, stewards.epoch,
            stewards.countedLaps, stewards.countedDistM);
          else if (stewards?.epoch) mpRace.lapClock.pitwallAlign(physics.sMeters, stewards.epoch);
          mpRace.lapClock.update(physics.sMeters, mpFrame.raceTimeS, timed ? Infinity : mpRace.start.laps, !timed && mpRace.flagOut);
        }
      }`],
    ]),
    ai: source => edit(source, [
      ["      if (c) {\n        c.sim.pitwallNoRecovery = true;", `      if (c) {
        if (s.neutral && this.phase === "racing" && s.restart)
          c.clock.pitwallRedProgress(c.sim.sMeters, this.raceTimeS, d.countedLaps, d.countedDistM);
        c.sim.pitwallNoRecovery = true;`],
      ["        c.clock.pitwallAlign(c.sim.sMeters, this.pitwallEpoch);", `        const authority = this.pitwallSignal.drivers.find(d => d.id === "ai_" + (c.gridSlot + 1));
        c.clock.pitwallRedResume(c.sim.sMeters, this.pitwallEpoch, authority?.countedLaps, authority?.countedDistM);`],
      ["        car.stats.lapTimesMs.push(Math.round(clock.lastCrossingLapMs ?? 0));\n        car.stats.lapPositions.push(this.positionOf(car));", `        if (clock.lastCrossingLapMs !== null) {
          car.stats.lapTimesMs.push(Math.round(clock.lastCrossingLapMs));
          car.stats.lapPositions.push(this.positionOf(car));
        }`],
    ]),
  };
}
