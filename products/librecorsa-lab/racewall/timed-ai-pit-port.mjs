// Session parking uses the existing native pit line, box path, speed limit and swept collision checks.
export function timedAiPitHooks(once) {
  const edit = (source, pairs) => pairs.reduce((code, [from, to]) => once(code, from, to), source);
  return {
    ai: source => edit(source, [
      ["  private pitwallNeutralStep(dt: number): void {", `  private pitwallTimedPitEntryClear(car: FieldCar, run: AiPitRun): boolean {
    const pose = run.poseAt(run.laneM), sim = car.sim, at = sim.worldPosition;
    const [fx, fz] = pitwallNose(sim);
    // The swept lane path starts at its projected pose. Only arm it when that pose is
    // a continuous handoff from the real road car and no car already occupies the merge.
    if (Math.hypot(at.x - pose.x, at.z - pose.z) > .55 ||
        fx * Math.sin(pose.yawRad) + fz * Math.cos(pose.yawRad) < .9) return false;
    const own = { ..._obbA }, other = { ..._obbB }, reach = contactBoxOf(sim).reachM;
    fillObb(sim, own);
    for (const peer of this.cars) {
      const p = peer.sim.worldPosition;
      if (peer === car || peer.removed || Math.abs(at.y - p.y) > 1.5 ||
          Math.hypot(at.x - p.x, at.z - p.z) > reach + contactBoxOf(peer.sim).reachM + 1) continue;
      fillObb(peer.sim, other);
      if (resolveCarToCarObbCollision(own, other).penetrationM > .01) return false;
      const projected = { ...own, x: pose.x, z: pose.z, fwdX: Math.sin(pose.yawRad), fwdZ: Math.cos(pose.yawRad) };
      if (resolveCarToCarObbCollision(projected, other).penetrationM > .01) return false;
    }
    return true;
  }
  private pitwallTimedPitAdvanceClear(car: FieldCar, run: AiPitRun, from: number, to: number): number {
    const here = run.poseAt(from), at = car.sim.worldPosition;
    const [fx, fz] = pitwallNose(car.sim), yawBias = Math.atan2(fx, fz) - here.yawRad;
    // The lane path drives the kinematic root. Collision checks see the world body reference just below it.
    // Keep this offset in the sweep or a blocked car gains the same few millimetres every frame.
    const dx = at.x - here.x, dz = at.z - here.z, settled = Math.hypot(dx, dz) <= .08;
    const poseAt = (m: number) => {
      const p = run.poseAt(m);
      if (!settled) return p; // short, separately validated handoff from the road
      const turn = p.yawRad - here.yawRad, c = Math.cos(turn), s = Math.sin(turn);
      return { ...p, x: p.x + dx * c + dz * s, z: p.z + dz * c - dx * s, yawRad: p.yawRad + yawBias };
    };
    const own = contactBoxOf(car.sim);
    let end = to;
    if (to > from) for (const peer of this.cars) {
      if (peer === car || peer.removed || !peer.pitRun || !peer.pitRun.timedParking) continue;
      const other = peer.pitRun, gap = other.laneM - from;
      if (gap < -1e-5 || (gap <= 1e-5 && peer.gridSlot > car.gridSlot)) continue;
      const dimensions = contactBoxOf(peer.sim);
      const space = own.halfLengthM + dimensions.halfLengthM + .25;
      if (gap > to - from + space) continue;
      const lateral = Math.abs(run.poseAt(end).offsetM - other.poseAt(other.laneM).offsetM);
      if (lateral < own.halfWidthM + dimensions.halfWidthM + .25) end = Math.max(from, Math.min(end, other.laneM - space));
    }
    return this.pitwallAdvanceClear(car, from, end, poseAt);
  }
  private pitwallTimedPitStep(car: FieldCar, dt: number): boolean {
    const signal = this.pitwallSignal, lane = this.pitLane, sim = car.ai;
    if (!signal?.timed || !lane || !sim) return false;
    const id = this.pitwallDriverId(car);
    const plan = signal.drivers.find(d => d.id === id)?.timedPit;
    const box = plan && plan.box === car.pitBox + 1 ? lane.boxes[car.pitBox] : null;
    if (!box && !car.pitRun?.timedParking) return false;
    if (car.removed || car.retired) return true;
    if (car.pitRun) {
      if (box && car.pitRun.phase !== "out") car.pitRun.timedParking = true;
      this.stepPit(car, dt);
    } else if (box) {
      const L = this.track.totalLengthM, toEntry = wrapHalf(lane.entryTrackS(AI_PIT_TAKEOVER_BEFORE_M) - sim.sMeters, L);
      const place = sim.telemetry.pitLane;
      const entry = place || (toEntry <= 1 && toEntry >= -21);
      let joined = false;
      if (entry && (!place || place.laneM <= box.laneM + .3)) {
        const run = new AiPitRun(lane, box, { x: sim.worldPosition.x, z: sim.worldPosition.z, speedMs: sim.vxMs, laneM: place?.laneM },
          { compound: sim.tireCompound, weather: false, repairS: 0 }, car.rng);
        run.timedParking = true;
        run.timedDocking = true;
        if (this.pitwallTimedPitEntryClear(car, run)) {
          car.pitRun = run;
          car.pitWant = null;
          car.learner?.interrupt();
          this.stepPit(car, dt);
          joined = true;
        }
      }
      if (!joined) {
        const pace = signal.paceFor?.(id), sample = this.track.getSampleAtDistance(sim.sMeters);
        const reference = pace?.targetKmh != null ? pace.targetKmh / 3.6
          : pitwallNeutralReference(this.track, sim.vehicleId, sim.sMeters, sample.optimalSpeedKmh, "red");
        const cap = pitwallAiDeltaPace(reference, pace?.deltaS);
        const pitSpeed = lane.limitKmh / 3.6;
        let approach = toEntry > -30 && toEntry < 150 ? Math.sqrt(pitSpeed ** 2 + 8 * Math.max(0, toEntry)) : Infinity;
        if (toEntry >= -21 && toEntry <= AI_PIT_MOVE_OVER_M) {
          const edge = lane.side * Math.max(0, sample.width / 2 - 1.6);
          car.biasM += clamp(edge - aiLineOffsetM(sample, sim.racingLineId) - car.biasM, -2.5 * dt, 2.5 * dt);
          sim.aiLineBiasM = car.biasM;
          // Everyone occupies the same entry corridor by the turn-off. Keep its approach single-file
          // even while the preceding car is still moving sideways toward the painted pit line.
          for (const peer of this.cars) {
            if (peer === car || peer.removed || peer.retired || peer.pitRun) continue;
            if (!signal.drivers.some(d => d.id === this.pitwallDriverId(peer) && d.timedPit)) continue;
            const gap = wrapHalf(peer.sim.sMeters - sim.sMeters, L);
            if (gap < -.03 || gap > 120 || (gap <= .03 && peer.gridSlot > car.gridSlot)) continue;
            const spacing = contactBoxOf(sim).halfLengthM + contactBoxOf(peer.sim).halfLengthM + 2.4;
            approach = Math.min(approach, Math.sqrt(Math.max(0, peer.sim.vxMs) ** 2 + 7.2 * Math.max(0, gap - spacing)));
          }
        }
        sim.aiAutopilot = true;
        sim.aiSpeedCapMs = this.pitwallNeutralFollowCap(car, Math.min(cap, approach));
        sim.speedLimiterMs = sim.aiSpeedCapMs;
        sim.step(dt, EMPTY_AI_INPUTS);
      }
    }
    car.prevS = sim.sMeters;
    car.clock.pitwallNeutral(sim.sMeters);
    return true;
  }
  private pitwallTimedRedStep(dt: number): void {
    this.incidents.length = 0;
    for (const car of this.cars) {
      car.contact = false;
      this.pitwallTimedPitStep(car, dt);
    }
    this.resolveContacts();
    for (const car of this.cars) {
      if (car.contact && !car.removed) this.applyDamage(car);
      this.syncPeer(car);
    }
  }
  private pitwallNeutralStep(dt: number): void {`],
      ["      this.pitwallNeutralStep(dt);", "      if (this.pitwallSignal.timed) this.pitwallTimedRedStep(dt);\n      else this.pitwallNeutralStep(dt);"],
      ["      if (this.pitwallManaged) sim.speedLimiterMs = undefined;\n      if (car.pitRun || this.turnIntoPits(car))", `      if (this.pitwallManaged) sim.speedLimiterMs = undefined;
      if (this.pitwallTimedPitStep(car, dt)) continue;
      if (car.pitRun || this.turnIntoPits(car))`],
      ["      ? (from, to) => this.pitwallAdvanceClear(car, from, to, m => run.poseAt(m)) : undefined);", `      ? (from, to) => run.timedParking ? this.pitwallTimedPitAdvanceClear(car, run, from, to)
        : this.pitwallAdvanceClear(car, from, to, m => run.poseAt(m)) : undefined,
      run.timedParking && Boolean(this.pitwallSignal?.drivers.find(d => d.id === this.pitwallDriverId(car))?.timedPit));`],
    ]),
    pit: source => edit(source, [
      ["  holdS = 0;", "  holdS = 0;\n  pitwallRecovery = false;\n  timedParking = false;\n  timedDocking = false;"],
      ["    start: { x: number; z: number; speedMs: number },", "    start: { x: number; z: number; speedMs: number; laneM?: number },"],
      ["    const near = lane.nearestLaneM(start.x, start.z, lane.leaveM + 60);", `    const near = lane.nearestLaneM(start.x, start.z, Math.max(lane.leaveM + 60, (start.laneM ?? 0) + 3));`],
      ["      const into = Math.max(INTO_BOX_M, Math.abs(b.offsetM) * 2.4);\n      const out = Math.max(OUT_OF_BOX_M, Math.abs(b.offsetM) * 2.2);", `      // Timed returns use adjoining numbered bays. Stay in the drive-through lane until the assigned bay.
      const into = this.timedDocking ? 6 : Math.max(INTO_BOX_M, Math.abs(b.offsetM) * 2.4);
      const out = this.timedDocking ? 6 : Math.max(OUT_OF_BOX_M, Math.abs(b.offsetM) * 2.2);`],
      ["  step(dt: number, exitClear: boolean, advanceClear?: (from: number, to: number) => number):", `  step(dt: number, exitClear: boolean, advanceClear?: (from: number, to: number) => number, holdTimed = false):`],
      ["    if (this.phase === \"service\") {\n      this.serviceLeftS", `    if (this.phase === "service") {
      if (this.timedParking) {
        const pose = this.poseAt(this.laneM);
        // Keep the pose of an existing normal stop until it is parked and permitted to leave.
        if (!holdTimed) { this.timedDocking = true; this.phase = "out"; }
        return { pose, serviced: false, release: false };
      }
      this.serviceLeftS`],
      ["      else v = Math.min(v, this.limitMs);", "      else v = Math.min(this.timedParking ? v + PULL_AWAY * dt : v, this.limitMs);"],
      ["      const toStop = stopAt - m;", `      const toStop = stopAt - m;
      if (this.timedParking) v = Math.min(v, Math.sqrt(2.3 ** 2 + 2 * BOX_DECEL * Math.max(0, toStop - 7)));`],
    ]),
  };
}
