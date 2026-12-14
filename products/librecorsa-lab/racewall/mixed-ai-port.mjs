// Route the stock player controls into a managed AI field. Car dynamics, contact and renderers stay shared.
export function mixedAiHooks(once) {
  const edit = (source, pairs) => pairs.reduce((code, [from, to]) => once(code, from, to), source);
  return {
    session: source => edit(source, [
      ["      drillField?.pitwallSync(drillSignal);", `      drillField?.pitwallSync(drillSignal);
      const pilotRoom = drill.room?.managedSolo && drill.room.pilotId ? drill.room : null;
      const pilotDriving = !!drillField && !!pilotRoom && drillField.sims().includes(physics);
      const pilotRow = pilotDriving ? pilotRoom?.drivers.find(row => row.id === pilotRoom.pilotId) : undefined;
      const pilotWarmup = pilotDriving ? drillSignal?.warmup?.stage ?? null : null;
      const pilotFormation = pilotDriving ? drillSignal?.restart?.stage ?? null : null;
      const pilotTimed = pilotDriving && !!drillSignal?.timed;
      const pilotOnline = pilotDriving && !!drillSignal && !!pilotRow && !drillSignal.hold && !pilotRow.dq && !pilotRow.retired;
      const pilotPractice = pilotTimed && pilotRow?.practiceLaunch ?
        { phase: pilotRow.practiceLaunch.phase, slot: pilotRow.practiceLaunch.slot, slots: pilotRoom?.practiceGrid } as PracticeLaunch : null;
      const pilotPenalty = pilotRow ? drillSignal?.pitPenalties?.find(entry => entry.driver === pilotRow.id) : undefined;
      const pilotLights = pilotOnline && !pilotTimed && (pilotWarmup === "lights" || pilotFormation === "lights" ||
        (!pilotWarmup && !pilotFormation && drillSignal!.untilGoMs > 0 && drillSignal!.untilGoMs <= 5500));
      const pilotMayDrive = pilotOnline && !pilotRow?.returnedToPit &&
        !(pilotTimed && drillSignal?.red && pilotRow?.timedPit?.state === "parked") &&
        (pilotLights || pilotWarmup === "lap" || (!pilotWarmup && (pilotRoom?.phase !== "grid" || pilotTimed)));
      const drillSpectating = !!drillField && !pilotDriving;`],
      ['      const timed = stewards?.timed ?? null;', `      const pilotSession = pilotTimed && (pilotRoom?.sessionType === "practice" || pilotRoom?.sessionType === "qualifying")
        ? pilotRoom.sessionType : null;
      const timed = stewards?.timed ?? pilotSession;`],
      ['        ? ownRoom.practiceLaunch ?? null : null;', '        ? ownRoom.practiceLaunch ?? null : pilotPractice;'],
      ['      physics.pitwallNoRecovery = multiplayerSync.inPitwallRace;', '      physics.pitwallNoRecovery = multiplayerSync.inPitwallRace || pilotDriving;'],
      ['      showPracticeGrid(multiplayerSync.pitwallOnline ? practiceLaunch : null, ownRoom?.self);',
        '      showPracticeGrid(multiplayerSync.pitwallOnline || pilotOnline ? practiceLaunch : null, ownRoom?.self ?? pilotRoom?.pilotId ?? undefined);'],
      ['      const scHeld = Boolean(stewards?.safetyCar && !stewards.safetyCar.self?.cleared);', `      const pilotScHeld = pilotDriving && !!drillSignal?.safetyCar &&
        !drillSignal.safetyCar.drivers?.find(row => row.id === pilotRow?.id)?.cleared;
      const scHeld = pilotScHeld || Boolean(stewards?.safetyCar && !stewards.safetyCar.self?.cleared);`],
      ['      managedCar.pitwallSetAeroLocked?.(warmup !== null || vsc !== null || scHeld || postTimedFlag);', `      const pilotAeroHold = pilotDriving && (!!pilotWarmup || !!drillSignal?.neutral || !!drillSignal?.vsc ||
        !!pilotPractice && pilotPractice.phase !== "awaiting-finish");
      managedCar.pitwallSetAeroLocked?.(warmup !== null || vsc !== null || scHeld || postTimedFlag || pilotAeroHold);`],
      ['      managedCar.pitwallSetVsc?.(vsc !== null || scHeld);',
        '      managedCar.pitwallSetVsc?.(vsc !== null || scHeld || pilotDriving && !!drillSignal?.vsc);'],
      ['      const officialManualLights = officialControls && (mpRace.start.manualStart === true || ownRoom?.manualStart === true) && !timed &&',
        '      const officialManualLights = pilotLights || officialControls && (mpRace.start.manualStart === true || ownRoom?.manualStart === true) && !timed &&'],
      ['      const practiceStartReady = officialControls && !stewards.hold && practiceLaunch?.phase === "ready";',
        '      const practiceStartReady = (pilotOnline || officialControls && !stewards.hold) && practiceLaunch?.phase === "ready";'],
      ['      const manualAssist = manualStartVehicle === physics && officialControls && (officialManualLights || practiceStartReady ||',
        '      const manualAssist = manualStartVehicle === physics && (pilotOnline || officialControls) && (officialManualLights || practiceStartReady ||\n        pilotDriving && (pilotPractice?.phase === "launching" || !pilotTimed && !pilotWarmup && !pilotFormation && pilotRoom?.phase === "racing") && Math.abs(physics.vxMs) < 7 ||'],
      ['        !stewards.hold && (timed ? practiceLaunch?.phase === "launching"',
        '        !pilotDriving && !stewards?.hold && (timed ? practiceLaunch?.phase === "launching"'],
      ['      multiplayerSync.pitwallManualGear = manualAssist ? physics.telemetry.gear : null;',
        '      multiplayerSync.pitwallManualGear = !pilotDriving && manualAssist ? physics.telemetry.gear : null;\n      drill.pilotGear = pilotDriving && manualAssist ? physics.telemetry.gear : null;'],
      ['        const gridHeld = raceInWorker', '        const gridHeld = pilotDriving ? officialManualLights || practiceHeld : raceInWorker'],
      ['          pitStop.boxIndex = mpRace && multiplayerSync.inPitwallRace ? mpRace.gridSlot :',
        '          pitStop.boxIndex = pilotDriving && pilotRow?.grid ? pilotRow.grid - 1 : mpRace && multiplayerSync.inPitwallRace ? mpRace.gridSlot :'],
      ['            canService: officialRaceCrewOpen && !stewards?.pitPenalty?.crewBlocked &&',
        '            canService: officialRaceCrewOpen && (!pilotDriving || pilotOnline && !pilotPenalty?.crewBlocked && !drillSignal?.neutral && !pilotPractice) && !stewards?.pitPenalty?.crewBlocked &&'],
      ['        if (!eventClosed && !raceView.enabled && !drillField && (!stewards?.hold || officialManualLights) && (raceInWorker || (!aiField?.playerFrozen && !mpFrozen) || gridHeld)) physics.step',
        '        if (!eventClosed && !raceView.enabled && !drillSpectating && (pilotDriving ? pilotMayDrive : (!stewards?.hold || officialManualLights) && (raceInWorker || (!aiField?.playerFrozen && !mpFrozen) || gridHeld))) physics.step'],
      ['        aiField?.update(dtSeconds);', `        if (pilotDriving) drillField?.pitwallPilotClock(!!pilotWarmup, !!drillSignal?.neutral);
        aiField?.update(dtSeconds);`],
      ['        if (drillField && !replaying) {', '        if (drillSpectating && drillField && !replaying) {'],
      ['      carRig.root.visible = !drillField && !raceView.enabled;', '      carRig.root.visible = !drillSpectating && !raceView.enabled;'],
      ['        const drillFocus = drillField?.pitwallFocus();', '        const drillFocus = drillSpectating ? drillField?.pitwallFocus(drill.followDriverId) : null;'],
      ['          const target = drillField.pitwallFocus();', `          const target = drillField.pitwallFocus(drill.followDriverId);
          drill.viewedDriverId = target ? target.pitwallSeat ?? "ai_" + (target.gridSlot + 1) : null;`],
      ['        raceView.enabled ? (samePeers.length ? raceView.camera : "helicopter") : inVr ? "cockpit"',
        '        raceView.enabled ? (samePeers.length ? raceView.camera : "helicopter") : drillSpectating && !inVr && !inMenu && !podium.playing ? drill.camera : inVr ? "cockpit"'],
      ['          : drillField ? (drillSlot === undefined ? null : lane?.boxes[drillSlot])',
        '          : drillSpectating ? (drillSlot === undefined ? null : lane?.boxes[drillSlot])'],
      ['(raceView.showPitBox || (drillFocus && (drillFocus.sim.telemetry.pitLane ||',
        '(raceView.showPitBox || pilotDriving && (t.pitLane || lane?.besideLap(physics.sMeters, 90)) || (drillFocus && (drillFocus.sim.telemetry.pitLane ||'],
      ['(aiField && !drillField || mpRace && multiplayerSync.inPitwallRace)', '(aiField && !drillSpectating || mpRace && multiplayerSync.inPitwallRace)'],
    ]),
    ai: source => edit(source, [
      ['  public pitwallSample() {', `  private pitwallPilotWarm = false;
  public pitwallPilotClock(warmup: boolean, neutral: boolean): void {
    const car = this.cars.find(entry => entry.isPlayer);
    if (!car) return;
    const s = car.sim.sMeters;
    if (warmup) { this.pitwallPilotWarm = true; car.clock.pitwallWarmupPosition(s); }
    else if (this.pitwallPilotWarm) { this.pitwallPilotWarm = false; car.clock.reset(s); }
    if (neutral) car.clock.pitwallNeutral(s);
    if (warmup || neutral) { car.prevS = s; this.syncPeer(car); }
  }
  public pitwallSample() {`],
      ['pitWork: c.pitRun?.phase === "service" && !c.pitRun.pitwallPitPenalty,',
        'pitWork: c.isPlayer ? c.sim.telemetry.pit?.phase === "servicing" : c.pitRun?.phase === "service" && !c.pitRun.pitwallPitPenalty,'],
      ['        hazard: c.sim.telemetry.offTrack || c.control?.mode === "spinning",',
        '        ...this.pitwallMarshalSample(c),'],
      ['  private observeDamage(car: FieldCar): void {\n    if (car.removed || car.pitRun) return;\n    const sim = car.sim;',
        `  private observeDamage(car: FieldCar): void {
    if (car.removed || car.pitRun) return;
    const sim = car.sim;
    // A human entrant has no AI spin state. Observe loss of directional control, never just brake use or low speed.
    const slip = Math.abs(sim.vyMs);
    if (this.pitwallManaged && car.isPlayer && slip >= 4.8 && slip >= Math.abs(sim.vxMs) * .70 &&
        Math.abs(sim.yawRateRadS) >= 1.25) this.pitwallSpinUntil.set(car, performance.now() + 600);`],
      ['    if (wall && wall.atMs !== car.lastWallDamageMs) {\n      car.lastWallDamageMs = wall.atMs;',
        `    if (wall && wall.atMs !== car.lastWallDamageMs) {
      car.lastWallDamageMs = wall.atMs;
      this.pitwallRecordMarshalImpact(car, wall.speedMs);`],
      ['  private afterContact(car: FieldCar, box: RigidBodyCollisionCar, before: AiControlCarState | null, impactMs: number, cx: number, cz: number): void {',
        `  private afterContact(car: FieldCar, box: RigidBodyCollisionCar, before: AiControlCarState | null, impactMs: number, cx: number, cz: number): void {
    this.pitwallRecordMarshalImpact(car, impactMs);`],
      ['  public pitwallFocus() {', `  private readonly pitwallImpact = new WeakMap<FieldCar, { at: number; frame: number; seq: number; speedMs: number }>();
  private readonly pitwallSpinUntil = new WeakMap<FieldCar, number>();

  private pitwallRecordMarshalImpact(car: FieldCar, speedMs: number): void {
    if (!this.pitwallManaged || !Number.isFinite(speedMs) || speedMs < 6 || speedMs > 160 || car.removed) return;
    const previous = this.pitwallImpact.get(car);
    // One physics update can solve several overlapping pairs. Keep the strongest real impact from that update.
    if (previous?.frame === this.raceTimeS) {
      previous.speedMs = Math.max(previous.speedMs, speedMs);
    } else this.pitwallImpact.set(car, { at: performance.now(), frame: this.raceTimeS,
      seq: (previous?.seq ?? 0) + 1, speedMs });
  }

  private pitwallMarshalSample(car: FieldCar) {
    const now = performance.now(), impact = this.pitwallImpact.get(car);
    return { removed: car.removed === true,
      hazard: !car.removed && (car.sim.telemetry.offTrack || car.control?.mode === "spinning" ||
        (this.pitwallSpinUntil.get(car) ?? -Infinity) >= now),
      ...(!car.removed && impact && now - impact.at <= 600 && { impactMs: impact.speedMs, impactSeq: impact.seq }) };
  }

  public pitwallCockpit(driverId: string) {
    const car = this.cars.find(entry => !entry.removed && this.pitwallDriverId(entry) === driverId);
    if (!car) return null;
    const t = car.sim.telemetry;
    return { speedKmh: Math.abs(car.sim.vxMs * 3.6), throttle: t.throttle, brake: t.brake, rpm: t.rpm, gear: t.gear };
  }
  public pitwallFocus(driverId?: string | null) {
    if (driverId) {
      const selected = this.cars.find(car => !car.removed && this.pitwallDriverId(car) === driverId);
      if (selected) return selected;
    }`],
    ]),
  };
}
