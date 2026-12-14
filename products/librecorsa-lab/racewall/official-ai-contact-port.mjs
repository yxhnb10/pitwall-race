import { pitServiceMs } from "./mandatory-pit.mjs";

// The managed local AI runner uses the same native OBB solver in every moving
// session stage. Scripted pit/grid paths stop at occupied space instead of
// overwriting a separation on their next pose update.
export function officialAiContactHooks(once) {
  const edit = (source, pairs) => pairs.reduce((code, [from, to]) => once(code, from, to), source);
  return {
    ai: source => edit(source, [
      [`import { resolveCarToCarObbCollision, type RigidBodyCollisionCar } from '@/lib/sim/track-evolution';`,
        `import { resolveCarToCarObbCollision, type RigidBodyCollisionCar } from '@/lib/sim/track-evolution';
import { createSafetyCarMotion } from '@pitwall/sc-motion';`],
      ["  private pitwallPitM = new Map<string, { m: number; speed: number }>();", `  private pitwallPitM = new Map<string, { m: number; speed: number }>();
  private readonly pitwallScContactMotion = createSafetyCarMotion();
  private pitwallScContactBody: RigidBodyCollisionCar | null = null;
  private pitwallScContactHits = 0;

  private pitwallUpdateScContact(signal: typeof this.pitwallSignal): void {
    const pose = signal?.safetyCar?.pose;
    const now = signal?.hostMs;
    // A stalled independent SC stream is a network loss, not a parked body.
    if (!pose || now == null || (pose.at != null && now - pose.at > 700)) {
      if (this.pitwallScContactBody) this.pitwallScContactMotion.reset();
      this.pitwallScContactBody = null;
      return;
    }
    const v = this.pitwallScContactMotion.update(pose, now), box = remoteContactBox('amg-gt3');
    const fwdX = Math.sin(v.yaw), fwdZ = Math.cos(v.yaw), speed = v.speed / 3.6;
    this.pitwallScContactBody = { ...box, x: v.x, y: v.y, z: v.z, fwdX, fwdZ, vx: fwdX * speed, vz: fwdZ * speed,
      yawRateRadS: 0, massKg: Infinity, yawInertiaKgM2: Infinity };
  }

  private pitwallPathControlled(car: FieldCar): boolean {
    return this.pitwallManaged && (car.pitRun !== null || this.pitwallPitM.has(car.id) || this.pitwallGridM.has(car.id));
  }

  private pitwallAdvanceClear(car: FieldCar, from: number, to: number,
      poseAt: (m: number) => { x: number; z: number; yawRad: number }): number {
    if (!this.pitwallManaged || Math.abs(to - from) < 1e-6) return to;
    const own = { ..._obbA };
    fillObb(car.sim, own);
    const x = own.x, z = own.z, reach = contactBoxOf(car.sim).reachM;
    const nearby: Array<{ other: RigidBodyCollisionCar; limit: number }> = [];
    const add = (other: RigidBodyCollisionCar) => {
      const limit = Math.max(.01, resolveCarToCarObbCollision(own, other).penetrationM);
      nearby.push({ other, limit });
    };
    for (const peer of this.cars) {
      if (peer === car || peer.removed) continue;
      const p = peer.sim.worldPosition;
      if (Math.abs(own.y - p.y) > 1.5 || Math.hypot(p.x - x, p.z - z) >
          reach + contactBoxOf(peer.sim).reachM + Math.abs(to - from) + 1) continue;
      const other = { ..._obbB };
      fillObb(peer.sim, other);
      add(other);
    }
    const sc = this.pitwallScContactBody;
    if (sc && Math.abs(own.y - sc.y) <= 1.5 && Math.hypot(sc.x - x, sc.z - z) <=
        reach + remoteContactBox('amg-gt3').reachM + Math.abs(to - from) + 1) add(sc);
    if (!nearby.length) return to;
    const clear = (m: number) => {
      const p = poseAt(m);
      own.x = p.x;
      own.z = p.z;
      own.fwdX = Math.sin(p.yawRad);
      own.fwdZ = Math.cos(p.yawRad);
      return nearby.every(({ other, limit }) => resolveCarToCarObbCollision(own, other).penetrationM <= limit + 1e-5);
    };
    // Walk the actual curve before refining the first obstruction. A clear
    // end pose alone could place the car beyond something it hit en route.
    const steps = Math.ceil(Math.abs(to - from) / .4);
    let last = from;
    for (let i = 1; i <= steps; i++) {
      const at = from + (to - from) * i / steps;
      if (clear(at)) { last = at; continue; }
      let blocked = at;
      for (let j = 0; j < 7; j++) {
        const half = (last + blocked) * .5;
        if (clear(half)) last = half; else blocked = half;
      }
      return last;
    }
    return to;
  }

  private pitwallNeutralFollowCap(car: FieldCar, cap: number, mergeDistance?: number): number {
    const L = this.track.totalLengthM, own = car.sim, ownBox = contactBoxOf(own);
    // A red-flag return funnels every lane onto one path. Leave an entire car
    // length before committing, including cars already crossing the pit line.
    const merging = mergeDistance !== undefined && mergeDistance >= -20 && mergeDistance <= 210;
    if (merging && this.pitLane) {
      const entryMs = this.pitLane.limitKmh / 3.6;
      cap = Math.min(cap, Math.sqrt(entryMs ** 2 + 12 * Math.max(0, mergeDistance - 8)));
    }
    for (const ahead of this.cars) {
      if (ahead === car || ahead.removed || (!merging && ahead.sim.telemetry.pitLane)) continue;
      const sim = ahead.sim, gap = wrapHalf(sim.sMeters - own.sMeters, L);
      if (mergeDistance !== undefined && gap > 0 && gap < 90 &&
          (merging || sim.vxMs > 2 && !sim.telemetry.offTrack)) {
        const desired = ownBox.halfLengthM + contactBoxOf(sim).halfLengthM + (merging ? 6 : 8);
        cap = Math.min(cap, Math.max(0, sim.vxMs + .7 * (gap - desired)));
      }
      if (gap <= 0 || gap > 175 || Math.abs(sim.worldPosition.y - own.worldPosition.y) > 6) continue;
      const box = contactBoxOf(sim);
      if (Math.abs(sim.lateralOffsetM - own.lateralOffsetM) > box.halfWidthM + ownBox.halfWidthM + .4) continue;
      const distance = Math.max(0, gap - box.halfLengthM - ownBox.halfLengthM - 2);
      cap = Math.min(cap, Math.sqrt(Math.max(0, sim.vxMs) ** 2 + 2 * 4.4 * distance));
    }
    return cap;
  }

  private pitwallResolveScContact(): void {
    const sc = this.pitwallScContactBody;
    if (!this.pitwallManaged || !sc) return;
    const reach = remoteContactBox('amg-gt3').reachM;
    for (const car of this.cars) {
      const sim = car.sim, p = sim.worldPosition;
      if (car.removed || this.pitwallPathControlled(car) || !sim.applyRigidBodyCollision || Math.abs(p.y - sc.y) > 1.4 ||
          Math.hypot(p.x - sc.x, p.z - sc.z) > reach + contactBoxOf(sim).reachM) continue;
      fillObb(sim, _obbA);
      const hit = resolveCarToCarObbCollision(_obbA, sc, .08);
      if (!hit.collided || hit.penetrationM <= .02) continue;
      car.contact = true;
      if (hit.impactSpeedMs > .5) this.pitwallScContactHits++;
      const state = car.control ? this.controlState(car) : null;
      applyObbDeltas(sim, hit.posDeltaA, hit.velDeltaA, hit.yawDeltaA, fieldContactDvCap(hit.impactSpeedMs),
        fieldContactYawCap(hit.impactSpeedMs));
      this.afterContact(car, _obbA, state, hit.impactSpeedMs, hit.contactX, hit.contactZ);
    }
  }

  private pitwallGridPose(run: PitwallGridRun, distance: number) {
    const { points, target } = run;
    if (points[points.length - 1].at - distance <= .003) return { x: target.x, z: target.z, yawRad: target.yawRad };
    let i = run.segment;
    while (i + 1 < points.length - 1 && points[i + 1].at <= distance) i++;
    const a = points[i], b = points[i + 1], f = (distance - a.at) / Math.max(1e-6, b.at - a.at);
    return { x: a.x + (b.x - a.x) * f, z: a.z + (b.z - a.z) * f,
      yawRad: a.yaw + wrapHalf(b.yaw - a.yaw, Math.PI * 2) * f };
  }`],
      ["    this.pitwallSignal = s;", "    this.pitwallSignal = s;\n    this.pitwallUpdateScContact(s);"],
      ["  private pitwallGridStep(sim: PitwallGridCar, run: PitwallGridRun, dt: number, leaderCap: number): void {",
       "  private pitwallGridStep(car: FieldCar, sim: PitwallGridCar, run: PitwallGridRun, dt: number, leaderCap: number): void {"],
      ["      run.distance += Math.min(distanceToGo, (run.pace + speed) * .5 * dt);\n      run.pace = speed;", `      const from = run.distance, desired = from + Math.min(distanceToGo, (run.pace + speed) * .5 * dt);
      run.distance = this.pitwallAdvanceClear(car, from, desired, m => this.pitwallGridPose(run, m));
      run.pace = run.distance < desired - 1e-5 ? Math.min(speed, (run.distance - from) / dt) : speed;`],
      ["          this.pitwallGridStep(sim, grid, dt, leaderCap);", "          if (!lights) this.pitwallGridStep(c, sim, grid, dt, leaderCap);"],
      ["        pit.m += Math.min(Math.max(0, pit.speed * dt), toStop);", `        const from = pit.m, desiredM = from + Math.min(Math.max(0, pit.speed * dt), toStop);
        pit.m = lights ? from : this.pitwallAdvanceClear(c, from, desiredM, m => {
          const p = lane.pointAt(m);
          return { x: p.x, z: p.z, yawRad: Math.atan2(p.tx, p.tz) };
        });
        if (lights) pit.speed = 0;
        else if (pit.m < desiredM - 1e-5) pit.speed = Math.min(pit.speed, (pit.m - from) / dt);`],
      ["          sim.aiSpeedCapMs = lights ? 0 : approachCap;", "          sim.aiSpeedCapMs = lights ? 0 : this.pitwallNeutralFollowCap(c, approachCap, form ? undefined : -toEntry);"],
      [`      c.clock.pitwallNeutral(sim.sMeters);
      this.syncPeer(c);
    }
  }
  public pitwallSample() {`, `      c.clock.pitwallNeutral(sim.sMeters);
    }
    if (!lights) {
      this.incidents.length = 0;
      for (const car of this.cars) car.contact = false;
      this.resolveContacts();
      for (const car of this.cars) if (car.contact && !car.removed) this.applyDamage(car);
    }
    for (const car of this.cars) this.syncPeer(car);
  }
  public pitwallSample() {`],
      ["    this.resolveContacts();\n    if (!this.pitwallManaged) this.recoverStuckCars(dt);",
       "    this.resolveContacts();\n    this.pitwallResolveScContact();\n    if (!this.pitwallManaged) this.recoverStuckCars(dt);"],
      ["    const r = run.step(dt, this.pitExitClear(car));", `    const r = run.step(dt, this.pitExitClear(car), this.pitwallManaged
      ? (from, to) => this.pitwallAdvanceClear(car, from, to, m => run.poseAt(m)) : undefined);`],
      ["      if (this.offRoad(this.cars[a])) continue;\n      for (let b = a + 1; b < this.cars.length; b++) {\n        if (this.offRoad(this.cars[b])) continue;", `      if (this.pitwallManaged ? this.cars[a].removed : this.offRoad(this.cars[a])) continue;
      for (let b = a + 1; b < this.cars.length; b++) {
        if (this.pitwallManaged ? this.cars[b].removed : this.offRoad(this.cars[b])) continue;
        const anchorA = this.pitwallPathControlled(this.cars[a]), anchorB = this.pitwallPathControlled(this.cars[b]);
        // Two scripted trajectories are already kept apart by a swept OBB.
        if (anchorA && anchorB) continue;`],
      ["          fillObb(A, _obbA);\n          fillObb(B, _obbB);\n          const hit = resolveCarToCarObbCollision(_obbA, _obbB);", `          fillObb(A, _obbA);
          fillObb(B, _obbB);
          if (anchorA) _obbA.massKg = _obbA.yawInertiaKgM2 = Infinity;
          if (anchorB) _obbB.massKg = _obbB.yawInertiaKgM2 = Infinity;
          const hit = resolveCarToCarObbCollision(_obbA, _obbB);`],
      ["          applyObbDeltas(A, hit.posDeltaA, hit.velDeltaA, hit.yawDeltaA, dvCap, yawCap);\n          this.afterContact(this.cars[a], _obbA, stateA, hit.impactSpeedMs, hit.contactX, hit.contactZ);\n          applyObbDeltas(B, hit.posDeltaB, hit.velDeltaB, hit.yawDeltaB, dvCap, yawCap);\n          this.afterContact(this.cars[b], _obbB, stateB, hit.impactSpeedMs, hit.contactX, hit.contactZ);", `          if (anchorA) _applied.dvx = _applied.dvz = _applied.dyaw = 0;
          else applyObbDeltas(A, hit.posDeltaA, hit.velDeltaA, hit.yawDeltaA, dvCap, yawCap);
          this.afterContact(this.cars[a], _obbA, anchorA ? null : stateA, hit.impactSpeedMs, hit.contactX, hit.contactZ);
          if (anchorB) _applied.dvx = _applied.dvz = _applied.dyaw = 0;
          else applyObbDeltas(B, hit.posDeltaB, hit.velDeltaB, hit.yawDeltaB, dvCap, yawCap);
          this.afterContact(this.cars[b], _obbB, anchorB ? null : stateB, hit.impactSpeedMs, hit.contactX, hit.contactZ);`],
      ["    return { phase: this.phase, lights: this.lightsOn, elapsed: this.raceTimeS,\n      cars: this.cars.map(c => ({", `    return { phase: this.phase, lights: this.lightsOn, elapsed: this.raceTimeS, safetyCarContactHits: this.pitwallScContactHits,
      cars: this.cars.map(c => ({`],
    ]),
    pit: source => edit(source, [
      ['    private readonly rng: () => number\n  ) {', '    private readonly rng: () => number,\n    private readonly scoredStop = false\n  ) {'],
      ['this.serviceTotalS = this.serviceLeftS = Math.max(tyreChangeS(this.rng), this.order.repairS);',
       `// Allow an authoritative 2.2-second observation even between 100 ms samples.
        this.serviceTotalS = this.serviceLeftS = Math.max(tyreChangeS(this.rng), this.order.repairS, this.scoredStop ? ${pitServiceMs / 1000 + .2} : 0);`],
      ["  step(dt: number, exitClear: boolean): { pose: AiPitPose; serviced: boolean; release: boolean } {", `  step(dt: number, exitClear: boolean, advanceClear?: (from: number, to: number) => number):
      { pose: AiPitPose; serviced: boolean; release: boolean } {`],
      ["      if (toStop <= 0.3 && v < 0.6) {", "      if (toStop <= 0.3 && v < 0.6 && (!advanceClear || Math.abs(advanceClear(m, stopAt) - stopAt) <= .005)) {"],
      ["    this.speedMs = v;\n    this.laneM = Math.min(lane.lengthM, m + v * dt);", `    const desired = Math.min(lane.lengthM, m + v * dt);
    this.laneM = advanceClear ? advanceClear(m, desired) : desired;
    this.speedMs = advanceClear && this.laneM < desired - 1e-5 && dt > 0 ? Math.min(v, (this.laneM - m) / dt) : v;`],
    ]),
  };
}
