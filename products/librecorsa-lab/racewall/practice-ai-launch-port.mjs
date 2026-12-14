// An AI supplies the same native Manual inputs available to a human driver.
export function practiceAiLaunchHooks(once) {
  return source => {
    source = once(source, "  private pitwallTimedRedStep(dt: number): void {", String.raw`  private pitwallPracticeManual = new Map<string, {
    elapsed: number; released: boolean; gearbox: boolean; autoClutch: boolean;
  }>();

  private pitwallPracticeRelease(car: FieldCar): void {
    const sim = car.ai as PitwallGridCar | null;
    if (!sim) return;
    if (this.pitwallGridM.delete(car.id)) sim.pitwallReleaseRestartGrid?.();
    const state = this.pitwallPracticeManual.get(car.id);
    if (!state) return;
    sim.autoGearbox = state.gearbox;
    sim.autoClutch = state.autoClutch;
    sim.aiAutopilot = true;
    sim.aiSpeedCapMs = Infinity;
    sim.speedLimiterMs = undefined;
    this.pitwallPracticeManual.delete(car.id);
  }

  private pitwallPracticeStep(car: FieldCar, dt: number): boolean {
    const signal = this.pitwallSignal, sim = car.ai as PitwallGridCar | null;
    if (!signal?.timed || !sim || car.retired || car.removed) return false;
    const plan = signal.drivers.find(d => d.grid === car.gridSlot + 1)?.practiceLaunch;
    if (signal.red || signal.neutral || !plan || !["return-to-grid", "ready", "launching"].includes(plan.phase)) {
      this.pitwallPracticeRelease(car);
      return false;
    }
    if (plan.phase === "ready" || plan.phase === "launching") {
      let state = this.pitwallPracticeManual.get(car.id);
      if (!state) {
        this.pitwallPracticeRelease(car);
        state = { elapsed: 0, released: false, gearbox: sim.autoGearbox, autoClutch: sim.autoClutch };
        this.pitwallPracticeManual.set(car.id, state);
      }
      state.elapsed += dt;
      if (!state.released && Math.abs(sim.vxMs) < 8) {
        sim.aiAutopilot = false;
        sim.autoGearbox = sim.autoClutch = false;
        sim.aiSpeedCapMs = Infinity;
        sim.speedLimiterMs = undefined;
        const hold = .45 + (car.gridSlot % 7) * .135;
        const clutch = Math.max(0, Math.min(1, (hold + .42 - state.elapsed) / .42));
        sim.step(dt, { selectGear: 1, clutchBound: true, clutch, throttle: state.elapsed >= hold ? .89 : .64,
          brake: state.elapsed < hold ? .72 : 0, analogSteer: 0 });
        car.prevS = sim.sMeters;
        car.clock.pitwallNeutral(sim.sMeters);
        return true;
      }
      state.released = true;
      sim.autoGearbox = state.gearbox;
      sim.autoClutch = state.autoClutch;
    } else if (this.pitwallPracticeManual.has(car.id)) this.pitwallPracticeRelease(car);

    const L = this.track.totalLengthM, sample = this.track.getSampleAtDistance(sim.sMeters);
    const target = plan.phase === "return-to-grid" && plan.target ? { ...plan.target, progress: plan.progress } : null;
    const remainingS = target ? wrapHalf(target.s - sim.sMeters, L) : Infinity;
    const dx = target ? target.x - sim.worldPosition.x : Infinity;
    const dz = target ? target.z - sim.worldPosition.z : Infinity;
    const distance = Math.hypot(dx, dz);
    const remaining = target && distance <= 85 && Math.abs(remainingS) <= 90
      ? dx * Math.sin(target.yawRad) + dz * Math.cos(target.yawRad) : remainingS;
    let route = this.pitwallGridM.get(car.id);
    if (route && (!target || route.target.s !== target.s)) {
      this.pitwallPracticeRelease(car);
      route = undefined;
    }
    if (!route && target && sim.pitwallDriveRestartGrid && remaining > .15 && remaining <= 11 &&
        remainingS >= -2 && remainingS <= 15 && distance <= 16) {
      route = pitwallGridPath(sim, target);
      this.pitwallGridM.set(car.id, route);
    }
    if (route) this.pitwallGridStep(car, sim, route, dt, Infinity);
    else {
      const awaitingBay = plan.phase === "return-to-grid" && !target && plan.progress >= L * .76;
      const first = awaitingBay && signal.practiceGrid?.reduce((n, bay) => Math.min(n, bay.s), Infinity);
      const waitingDistance = typeof first === "number" && Number.isFinite(first) ? wrapHalf(first - 22 - sim.sMeters, L) : Infinity;
      const center = target && remainingS >= -3 && remainingS <= 430 || awaitingBay && waitingDistance < 430;
      if (center) sim.aiLineBiasM = -aiLineOffsetM(sample, sim.racingLineId);
      const reference = pitwallNeutralReference(this.track, sim.vehicleId, sim.sMeters, sample.optimalSpeedKmh, "red") * .8;
      const brakeRange = Math.max(90, Math.max(0, sim.vxMs) ** 2 / 7.6 + 60);
      const dockPace = target && remaining >= -.3 && remaining <= brakeRange
        ? Math.sqrt(7.6 * Math.max(3, remaining)) : Infinity;
      const waitPace = waitingDistance >= -12 && waitingDistance <= brakeRange
        ? Math.sqrt(7.6 * Math.max(0, waitingDistance - 1)) : Infinity;
      sim.aiAutopilot = true;
      sim.aiSpeedCapMs = this.pitwallNeutralFollowCap(car, Math.min(reference, dockPace, waitPace));
      sim.speedLimiterMs = sim.aiSpeedCapMs;
      sim.step(dt, EMPTY_AI_INPUTS);
    }
    car.prevS = sim.sMeters;
    car.clock.pitwallNeutral(sim.sMeters);
    return true;
  }
  private pitwallTimedRedStep(dt: number): void {`);
    source = once(source, "      this.pitwallTimedPitStep(car, dt);", "      this.pitwallPracticeRelease(car);\n      this.pitwallTimedPitStep(car, dt);");
    source = once(source, "      if (this.pitwallTimedPitStep(car, dt)) continue;", "      if (this.pitwallPracticeStep(car, dt)) continue;\n      if (this.pitwallTimedPitStep(car, dt)) continue;");
    return once(source,
      "        sim.pitwallSetVsc?.(s.vsc !== null || s.red || scHold);\n        sim.pitwallSetAeroLocked?.(!!s.warmup || s.vsc !== null || s.neutral || scHold);",
      "        const postPractice = d.practiceLaunch != null && d.practiceLaunch.phase !== \"awaiting-finish\";\n" +
      "        sim.pitwallSetVsc?.(s.vsc !== null || s.red || scHold || postPractice);\n" +
      "        sim.pitwallSetAeroLocked?.(!!s.warmup || s.vsc !== null || s.neutral || scHold || postPractice);");
  };
}
