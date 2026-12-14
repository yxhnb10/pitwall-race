// Native AI follows the authored track and standing-grid approach; the relay verifies progress.
export const aiWarmupMethods = String.raw`
  private pitwallWarmupActive = false;
  private pitwallWarmupTravel = new Map<string, number>();
  private pitwallWarmupGrid = new Map<string, PitwallGridRun>();

  private pitwallWarmupStep(dt: number, warmup: NonNullable<NonNullable<typeof this.pitwallSignal>["warmup"]>): void {
    this.pitwallWarmupActive = true;
    this.lightsOn = this.pitwallSignal?.warmupLights ?? 0;
    if (warmup.stage !== "lap") return;
    this.runPlanJobs();
    const L = this.track.totalLengthM;
    const rows = new Map(warmup.drivers.map(row => [row.order - 1, row]));
    for (const car of this.cars) {
      const sim = car.ai as PitwallGridCar | null;
      if (!sim || car.retired || car.removed) continue;
      const order = car.gridSlot, row = rows.get(order), target = row?.gridTarget;
      const priorS = sim.sMeters, travel = this.pitwallWarmupTravel.get(car.id) ?? 0;
      const returning = target && Math.max(travel, row?.progress ?? 0) >= L * .75;
      const remainingS = target ? wrapHalf(target.s - sim.sMeters, L) : Infinity;
      const dx = target ? target.x - sim.worldPosition.x : Infinity;
      const dz = target ? target.z - sim.worldPosition.z : Infinity;
      const distance = Math.hypot(dx, dz);
      const remaining = target && distance <= 85 && Math.abs(remainingS) <= 90
        ? dx * Math.sin(target.yawRad) + dz * Math.cos(target.yawRad) : remainingS;
      const centerApproach = returning && remainingS >= -3 && remainingS <= 430;
      const lead = this.cars.find(other => other.gridSlot === order - 1 && !other.retired)?.sim;
      const gap = lead ? wrapHalf(lead.sMeters - sim.sMeters, L) : Infinity;
      const queue = lead && gap >= -8 && gap <= 90
        ? pitwallVscPaceCap(gap - 3, sim.vxMs, lead.vxMs, lead.telemetry.longitudinalG) : Infinity;
      let route = this.pitwallWarmupGrid.get(car.id);
      if (!route && returning && target && sim.pitwallDriveRestartGrid &&
          remaining > .15 && remaining <= 11 && remainingS >= -2 && remainingS <= 15 && distance <= 16) {
        route = pitwallGridPath(sim, target);
        this.pitwallWarmupGrid.set(car.id, route);
      }
      if (route) this.pitwallGridStep(car, sim, route, dt, Infinity);
      else {
        const sample = this.track.getSampleAtDistance(sim.sMeters);
        // Occupied bays remain on either side. Stay in the corridor until after the last same-column bay.
        if (centerApproach) sim.aiLineBiasM = -aiLineOffsetM(sample, sim.racingLineId);
        const reference = pitwallNeutralReference(this.track, sim.vehicleId, sim.sMeters, sample.optimalSpeedKmh, "red") * .8;
        const brakingRange = Math.max(90, Math.max(0, sim.vxMs) ** 2 / 7.6 + 60);
        const limit = returning && remaining >= -.3 && remaining <= brakingRange
          ? Math.sqrt(7.6 * Math.max(3, remaining)) : Infinity;
        sim.aiAutopilot = true;
        const pace = Math.min(reference, limit, centerApproach ? Infinity : queue);
        sim.aiSpeedCapMs = centerApproach ? this.pitwallNeutralFollowCap(car, pace) : pace;
        sim.speedLimiterMs = sim.aiSpeedCapMs;
        sim.step(dt, EMPTY_AI_INPUTS);
      }
      this.pitwallWarmupTravel.set(car.id, travel + wrapHalf(sim.sMeters - priorS, L));
      car.prevS = sim.sMeters;
      car.clock.pitwallWarmupPosition(sim.sMeters);
      this.syncPeer(car);
    }
  }

  private pitwallEndWarmup(): void {
    if (!this.pitwallWarmupActive) return;
    for (const car of this.cars) {
      const sim = car.ai as PitwallGridCar | null;
      if (!sim) continue;
      if (this.pitwallWarmupGrid.has(car.id)) sim.pitwallReleaseRestartGrid?.();
      sim.aiSpeedCapMs = Infinity;
      sim.speedLimiterMs = undefined;
      car.control?.reset();
      car.clock.reset(sim.sMeters);
      car.prevS = sim.sMeters;
      car.startLaneM = sim.lateralOffsetM;
      car.biasM = clamp(sim.lateralOffsetM - aiLineOffsetM(this.track.getSampleAtDistance(sim.sMeters), sim.racingLineId), -6, 6);
      car.biasVelMs = 0;
      sim.aiLineBiasM = car.biasM;
    }
    this.pitwallWarmupGrid.clear();
    this.pitwallWarmupTravel.clear();
    this.pitwallWarmupActive = false;
  }
`;
