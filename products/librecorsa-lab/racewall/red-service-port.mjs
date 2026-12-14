export function redServiceHooks(once) {
  const edit = (code, changes) => changes.reduce((text, [a, b]) => once(text, a, b), code);
  return {
    hud: code => edit(code, [
      ['import { drill } from "@pitwall/drill";', 'import { drill, managedPilotRedQueue } from "@pitwall/drill";'],
      ['        {!lightsPhase && telemetry.pit ? <PitStopOverlay', '        {!lightsPhase && !managedPilotRedQueue(drill.room) && telemetry.pit ? <PitStopOverlay'],
    ]),
    manager: code => once(code, "  public raceRoomInstruction(raceId: string, hostMs: number) {", `  public reportPitwallRedService(report: import("@pitwall/race-room").RedPitServiceReport): void {
    const room = this.pitwallRoom;
    if (!this.pitwallOnline || this.raceWs?.readyState !== WebSocket.OPEN || !room ||
        report.raceId !== room.raceId || report.redAt !== (room.restart?.serviceAt ?? room.redAt)) return;
    try {
      this.raceWs.send(JSON.stringify({ from: this.localPeerId, ctl: { type: "red-service", ...report } }));
    } catch { /* Gameplay service still proceeds. The steward marks a stale connection separately. */ }
  }
  public raceRoomInstruction(raceId: string, hostMs: number) {`),
    ai: code => edit(code, [
      ["import { repairS } from '@/lib/sim/pit/pit-stop';", `import { repairS, tyreChangeS } from '@/lib/sim/pit/pit-stop';
import { carTyreCompounds } from '@/lib/cars/vehicle-models';
import { RedQueueService } from '@pitwall/red-service';`],
      ['      c.clock.pitwallNeutral(sim.sMeters);', `      c.clock.pitwallNeutral(sim.sMeters);
      this.pitwallStepRedService(c, s, status, dt);`],
      ['  public pitwallSample() {', `  private pitwallRedJobs = new Map<string, {
    id: string; service: RedQueueService; report: [string, "active" | "done" | "cancelled"];
  }>();
  private pitwallStepRedService(car: FieldCar, signal: NonNullable<typeof this.pitwallSignal>,
      row: NonNullable<typeof signal.restart>["drivers"][number] | undefined, dt: number) {
    const request = signal.redServiceJobs?.find(job => job.driver === row?.id && job.redAt === signal.restart?.serviceAt);
    if (!request || !signal.red || signal.restart?.stage !== "return") {
      this.pitwallRedJobs.delete(car.id);
      return;
    }
    const sim = car.sim, lane = sim.telemetry.pitLane;
    const parked = row?.parked === true && typeof row.target === "number" && !!lane &&
      Math.abs(lane.offsetM) <= 3.5 && Math.abs(lane.laneM - row.target) <= 4.5 && Math.abs(sim.vxMs) * 3.6 < 3.5;
    const episode = signal.redServiceRaceId + ":" + request.redAt;
    let job = this.pitwallRedJobs.get(car.id);
    if (job?.id !== request.job) {
      const service = new RedQueueService();
      service.sync(episode, parked);
      const repairSeconds = request.repair ? repairS(car.damage.overall, car.damage.punctured.filter(Boolean).length) : 0;
      const allowed = parked && (!request.compound || carTyreCompounds(sim.vehicleId ?? "lc26").includes(request.compound)) &&
        (!request.repair || repairSeconds > 0);
      const active = allowed && service.start({ compound: request.compound, repair: request.repair },
        Math.max(request.compound ? tyreChangeS(car.rng) : 0, repairSeconds));
      job = { id: request.job, service, report: [request.job, active ? "active" : "cancelled"] };
      this.pitwallRedJobs.set(car.id, job);
      return;
    }
    if (job.report[1] !== "active") return;
    if (job.service.sync(episode, parked)) {
      job.report = [job.id, "cancelled"];
      return;
    }
    if (!parked) return;
    const done = job.service.step(dt);
    if (!done) return;
    if (done.compound) sim.tireCompound = done.compound;
    if (done.repair) car.damage.reset();
    else if (done.compound) car.damage.fitNewTyres();
    sim.setDamageEffects?.(car.damage.pristine ? null : car.damage.effects());
    job.report = [job.id, "done"];
  }
  public pitwallSample() {`],
      ['        aiSkill: c.pitwallSkill, cmp: c.sim.tireCompound, pitWork: c.pitRun?.phase === "service",',
       `        aiSkill: c.pitwallSkill, cmp: c.sim.tireCompound, pitWork: c.pitRun?.phase === "service",
        ...(this.pitwallSignal?.red && this.pitwallSignal.restart?.stage === "return" && {
          redRepairS: repairS(c.damage.overall, c.damage.punctured.filter(Boolean).length),
          redJob: this.pitwallRedJobs.get(c.id)?.report,
        }),`],
    ]),
    driver: code => edit(code, [
      ['import { PitStopManager } from "@/lib/sim/pit/pit-stop";', `import { PitStopManager, repairS, tyreChangeS } from "@/lib/sim/pit/pit-stop";
import { RedQueueService } from "@pitwall/red-service";
import type { RedPitServiceReport, RedPitServiceRequest, RedPitServiceState } from "@pitwall/race-room";`],
      ['  readonly setPitStrategy: (patch: Partial<PitStrategyState>) => void;', `  readonly setPitStrategy: (patch: Partial<PitStrategyState>) => void;
  readonly redPitServiceState: () => RedPitServiceState | null;
  readonly requestRedPitService: (request: RedPitServiceRequest) => boolean;`],
      ['    this.setTyreSetup = (setup) => {', `    const redService = new RedQueueService();
    const redServiceContext = () => {
      const room = multiplayerSync.inPitwallRace && multiplayerSync.pitwallOnline && multiplayerSync.clockSynced
        ? multiplayerSync.pitwallRoom : null;
      const race = mpRaceOf(raceNow());
      const self = room?.drivers.find(d => d.id === room.self);
      const inRedQueue = !disposed && appPhaseNow === "driving" && room?.phase === "racing" &&
        room.flag === "red" && room.restart && room.redAt !== null &&
        (room.restart.stage === "return" || room.restart.stage === "countdown") &&
        room.raceId != null && race?.start.id === room.raceId &&
        self?.connected === true && !self.dq && !self.retired;
      const pilotRoom = drill.room;
      const candidateField = aiFieldOf(raceNow());
      const field = candidateField instanceof AiOpponentField && candidateField.pitwallManaged ? candidateField : null;
      const pilot = pilotRoom?.managedSolo && pilotRoom.pilotId && pilotRoom.drivers.find(d => d.id === pilotRoom.pilotId);
      const pilotScope = !disposed && appPhaseNow === "driving" && drill.connected && drill.reportRedService &&
        pilot && !pilot.dq && !pilot.retired && pilotRoom && pilotRoom.phase === "racing" &&
        pilotRoom.sessionType !== "practice" && pilotRoom.sessionType !== "qualifying" &&
        pilotRoom.flag === "red" && pilotRoom.raceId && pilotRoom.redAt !== null && pilotRoom.restart &&
        (pilotRoom.restart.stage === "return" || pilotRoom.restart.stage === "countdown") &&
        field?.sims().includes(physics) &&
        !pilotRoom.pitPenalties?.some(p => p.driver === pilot.id && p.crewBlocked)
        ? { raceId: pilotRoom.raceId, redAt: pilotRoom.restart.serviceAt ?? pilotRoom.redAt } : null;
      const scope = inRedQueue ? { raceId: room.raceId, redAt: room.restart.serviceAt ?? room.redAt } : pilotScope;
      const row = inRedQueue && room.restart.stage === "return" ? room.restart.drivers.find(d => d.id === room.self)
        : pilotScope && pilotRoom?.restart?.stage === "return" ? pilotRoom.restart.drivers.find(d => d.id === pilotRoom.pilotId) : null;
      const report = (notice: RedPitServiceReport) => {
        if (pilotScope) drill.reportRedService?.(notice);
        else multiplayerSync.reportPitwallRedService(notice);
      };
      const lane = physics.telemetry.pitLane;
      const parked = row?.parked === true && typeof row.target === "number" && !!lane &&
        Math.abs(lane.offsetM) <= 3.5 && Math.abs(lane.laneM - row.target) <= 4.5 &&
        Math.abs(physics.vxMs) * 3.6 < 3.5;
      const interrupted = redService.sync(scope ? scope.raceId + ":" + scope.redAt : null, parked);
      if (scope && interrupted) report({ ...scope, ...interrupted, state: "cancelled" });
      return { parked, scope, report, damage: pilotScope ? field?.playerDamage() ?? null : race?.damage ?? null };
    };
    this.redPitServiceState = () => {
      const { parked, damage } = redServiceContext();
      if (!parked) return null;
      return { available: !this.snapshot.paused && !redService.busy && !redService.done,
        compounds: carTyreCompounds(vehicleNow), currentCompound: physics.tireCompound,
        repairAvailable: Boolean(damage && !damage.pristine),
        busy: redService.busy, remainingS: redService.remainingS, done: redService.done };
    };
    this.requestRedPitService = ({ compound, repair }) => {
      const { parked, scope, damage, report } = redServiceContext();
      if (!parked || !scope || this.snapshot.paused || (!compound && !repair) ||
          (compound && !carTyreCompounds(vehicleNow).includes(compound)) ||
          (repair && (!damage || damage.pristine))) return false;
      const started = redService.start({ compound, repair },
        Math.max(compound ? tyreChangeS() : 0, repair && damage
          ? repairS(damage.overall, damage.punctured.filter(Boolean).length) : 0));
      if (started) report({ ...scope, compound, repair, state: "active" });
      return started;
    };
    const stepRedService = (dtSeconds: number, inputs: ControlInputs) => {
      const { parked, scope, damage, report } = redServiceContext();
      if (!parked || !scope || !redService.busy) return;
      inputs.throttle = 0;
      inputs.brake = 1;
      const job = redService.step(dtSeconds);
      if (!job) return;
      if (job.compound) {
        servicePitStop(job.compound, false);
        pitStop.setStrategy({ nextCompound: job.compound });
      }
      if (job.repair && damage) damage.reset();
      else if (job.compound && damage?.punctured.some(Boolean)) damage.fitNewTyres();
      if (damage) damageFeed.apply(damage, physics);
      report({ ...scope, ...job, state: "done" });
    };
    const pilotRedService = { read: this.redPitServiceState, apply: this.requestRedPitService };
    drill.redService = pilotRedService;
    this.setTyreSetup = (setup) => {`],
      ['    this.teardown = () => {', `    this.teardown = () => {
      if (drill.redService === pilotRedService) drill.redService = null;`],
      ['        if (!coolDown.active) pitStop.filterInputs(inputs, Math.abs(physics.vxMs), effectiveLimiterMs);', `        if (!coolDown.active) pitStop.filterInputs(inputs, Math.abs(physics.vxMs), effectiveLimiterMs);
        stepRedService(dtSeconds, inputs);`],
    ]),
    damage: code => once(code, '  public reset(): void {', `  public fitNewTyres(): void {
    if (!this.punctured.some(Boolean)) return;
    this.punctured.fill(false);
    this.dirty = true;
    this.version++;
  }

  public reset(): void {`),
    simulator: code => once(code,
      '{ settings, slot: pitwallLobbySlot, openSettings: target => {',
      `{ settings, slot: pitwallLobbySlot,
        redService: session ? { read: session.redPitServiceState, apply: session.requestRedPitService } : undefined,
        openSettings: target => {`),
  };
}
