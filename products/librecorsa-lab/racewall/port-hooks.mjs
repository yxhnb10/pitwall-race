// Small, pinned changes to the upstream browser game. Its simulation, packet interpolation, and race HUD stay intact.
import { readFileSync } from "node:fs";
import { pitwallVscPaceCap } from "./vsc-pace-guard.mjs";
import { placeRecoveredCar } from "./recovery.mjs";

import { aiWarmupMethods } from "./ai-warmup-port.mjs";
import { ai60PaceMs, managedNeutralPaceMs } from "./race-safety.mjs";

export function aiDeltaPaceMs(reference, deltaS) {
  const target = .35;
  // Damp short telemetry variations, and never let the recovery margin push a car past the
  // same-car AI60 pace at that point: the VSC cap is bounded by the shared reference.
  const correction = Math.min(0, Math.max(-.38, ((deltaS ?? target) - target) * .065));
  return reference * (1 + correction);
}

export function raceHooks(once) {
  const edit = (source, replacements) => replacements.reduce((code, [from, to]) => once(code, from, to), source);
  const referenceData = JSON.parse(readFileSync(new URL("./delta-ai60-reference.json", import.meta.url), "utf8"));
  const referenceForClient = Object.fromEntries(Object.entries(referenceData.tracks).map(([trackId, track]) => [trackId,
    Object.fromEntries(Object.entries(track.cars).filter(([, car]) => car.evidence === "native-trace").map(([carId, car]) => [carId,
      { lengthM: track.lengthM, samples: track.samples, kmh: car.kmh }]))]));
  return {
    manager: source => edit(source, [
      ["    return this.inScheduledRace ? Math.min(this.stateSendHz, this.raceServerStateSendHz) : this.stateSendHz;",
       "    return this.inScheduledRace ? Math.min(this.stateSendHz, this.inPitwallRace ? Math.max(this.raceServerStateSendHz, 28) : this.raceServerStateSendHz) : this.stateSendHz;"],
      ["const RACE_RECONNECT_MS = [500, 1500, 3000, 5000];", "const RACE_RECONNECT_MS = [500, 1500, 3000, 5000];\nconst PITWALL_SEAT_RECONNECT_MS = [500, 1500, 3000, 5000, ...Array<number>(15).fill(5000)];"],
      ["  public readonly localPeerId: string;", '  private readonly normalPeerId: string;\n  private qualifyingSeat: QualifyingSeat | null = null;\n  public get localPeerId(): string { return this.qualifyingSeat?.peerId ?? this.normalPeerId; }'],
      ["    this.localPeerId = ", "    this.normalPeerId = "],
      ["import * as THREE from 'three';", `import * as THREE from 'three';
import { activeMarshalZones, MarshalPanelInbox, RaceContactInbox, fastPaceRoom, forceCloseCode, hasMarshalPanelPhase, managedContactVersion, readMarshalPanelFeed, readSafetyCarPoseFrame, readWeekendWatch, roomState, raceRoomInstruction,
  type RaceRoomState, type QualifyingSeat, type PitwallSafetyCarPoseFrame, type SafetyCarState, type WeekendWatch } from '@pitwall/race-room';
import { raceView, SpectatorPlayout } from '@pitwall/broadcast';`],
      ["  private initTransports(): void {", "  private readonly spectatorPlayout = new WeakMap<PeerSnapshotBuffer, SpectatorPlayout>();\n  private initTransports(): void {\n    if (raceView.enabled) return;"],
      ["  private raceWs: WebSocket | null = null;", `  private raceWs: WebSocket | null = null;
  private pitwallCode: string | null = null;
  private pitwallName = "";
  public pitwallRoom: RaceRoomState | null = null;
  private readonly pitwallMarshal = new MarshalPanelInbox();
  public pitwallMarshalFeed(trackId: string, nowMs = performance.now()) {
    const r = this.pitwallRoom;
    return this.pitwallOnline && r && hasMarshalPanelPhase(r.phase, r.flag, r.warmup?.stage) && r.raceId
      ? this.pitwallMarshal.current(trackId, nowMs, r.raceId) : null;
  }
  private pitwallFastPaceAt = -Infinity;
  public pitwallError = "";
  public pitwallNext: { code: string; stage: string } | null = null;
  public pitwallSpectate: WeekendWatch | null = null;
  public pitwallReturnedDriverName: string | null = null;
  public pitwallManualGear: number | null = null;
  public pitwallClosed = false;
  public pitwallOwnS = 0;
  public pitwallOwnX = 0;
  public pitwallOwnZ = 0;
  public pitwallOwnInPit = false;
  public pitwallStranded = false;
  private readonly pitwallContacts = new RaceContactInbox();
  private pitwallScFrame: PitwallSafetyCarPoseFrame | null = null;
  public solidSafetyCar(sc: SafetyCarState | null): SafetyCarState | null {
    const r = this.pitwallRoom, frame = this.pitwallScFrame;
    if (!sc || !r || !frame || r.raceId !== frame.raceId || r.safetyCarEpoch !== frame.epoch ||
        r.flag === 'red' || !this.pitwallOnline) return null;
    return { ...sc, pose: frame.pose };
  }
  public pitwallLastContact: { id: string; peerId: string; closingMs: number; dvx: number; dvz: number } | null = null;
  public pitwallAppliedContacts = 0;
  public get pitwallServerContact(): boolean { return this.inPitwallRace && this.pitwallRoom?.contactMode === 'server-v1'; }
  public takePitwallContacts(hostNow: number, active: boolean) {
    return this.pitwallContacts.take(this.pitwallRoom?.raceId ?? null, hostNow, active && this.pitwallOnline && this.pitwallServerContact);
  }
  public get inPitwallRace(): boolean { return this.pitwallCode !== null && this.inScheduledRace; }
  public get pitwallOnline(): boolean { return this.inPitwallRace && this.raceWs?.readyState === WebSocket.OPEN; }
  public raceRoomInstruction(raceId: string, hostMs: number) {
    return this.pitwallCode === null ? null : raceRoomInstruction(this.pitwallRoom, raceId, hostMs, this.pitwallOnline);
  }
  public joinPitwallRace(code: string, name: string, seat: QualifyingSeat | null = null): void {
    if (!/^[\\w-]{16}$/.test(code) || !name.trim()) return;
    this.pitwallName = name.trim().slice(0, 16);
    this.joinScheduledRace(code, seat);
  }`],
      ["return { type: 'hello', ...this.identity, vehicle: this.localVehicle, trackId: this.localTrackId, proto: PROTOCOL_VERSION, sim: this.simVersion() };",
       "return { type: 'hello', ...this.identity, ...(this.inPitwallRace && { name: this.pitwallName }), vehicle: this.localVehicle, trackId: this.localTrackId, proto: PROTOCOL_VERSION, sim: this.simVersion() };"],
      ["  public joinScheduledRace(): void {", "  public joinScheduledRace(pitwallCode: string | null = null, seat: QualifyingSeat | null = null): void {"],
      ["    const bytes = new Uint8Array(18);\n    crypto.getRandomValues(bytes);\n    this.raceToken", `    this.pitwallCode = pitwallCode;
    this.qualifyingSeat = seat;
    this.pitwallNext = null;
    this.pitwallSpectate = null;
    this.pitwallReturnedDriverName = null;
    this.pitwallManualGear = null;
    this.pitwallContacts.clear();
    this.pitwallLastContact = null;
    this.pitwallAppliedContacts = 0;
    this.pitwallRoom = null;
    this.pitwallMarshal.clear();
    this.pitwallFastPaceAt = -Infinity;
    this.pitwallError = "";
    this.pitwallClosed = false;
    const bytes = new Uint8Array(18);
    crypto.getRandomValues(bytes);
    this.raceToken`],
      ["    this.raceToken = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');",
       "    this.raceToken = seat?.token ?? Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');"],
      ["    if (!this.raceWs && this.raceStatus.state === 'idle') return;", `    this.pitwallCode = null;
    this.qualifyingSeat = null;
    this.pitwallRoom = null;
    this.pitwallMarshal.clear();
    this.pitwallFastPaceAt = -Infinity;
    this.pitwallError = "";
    this.pitwallClosed = false;
    if (!this.raceWs && this.raceStatus.state === 'idle') return;`],
      ["    void readOnlineConfig({ fresh: true }).then(({ config, reach }) => {", `    const pitwall = this.pitwallCode;
    void (pitwall ? Promise.resolve(null) : readOnlineConfig({ fresh: true })).then((online) => {
      const { config, reach } = online ?? { config: { races: false }, reach: 'none' };`],
      ["      const url = config.races\n        ? onlineSocketUrl", `      const direct = pitwall
        ? new URL('/api/race-session?' + new URLSearchParams({ event: pitwall, peer: this.localPeerId, token, v: String(PROTOCOL_VERSION), pv: managedContactVersion }), location.origin)
        : null;
      if (direct) direct.protocol = direct.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = direct ? direct.href : config.races
        ? onlineSocketUrl`],
      ["      this.raceWs = ws;\n      ws.binaryType = 'arraybuffer';\n      let welcomed = false;", `      this.raceWs = ws;
      ws.binaryType = 'arraybuffer';
      let welcomed = false;
      const resumeAssignedSeat = () => {
        if (!pitwall || !this.pitwallRoom || this.raceIndex === null) return false;
        const nextDelay = PITWALL_SEAT_RECONNECT_MS[attempt];
        if (nextDelay === undefined) return false;
        const index = this.raceIndex;
        this.raceRetry = setTimeout(() => {
          this.raceRetry = null;
          if (this.raceToken === token && this.inPitwallRace && !this.raceWs) this.openRaceServer(index, attempt + 1);
        }, nextDelay);
        return true;
      };`],
      ...(!source.includes("welcomeRetries < RACE_WELCOME_RETRIES") ? [] : [[
        "        if (welcomeRetries < RACE_WELCOME_RETRIES) this.openRaceServer(which, attempt, welcomeRetries + 1);",
        "        if (resumeAssignedSeat()) return;\n        if (welcomeRetries < RACE_WELCOME_RETRIES) this.openRaceServer(which, attempt, welcomeRetries + 1);",
      ]]),
      ["        if (typeof data.t === 'string') {\n          if (data.t === 'welcome' && typeof data.startsMs", `        if (pitwall && data.t === 'pitwall') {
          const state = roomState(data.room);
          if (state?.self === this.localPeerId) {
            if (state.raceId !== this.pitwallRoom?.raceId) {
              this.pitwallContacts.clear();
              this.pitwallScFrame = null;
            }
            if (state.raceId !== this.pitwallRoom?.raceId || state.trackId !== this.pitwallRoom?.trackId || !hasMarshalPanelPhase(state.phase, state.flag, state.warmup?.stage))
              this.pitwallMarshal.clear();
            this.pitwallRoom = state;
            const localTrack = this.localTrackId ?? state.trackId;
            if (hasMarshalPanelPhase(state.phase, state.flag, state.warmup?.stage) && state.raceId && localTrack) {
              this.pitwallMarshal.accept(state.panelFeed ?? null, localTrack, state.raceId,
                this.clockSynced ? this.hostNowMs() : undefined);
            }
            if (state.drivers.some(p => p.id === state.self && p.returnedToPit === true)) this.pitwallReturnedDriverName = this.pitwallName;
            // Once a server acknowledges readiness, keep the room's choice across reconnects.
            if (state.phase === 'lobby') this.localReady = state.drivers.some(p => p.id === state.self && p.ready);
          }
          return;
        }
        if (pitwall && data.t === 'pitwall-marshal') {
          const room = this.pitwallRoom;
          const localTrack = this.localTrackId ?? room?.trackId;
          if (room && hasMarshalPanelPhase(room.phase, room.flag, room.warmup?.stage) && room.raceId && localTrack) {
            const host = this.clockSynced ? this.hostNowMs() : undefined;
            if (this.pitwallMarshal.accept(readMarshalPanelFeed(data), localTrack, room.raceId, host) &&
                Array.isArray(data.zones) && data.zones.length <= 60) {
              const zones = activeMarshalZones(data.zones, host).filter(z => (z.flag === 'yellow' || z.flag === 'double') &&
                (z.cause === 'incident' || z.cause === 'slow') && Number.isFinite(z.until));
              this.pitwallRoom = { ...room, zones };
            }
          }
          return;
        }
        if (pitwall && data.t === 'pitwall-pace') {
          const next = this.clockSynced ? fastPaceRoom(this.pitwallRoom, data, this.hostNowMs(), this.pitwallFastPaceAt) : null;
          if (next) { this.pitwallRoom = next.room; this.pitwallFastPaceAt = next.at; }
          return;
        }
        if (pitwall && data.t === 'pitwall-contact') {
          const room = this.pitwallRoom;
          if (room?.contactMode === 'server-v1' && room.raceId && this.clockSynced) {
            this.pitwallContacts.receive(data, room.raceId, this.localPeerId, this.hostNowMs());
          }
          return;
        }
        if (pitwall && data.t === 'pitwall-sc-pose') {
          const frame = readSafetyCarPoseFrame(data), room = this.pitwallRoom, prev = this.pitwallScFrame;
          if (!frame || !this.clockSynced || !room?.safetyCar || room.flag === 'red' ||
              room.raceId !== frame.raceId || room.safetyCarEpoch !== frame.epoch ||
              (prev && prev.raceId === frame.raceId && prev.epoch === frame.epoch && frame.at <= prev.at)) return;
          const hostMs = this.hostNowMs();
          if (frame.at > hostMs + 125 || hostMs - frame.at > 400) return;
          if (!frame.pose) { this.pitwallScFrame = frame; return; }
          if (frame.pose.at == null || frame.pose.at > hostMs + 125 || hostMs - frame.pose.at > 350) return;
          if (prev?.pose && prev.raceId === frame.raceId && prev.epoch === frame.epoch && frame.at - prev.at < 105) return;
          try {
            if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 32000) return;
            ws.send(JSON.stringify({ from: this.localPeerId, ctl: { type: "sc-pose-ack", raceId: frame.raceId, at: frame.at } }));
            this.pitwallScFrame = frame;
          } catch { /* A paused network cannot confirm the pose to the contact solver. */ }
          return;
        }
        if (pitwall && data.t === 'pitwall-error') {
          this.pitwallError = typeof data.text === 'string' ? data.text.slice(0, 160) : '';
          this.pitwallClosed = data.reason === 'force-close';
          const next = data.next;
          this.pitwallNext = next && typeof next.code === "string" && next.code.length === 16 &&
            /^[A-Za-z0-9_-]+$/.test(next.code) && ["FP1", "FP2", "FP3", "Q1", "Q2", "Q3", "race"].includes(next.stage)
            ? { code: next.code, stage: next.stage } : null;
          const spectate = this.pitwallClosed || this.pitwallNext ? null : readWeekendWatch(data.spectate);
          this.pitwallSpectate = spectate && ["Q2", "Q3", "race"].includes(spectate.stage) ? spectate : null;
          this.pitwallRoom = null;
          this.pitwallMarshal.clear();
          this.failRace(this.pitwallError);
          return;
        }
        if (typeof data.t === 'string') {
          if (data.t === 'welcome' && typeof data.startsMs`],
      ["      ws.onclose = () => {\n        if (this.raceWs !== ws) return; // Closed on purpose", `      ws.onclose = (event) => {
        if (this.raceWs !== ws) return; // Closed on purpose
        this.pitwallContacts.discard();
        this.pitwallMarshal.clear();
        if (pitwall && event.code === forceCloseCode) {
          this.pitwallClosed = true;
          this.pitwallRoom = null;
          this.pitwallError = "赛事已由裁判强制关闭。";
          this.failRace(this.pitwallError);
          return;
        }`],
      ["        if (welcomed && index !== null && attempt < RACE_RECONNECT_MS.length) {", "        if (resumeAssignedSeat()) return;\n        if (welcomed && index !== null && attempt < RACE_RECONNECT_MS.length) {"],
      ["        timestampMs: nowMs,\n        sendDelayMs: lateMs", "        timestampMs: this.inPitwallRace && this.clockSynced ? this.hostNowMs(nowMs) : nowMs,\n        sendDelayMs: lateMs"],
      ['  contactReady?: boolean;', '  contactReady?: boolean;\n  pitwallPaintKey?: string;'],
      ['      if (this.predictRemotePlayers && !buf.isAiPeer) {', `      if (raceView.enabled) {
        const oldest = buf.snapshots[0], latest = buf.snapshots.at(-1);
        if (!oldest || !latest || nowMs - buf.lastReceivedMs > 1200) continue;
        let playout = this.spectatorPlayout.get(buf);
        if (!playout) this.spectatorPlayout.set(buf, playout = new SpectatorPlayout());
        this.interpolatePeer(buf, playout.read(nowMs, oldest.timestampMs, latest.timestampMs, buf.adaptiveDelayMs));
        buf.renderedState.stale = nowMs - buf.lastReceivedMs > 550;
      } else if (this.predictRemotePlayers && !buf.isAiPeer) {`],
    ]),
    session: source => edit(source, [
      ['import { JumpStartWatch, ReactionWatch, RollingStartSpeedWatch }', 'import { applySpeedLimiter, JumpStartWatch, ReactionWatch, RollingStartSpeedWatch }'],
      ['import { rulesForSetup, startAiRace, type RaceSetup } from "@/lib/sim/race-setup";', `import { rulesForSetup, startAiRace, type RaceSetup } from "@/lib/sim/race-setup";
import { drill } from "@pitwall/drill";
import { raceView, spectatorRoadContact } from "@pitwall/broadcast";
import { createSafetyCarView } from "@pitwall/sc-view";
import { managedDamageRisk, manualLaunchTouch, sectorYellow, timedSession, vscTelemetry, type PracticeLaunch } from "@pitwall/race-room";
${placeRecoveredCar.toString()}
import { VSC_GRACE_S } from "@/lib/sim/vsc";`],
      ['    const runAction = (action: DriveAction) => {', '    const runAction = (action: DriveAction) => {\n      if (raceView.enabled) return;'],
      ['        simWorker = startSimWorker();','        if (!raceView.enabled) simWorker = startSimWorker();'],
      ['    const limitsSessionOf = (race: SessionRace) => (race.kind === "practice" ? "practice" : "race");',
       '    const limitsSessionOf = (race: SessionRace) => (race.kind === "practice" || (race.kind === "mp" && timedSession(multiplayerSync.pitwallRoom)) ? "practice" : "race");'],
      ['      if (reason === "race") localContactSafety.clearSpawnProtection();',
       '      if (reason === "race" && !timedSession(multiplayerSync.pitwallRoom)) localContactSafety.clearSpawnProtection();'],
      ['    const pitGroundHit = createGroundHit();', `    const pitGroundHit = createGroundHit();
    const broadcastGroundHit = createGroundHit();
    let safetyCarView: ReturnType<typeof createSafetyCarView> | null = null;
    type RestartSlot = NonNullable<NonNullable<ReturnType<typeof multiplayerSync.raceRoomInstruction>>["gridTarget"]>;
    let restartGridMark: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial> | null = null;
    let restartGridSlot: RestartSlot | null = null;
    const restartGridHit = createGroundHit();
    const gridBoxGeometry = () => new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute([
      -1.25,0,-2.5, -1.25,0,2.5, 1.25,0,-2.5, 1.25,0,2.5,
      -1.25,0,-2.5, 1.25,0,-2.5, -1.25,0,2.5, 1.25,0,2.5,
      0,0,3.5, -0.6,0,2.8, 0,0,3.5, 0.6,0,2.8,
    ], 3));
    const showRestartGrid = (slot: RestartSlot | null, ready: boolean) => {
      if (!slot) {
        if (restartGridMark) restartGridMark.visible = false;
        restartGridSlot = null;
        return;
      }
      if (!restartGridMark) {
        // A box and arrow in the same +Z-forward coordinates used by the vehicle rig.
        const geometry = gridBoxGeometry();
        restartGridMark = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ toneMapped: false, depthWrite: false }));
        restartGridMark.name = "pitwall-restart-grid-mark";
        restartGridMark.layers.set(OVERLAY_LAYER);
        scene.add(restartGridMark);
      }
      if (!restartGridSlot || restartGridSlot.s !== slot.s || restartGridSlot.x !== slot.x || restartGridSlot.z !== slot.z ||
          restartGridSlot.yawRad !== slot.yawRad) {
        const y = track.getSampleAtDistance(slot.s).position.y;
        const ground = physics.groundQuery;
        const surfaceY = ground?.query(slot.x, slot.z, y + 4, restartGridHit) ? restartGridHit.height : y;
        restartGridMark.position.set(slot.x, surfaceY + 0.1, slot.z);
        restartGridMark.rotation.y = slot.yawRad;
        restartGridSlot = slot;
      }
      restartGridMark.material.color.setHex(ready ? 0x75ff74 : 0xffdc72);
      restartGridMark.visible = true;
    };
    let practiceGridSeen: PracticeLaunch | null = null;
    let practiceGridGeometry: THREE.BufferGeometry | null = null;
    let practiceFree: THREE.LineBasicMaterial | null = null;
    let practiceOwn: THREE.LineBasicMaterial | null = null;
    const practiceGridMarks = new Map<number, THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial>>();
    const showPracticeGrid = (state: PracticeLaunch | null, self?: string) => {
      if (state === practiceGridSeen) return;
      practiceGridSeen = state;
      for (const marker of practiceGridMarks.values()) marker.visible = false;
      if (!state?.slots?.length || (state.phase !== "return-to-grid" && state.phase !== "ready")) return;
      practiceGridGeometry ??= gridBoxGeometry();
      practiceFree ??= new THREE.LineBasicMaterial({ color: 0xffdc72, toneMapped: false, depthWrite: false });
      practiceOwn ??= new THREE.LineBasicMaterial({ color: 0x75ff74, toneMapped: false, depthWrite: false });
      for (const slot of state.slots) {
        if (slot.occupiedBy && slot.occupiedBy !== self) continue;
        let mark = practiceGridMarks.get(slot.slot);
        if (!mark) {
          mark = new THREE.LineSegments(practiceGridGeometry, practiceFree);
          mark.name = "pitwall-practice-grid-mark";
          mark.userData.slot = slot.slot;
          mark.layers.set(OVERLAY_LAYER);
          scene.add(mark);
          practiceGridMarks.set(slot.slot, mark);
        }
        const y = slot.y ?? track.getSampleAtDistance(slot.s).position.y;
        const ground = physics.groundQuery;
        const surfaceY = ground?.query(slot.x, slot.z, y + 4, restartGridHit) ? restartGridHit.height : y;
        mark.position.set(slot.x, surfaceY + .1, slot.z);
        mark.rotation.y = slot.yawRad;
        mark.material = state.slot === slot.slot || slot.occupiedBy === self ? practiceOwn : practiceFree;
        mark.visible = true;
      }
    };
    let manualStartVehicle: typeof physics | null = null;
    let manualClutchWitnessed = false;
    let previousOfficialLights = false;
    let previousManualClutch = 0;
    let touchManualClutch = 0;`],
      ['      pitBoxVisual?.dispose();\n      floorSparks.dispose();', `      pitBoxVisual?.dispose();
      safetyCarView?.dispose();
      restartGridMark?.geometry.dispose();
      restartGridMark?.material.dispose();
      restartGridMark?.removeFromParent();
      for (const mark of practiceGridMarks.values()) mark.removeFromParent();
      practiceGridGeometry?.dispose();
      practiceFree?.dispose();
      practiceOwn?.dispose();
      floorSparks.dispose();`],
      ['        gpuLost ? null : {', '        gpuLost || raceView.enabled ? null : {'],
      ['          hz: guard?.self.flag || localSafety.ghost || undefined,', '          // An off-track car in warmup can be a marshal hazard without affecting the scoring clock.\n          hz: guard?.self.flag || (warmup === "lap" && physics.telemetry.offTrack) || (!multiplayerSync.inPitwallRace && localSafety.ghost) || undefined,'],
      ['          linVel: [carVelocityWorld.x, carVelocityWorld.y, carVelocityWorld.z],', '          linVel: multiplayerSync.inPitwallRace && frozen ? [0, 0, 0] : [carVelocityWorld.x, carVelocityWorld.y, carVelocityWorld.z],'],
      ['      for (const p of samePeers) {\n        if (p.isAiPeer) continue;\n        const peerInPitlane', `      for (const p of samePeers) {
        if (raceView.enabled) { p.passThrough = false; continue; }
        if (multiplayerSync.inPitwallRace) {
          p.passThrough = !multiplayerSync.pitwallOnline || Boolean(p.stale || p.desync);
          continue; // Both cars use the relay decision, independent of local visual interpolation.
        }
        if (p.isAiPeer) continue;
        const peerInPitlane`],
      ['      const activeCollisionMode = mpRace', `      const serverContact = multiplayerSync.pitwallServerContact;
      const canApplyContact = appPhaseNow === "driving" && !gpuLost && !mpFrozen &&
        stewards !== null && !stewards.hold && mpFrame?.phase === "racing";
      for (const c of multiplayerSync.takePitwallContacts(hostRaceMs, canApplyContact)) {
        if (!physics.applyRigidBodyCollision) continue;
        physics.applyRigidBodyCollision(c.dx, c.dz, c.dvx, c.dvz, c.dyaw);
        multiplayerSync.pitwallLastContact = { id: c.id, peerId: c.peerId, closingMs: c.closingMs, dvx: c.dvx, dvz: c.dvz };
        multiplayerSync.pitwallAppliedContacts++;
        if (mpRace?.damage && c.closingMs > 2) {
          const q = physics.worldQuaternion;
          const fx = 2 * (q.x * q.z + q.w * q.y), fz = 1 - 2 * (q.x * q.x + q.y * q.y);
          const along = -(c.nx * fx + c.nz * fz), across = c.nx * fz - c.nz * fx;
          mpRace.damage.registerImpact({ localX: across, localZ: 2.2 * along, speedMs: c.closingMs, source: "car" });
        }
      }
      const activeCollisionMode = mpRace`],
      ['          if (guard && collisionsActiveWithPeer && !finished) {', '          if (!serverContact && guard && collisionsActiveWithPeer && !finished) {'],
      ['      builtCircuit.racingLineMesh.visible = racingLineShown(settingsNow.racingLine);', '      builtCircuit.racingLineMesh.visible = !raceView.enabled && racingLineShown(settingsNow.racingLine);'],
      ['      const drawnPeers = podium.drawPeers(renderPeers);', `      let drawnPeers = podium.drawPeers(renderPeers);
      if (draw && raceView.enabled && physics.groundQuery) {
        const ground = physics.groundQuery;
        const query = ground.queryBase ?? ground.query;
        const focus = drawnPeers.find(peer => peer.peerId === raceView.target) ?? drawnPeers[0];
        let nearbySeats = 6;
        const wheels = { ground };
        // Reuse the native wheel seating on close rigs. The source pose already
        // uses a ground-plane origin. Keep its orientation and true airborne pose.
        drawnPeers = drawnPeers.map(peer => {
          const p = peer.position;
          if (!query.call(ground, p.x, p.z, p.y + .45, broadcastGroundHit) || broadcastGroundHit.ny < .65) return peer;
          const { height, nx, ny, nz } = broadcastGroundHit, q = peer.quaternion, v = peer.linearVelocity;
          if (!spectatorRoadContact(p.y - height, 1 - 2 * (q.x * q.x + q.z * q.z), v.x * nx + v.y * ny + v.z * nz)) return peer;
          const seat = peer === focus || (focus && nearbySeats > 0 && p.distanceToSquared(focus.position) < 40 ** 2);
          if (seat && peer !== focus) nearbySeats--;
          const floor = height - .025;
          if (!seat && p.y >= floor) return peer;
          return { ...peer, position: p.y < floor ? p.clone().setY(floor) : p, ...(seat && { wheels }) };
        });
      }`],
      ['  readonly takeAiField: () => AiRace;', '  readonly takeAiField: () => AiRace;\n  readonly takePitwallDrill: (seats: readonly number[], pilot: boolean) => AiOpponentField;'],
      ['    this.takeAiField = () => {', `    this.takePitwallDrill = (seats, pilot) => {
      const drivers = aiDriversFor(24);
      // The stock pool has eleven drivers. Only the managed drill adds more; keep their seeds and colours distinct.
      const colors = ["#48c7af", "#ed74a4", "#81a6ed", "#dfb651", "#ad8ce8", "#c6ccdc", "#70c780"];
      for (let i = drivers.length; i < 24; i++) {
        drivers.push({ code: "D" + (i + 1), teamColorHex: colors[(i - 11) % colors.length],
          pace: .937 - .001 * (i - 11) + .0015 * (i % 3),
          aggression: (i % 5 - 2) * .14, consistencyBias: (i % 7 - 3) * .012 });
      }
      const field = new AiOpponentField(track, physics, seats.filter(seat => !pilot || seat !== 1).map(seat => drivers[seat - 1]), getTrackEnv(), {
        skill: aiSkillNow(), spectate: !pilot, learning: false, persistLearning: false, seed: 20261202,
      });
      field.pitwallManaged = true;
      if (trackRoot) field.attachTrackRoot(trackRoot);
      return field;
    };
    this.takeAiField = () => {`],
      ['      const mpFrame = mpRace\n        ? multiplayerSync.clockSynced\n          ? mpRace.frame(multiplayerSync.hostNowMs(nowMs))', `      const hostRaceMs = mpRace ? multiplayerSync.hostNowMs(nowMs) : nowMs;
      const eventClosed = multiplayerSync.pitwallClosed;
      const stewards = mpRace && !eventClosed ? multiplayerSync.raceRoomInstruction(mpRace.start.id, hostRaceMs) : null;
      const timed = stewards?.timed ?? null;
      const ownRoom = multiplayerSync.pitwallRoom;
      const practiceLaunch = stewards && timed === "practice" && ownRoom?.flag === "green" && !ownRoom.dq && !stewards.vscSelf?.retired
        ? ownRoom.practiceLaunch ?? null : null;
      const managedLimits = multiplayerSync.inPitwallRace && multiplayerSync.pitwallRoom?.managedTrackLimits === true;
      const solidScView = multiplayerSync.inPitwallRace && !raceView.enabled && !drillField;
      const scStatus = stewards?.safetyCar ?? null;
      const activeSafetyCar = raceView.enabled ? raceView.safetyCar : drillSignal?.safetyCar ??
        (solidScView ? multiplayerSync.solidSafetyCar(scStatus) : scStatus);
      if (activeSafetyCar || raceView.enabled || multiplayerSync.inPitwallRace || drill.connected) {
        safetyCarView ??= createSafetyCarView(scene, { liveContact: true });
        if (this.snapshot.assetsReady) safetyCarView.prepare();
      }
      safetyCarView?.update(activeSafetyCar, nowMs,
        stewards?.safetyCar?.self?.state === "wave-by" || stewards?.safetyCar?.self?.state === "unlap-pass", solidScView ? hostRaceMs : undefined,
        physics.groundQuery);
      physics.pitwallNoRecovery = multiplayerSync.inPitwallRace;
      multiplayerSync.pitwallStranded = multiplayerSync.inPitwallRace && physics.pitwallStranded === true;
      if (multiplayerSync.inPitwallRace) {
        multiplayerSync.pitwallOwnS = physics.sMeters;
        multiplayerSync.pitwallOwnX = physics.worldPosition.x;
        multiplayerSync.pitwallOwnZ = physics.worldPosition.z;
        multiplayerSync.pitwallOwnInPit = Boolean(physics.telemetry.pitLane);
      }
      showRestartGrid(stewards?.gridTarget ?? null, stewards?.gridReady === true);
      showPracticeGrid(multiplayerSync.pitwallOnline ? practiceLaunch : null, ownRoom?.self);
      const warmup = stewards?.warmupStage ?? null;
      const vsc = stewards?.vsc ?? null;
      const managedCar = physics as typeof physics & { pitwallSetAeroLocked?(locked: boolean): void; pitwallSetVsc?(active: boolean): void };
      const scHeld = Boolean(stewards?.safetyCar && !stewards.safetyCar.self?.cleared);
      const postTimedFlag = !!timed && (stewards?.timedPhase === "finished" ||
        stewards?.timedPhase === "chequered" && (stewards.vscSelf?.runComplete || practiceLaunch && practiceLaunch.phase !== "awaiting-finish"));
      managedCar.pitwallSetAeroLocked?.(warmup !== null || vsc !== null || scHeld || postTimedFlag);
      managedCar.pitwallSetVsc?.(vsc !== null || scHeld);
      if ((vsc || scHeld) && this.snapshot.boostLatch) setLatch(false);
      if (mpRace && stewards?.launchAt != null) mpRace.pitwallSetLaunchClock(stewards.launchAt, physics.sMeters);
      const warmupFrame = warmup === null ? null : {
        phase: warmup === "lap" ? "racing" as const : warmup === "lights" ? "lights" as const : "countdown" as const,
        countdownS: stewards?.warmupCountdownS ?? 0, lightsOn: stewards?.warmupLights ?? 0, raceTimeS: 0,
      };
      // Use a view/drive frame for the warmup without advancing the monotonic race-start state machine.
      const mpFrame = mpRace && !eventClosed
        ? multiplayerSync.clockSynced && (!multiplayerSync.inPitwallRace || stewards)
          ? timed && stewards?.launchAt == null ? MP_CLOCK_UNSYNCED_FRAME : warmupFrame ?? mpRace.frame(stewards?.clock ?? hostRaceMs)`],
      ['      if (gridHeldLastFrame && !clutchBound) startClutch.active = true;', `      const officialGearPrep = manualStartVehicle === physics && physics.telemetry.gear !== 1;
      if (officialGearPrep) startClutch.active = false;
      else if (gridHeldLastFrame && !clutchBound) startClutch.active = true;`],
      ['        boundClutchControl ??\n        (activeClutchDevice === "controller"',
       '        boundClutchControl ??\n        (activeClutchDevice === "touch" && manualStartVehicle === physics ? { name: "触屏离合" } : activeClutchDevice === "controller"'],
      ['      const mpFrozen = mpFrame !== null && mpFrame.phase !== "racing";',
       `      const mpFrozen = mpFrame !== null && (mpFrame.phase !== "racing" || stewards?.hold === true || stewards?.vscSelf?.returnedToPit === true || (multiplayerSync.inPitwallRace && !stewards));
      const officialControls = driving && !frozen && mpRace !== null && !!stewards && multiplayerSync.inPitwallRace &&
        multiplayerSync.pitwallOnline && multiplayerSync.clockSynced && !ownRoom?.dq && !stewards.vscSelf?.retired;
      const officialManualLights = officialControls && (mpRace.start.manualStart === true || ownRoom?.manualStart === true) && !timed &&
        (warmup === "lights" || stewards.standingLights || (!warmup && stewards.stage === null && mpFrame?.phase === "lights"));
      const practiceStartReady = officialControls && !stewards.hold && practiceLaunch?.phase === "ready";
      if ((officialManualLights || practiceStartReady) && manualStartVehicle !== physics) {
        manualStartVehicle = physics;
        manualClutchWitnessed = false;
      }
      const manualAssist = manualStartVehicle === physics && officialControls && (officialManualLights || practiceStartReady ||
        !stewards.hold && (timed ? practiceLaunch?.phase === "launching" : !warmup && stewards.stage === null && mpFrame?.phase === "racing") &&
        Math.abs(physics.vxMs) < 7);
      multiplayerSync.pitwallManualGear = manualAssist ? physics.telemetry.gear : null;
      if (manualLaunchTouch.cancelled) {
        manualClutchWitnessed = false;
        touchManualClutch = 0;
        manualLaunchTouch.cancelled = false;
      }
      const touchClutchTarget = manualAssist && manualLaunchTouch.clutchHeld ? 1 : 0;
      touchManualClutch = manualAssist ? approach(touchManualClutch, touchClutchTarget,
        dtSeconds / (touchClutchTarget > touchManualClutch ? KB_CLUTCH_IN_S : KB_CLUTCH_OUT_S)) : 0;
      const manualInputClutch = Math.max(inputs.clutch ?? 0, touchManualClutch);
      if (previousOfficialLights && !officialManualLights && previousManualClutch < .8) manualClutchWitnessed = false;
      previousOfficialLights = officialManualLights;
      previousManualClutch = manualInputClutch;
      if (manualAssist) {
        if (manualInputClutch >= .8) manualClutchWitnessed = true;
        physics.autoGearbox = false;
        physics.autoClutch = false;
        inputs.clutchBound = true;
        inputs.clutch = manualClutchWitnessed ? manualInputClutch : 1;
        if (manualLaunchTouch.firstGear && physics.telemetry.gear !== 1) inputs.selectGear = 1;
      } else if (manualStartVehicle) {
        manualStartVehicle.autoGearbox = settingsNow.autoGearbox;
        manualStartVehicle.autoClutch = settingsNow.autoClutch;
        manualStartVehicle = null;
      }
      manualLaunchTouch.firstGear = false;
      physics.pitwallGridAnchor = officialManualLights;
      physics.pitwallGridShiftable = officialManualLights && physics.telemetry.gear !== 1;
      const practiceHeld = practiceStartReady && physics.telemetry.gear === 1;`],
      ['          finished: raceNow().kind !== "practice" && coolStatus?.phase === "finished",\n          retired: coolStatus?.results?.find((r) => r.isPlayer)?.dnf === true,',
       '          finished: !timed && raceNow().kind !== "practice" && coolStatus?.phase === "finished",\n          retired: !timed && coolStatus?.results?.find((r) => r.isPlayer)?.dnf === true,'],
      ['      const aiField = aiFieldOf(raceNow());', `      const aiField = aiFieldOf(raceNow());
      const drillField = aiField instanceof AiOpponentField && aiField.pitwallManaged ? aiField : null;
      const drillSignal = drillField ? drill.signal() : null;
      drillField?.pitwallSync(drillSignal);`],
      ['        aiField?.update(dtSeconds);', `        aiField?.update(dtSeconds);
        if (drillField && document.visibilityState === "visible") drill.nativeFrame++;`],
      ['        const qualiEnergy = timeTrialOn() || quali !== null || multiplayerSync.activeQualifying !== null;',
       '        const qualiEnergy = timeTrialOn() || quali !== null || timed === "qualifying" || multiplayerSync.activeQualifying !== null;'],
      ['        // The pit lane: limiter, speeding calls and the crew. Not online (no other client knows of stops yet).',
       '        // Pit lane operations apply independently of mandatory stop counting.'],
      ['          pitStop.enabled = !mpRace;', `          const officialPit = Boolean(mpRace && multiplayerSync.inPitwallRace);
          // Keep the limiter available in the lane even when the crew cannot start a job.
          pitStop.enabled = !mpRace || timed !== null || officialPit;
          const timedPhase = multiplayerSync.pitwallRoom?.timedPhase;
          if (officialPit && timed !== null && (timedPhase === "chequered" || timedPhase === "finished")) pitStop.cancelPendingService();
          const officialRaceCrewOpen = !officialPit || (timed !== null ? timedPhase === "open" : Boolean(stewards &&
            mpFrame?.phase === "racing" && !stewards.hold && !stewards.red && !stewards.neutral &&
            stewards.stage === null && !eventClosed && !raceView.enabled));`],
      ['          pitStop.boxIndex = pitBoxIndex(pitStop.lane, 0, physics.telemetry.race?.fieldSize ?? 1);',
       '          pitStop.boxIndex = mpRace && multiplayerSync.inPitwallRace ? mpRace.gridSlot : pitBoxIndex(pitStop.lane, 0, physics.telemetry.race?.fieldSize ?? 1);'],
      ['          pitStop.stopsRequired = aiField?.pitStopsRequired ?? 0;',
       '          pitStop.stopsRequired = aiField?.pitStopsRequired ?? (officialPit ? multiplayerSync.pitwallRoom?.requiredPitStops ?? 0 : 0);'],
      ['            canService: !coolDown.active && !aiField?.playerFrozen && physics.telemetry.race?.phase !== "finished",',
       '            canService: officialRaceCrewOpen && !stewards?.pitPenalty?.crewBlocked && (!officialPit || Boolean(mpRace && pitStop.lane.boxes[mpRace.gridSlot])) && !coolDown.active && !aiField?.playerFrozen && physics.telemetry.race?.phase !== "finished",'],


      ['          physics.telemetry.pit = pitStop.enabled ? step.telemetry : undefined;', `          const raceDriver = officialPit && ownRoom ? ownRoom.drivers.find(d => d.id === ownRoom.self) : null;
          if (raceDriver?.autoReset && mpRace && ownRoom?.raceId === mpRace.start.id && ownRoom.flag === "green" &&
              ownRoom.phase === "racing" && !ownRoom.restart && !ownRoom.warmup && officialControls && officialRaceCrewOpen &&
              !stewards?.pitPenalty?.crewBlocked && !step.telemetry.inLane) {
            placeRecoveredCar(raceDriver, hostRaceMs, physics, mpRace.lapClock, pitStop.lane, mpRace.gridSlot, track.totalLengthM);
          }
          const scoredStops = pilotDriving ? pilotRow?.completedPitStops : raceDriver?.completedPitStops;
          if (typeof scoredStops === "number" && Number.isInteger(scoredStops) && scoredStops >= 0) step.telemetry.stopsMade = scoredStops;
          physics.telemetry.pit = pitStop.enabled ? step.telemetry : undefined;`],
      ['        trackEnv.update(dtSeconds, aiField ? aiField.sims() : soloCars, remoteWake);',
       '        if (!eventClosed && !drillSignal?.hold && !stewards?.hold) trackEnv.update(dtSeconds, aiField ? aiField.sims() : soloCars, remoteWake);'],
      ['        if (raceInWorker || (!aiField?.playerFrozen && !mpFrozen) || gridHeld) physics.step',
       '        if (!eventClosed && !raceView.enabled && !drillField && (!stewards?.hold || officialManualLights) && (raceInWorker || (!aiField?.playerFrozen && !mpFrozen) || gridHeld)) physics.step'],
      ['      physics.telemetry.race = mpRace && mpFrame ? mpRace.status(mpFrame, physics.vxMs) : withPlayerPit(aiField?.status(), physics.telemetry.pit);', `      physics.telemetry.race = mpRace && mpFrame ? mpRace.status(mpFrame, physics.vxMs) : withPlayerPit(aiField?.status(), physics.telemetry.pit);
      if (timed && physics.telemetry.race) {
        const own = stewards?.vscSelf;
        if (typeof own?.position === "number") physics.telemetry.race.position = own.position;
      }
      if (vsc && physics.telemetry.race) {
        physics.telemetry.race.stewardsVsc = true;
        physics.telemetry.race.vsc = vscTelemetry(vsc, stewards?.vscSelf, hostRaceMs, VSC_GRACE_S);
      }
      if (drillSignal && physics.telemetry.race) {
        if (drillSignal.red) { physics.telemetry.race.stewardsRed = true; physics.telemetry.race.yellow = undefined; }
        if (drillSignal.red) {
          physics.telemetry.race.vsc = undefined;
          physics.telemetry.race.doubleYellow = undefined;
        }
      }`],
      ['            (mpFrame?.phase === "lights" && mpManualStart);',
       '            officialManualLights || practiceHeld || (mpFrame?.phase === "lights" && mpManualStart && !multiplayerSync.inPitwallRace);'],
      ['          gridHeld,\n          physics.telemetry.speedMs,', '          gridHeld && !practiceHeld,\n          physics.telemetry.speedMs,'],
      ['        startClutchIn = inputs.clutch ?? 0;', '        startClutchIn = manualAssist ? manualInputClutch : inputs.clutch ?? 0;'],
      ['        physics.speedLimiterMs = effectiveLimiterMs;', `        const pit = track.pitLane;
        const laneNow = physics.telemetry.pitLane;
        // The pit limit and the formation queue are independent of the on-track reference Delta.
        let yellowLimit = (stewards?.red || stewards?.formation) && pit && laneNow ? pit.limitKmh / 3.6 : stewards?.paceMs;
        if (yellowLimit !== undefined && pit && laneNow) {
          yellowLimit = Math.min(yellowLimit, pit.limitKmh / 3.6);
          if (stewards?.target != null) {
            const roomM = stewards.target - laneNow.laneM;
            yellowLimit = Math.min(yellowLimit, Math.sqrt(2 * 3.6 * Math.max(0, roomM - 1.4)));
          }
        }
        if (yellowLimit !== undefined) {
          const limit = yellowLimit < .5 ? { throttle: 0, brake: 1 }
            : applySpeedLimiter(Math.abs(physics.vxMs), Math.min(yellowLimit, effectiveLimiterMs ?? yellowLimit), inputs.throttle, inputs.brake);
          inputs.throttle = limit.throttle;
          inputs.brake = limit.brake;
        }
        physics.speedLimiterMs = yellowLimit === undefined ? effectiveLimiterMs : Math.min(yellowLimit, effectiveLimiterMs ?? yellowLimit);`],
      ['      if (mpRace && mpFrame && mpFrame.phase === "racing" && !frozen) {\n        mpRace.lapClock.update(physics.sMeters, mpFrame.raceTimeS, mpRace.start.laps, mpRace.flagOut);\n      }', `      if (mpRace && warmup) mpRace.pitwallWarmupPosition(physics.sMeters);
      if (mpRace && mpFrame && mpFrame.phase === "racing" && !warmup && !frozen && !stewards?.hold) {
        if (stewards?.neutral) mpRace.lapClock.pitwallNeutral(physics.sMeters);
        else {
          if (stewards?.epoch) mpRace.lapClock.pitwallAlign(physics.sMeters, stewards.epoch);
          mpRace.lapClock.update(physics.sMeters, mpFrame.raceTimeS, timed ? Infinity : mpRace.start.laps, !timed && mpRace.flagOut);
        }
      }`],
      ['      const guard = mpRace && mpFrame?.phase === "racing" ? mpRace.guard : null;',
       '      const guard = mpRace && mpFrame?.phase === "racing" && !warmup ? mpRace.guard : null;'],
      ['            ? mpRace.progress()', `            ? { ...mpRace.progress(), invalid: !managedLimits && timed && physics.telemetry.lapInvalid === true ? true : undefined,
                pitWork: physics.telemetry.pit?.phase === "servicing",
                ...(multiplayerSync.inPitwallRace && { damageRisk: managedDamageRisk(mpRace.damage) ?? 0,
                  repairWork: physics.telemetry.pit?.phase === "servicing" && physics.telemetry.pit.repairS > 0 }) }`],
      ['        physics.trackLimitsMode = trackLimits.mode === "race" ? "judged" : "strict";\n        if (driving) {',
       '        physics.trackLimitsMode = managedLimits || trackLimits.mode === "race" ? "judged" : "strict";\n        if (driving && !managedLimits) {'],
      ['        physics.trackLimitsHold = trackLimits.judging;', '        physics.trackLimitsHold = !managedLimits && trackLimits.judging;'],
      ['          mpRace.penaltyS = penaltiesOn ? trackLimits.penaltyTotalS + startPenaltyS : 0;',
       '          mpRace.penaltyS = penaltiesOn ? (managedLimits ? 0 : trackLimits.penaltyTotalS) + startPenaltyS : 0;'],
      ['        t.trackLimits = trackLimits.snapshot(nowMs);', '        t.trackLimits = managedLimits ? undefined : trackLimits.snapshot(nowMs);'],
      ['      if (!repair) return;\n      physics.setDamageEffects?.(null);', `      if (!repair) return;
      if (multiplayerSync.inPitwallRace) mpRaceOf(raceNow())?.damage?.reset();
      physics.setDamageEffects?.(null);`],
      [`        if (pitStop.box && pitStop.box.index !== pitBoxShownIndex) {
          pitBoxVisual?.dispose();
          pitBoxVisual = createPitBoxVisual(pitStop.box);
          pitBoxShownIndex = pitStop.box.index;
          scene.add(pitBoxVisual.group);
          seatPitBox();
        }
        pitBoxVisual?.update(t.pit, Boolean(aiField) && pitStop.enabled, nowMs / 1000);`, `        const lane = pitStop.lane;
        const drillFocus = drillField?.pitwallFocus();
        const drillSlot = drillFocus?.gridSlot;
        const followSlot = raceView.showPitBox && raceView.targetGrid !== null ? raceView.targetGrid - 1 : -1;
        const match = raceView.enabled ? lane?.boxes[followSlot]
          : drillField ? (drillSlot === undefined ? null : lane?.boxes[drillSlot])
          : mpRace && multiplayerSync.inPitwallRace ? lane?.boxes[mpRace.gridSlot] : pitStop.box;
        if (match && match.index !== pitBoxShownIndex) {
          pitBoxVisual?.dispose();
          pitBoxVisual = createPitBoxVisual(match);
          pitBoxShownIndex = match.index;
          scene.add(pitBoxVisual.group);
          seatPitBox();
        }
        const unneutralized = !(stewards?.neutral || drillSignal?.neutral || eventClosed);
        const guide = Boolean(match && unneutralized && (raceView.showPitBox || (drillFocus && (drillFocus.sim.telemetry.pitLane ||
          lane?.besideLap(drillFocus.sim.sMeters, 90))) || (mpRace && multiplayerSync.inPitwallRace &&
          (t.pitLane || lane?.besideLap(physics.sMeters, 90)))));
        const service = Boolean(match && unneutralized && (aiField && !drillField || mpRace && multiplayerSync.inPitwallRace) && pitStop.enabled);
        pitBoxVisual?.update(t.pit, service, nowMs / 1000, guide);`],
      ['(pitStop.box?.y ?? 0) + 4, pitGroundHit)', '(pitBoxVisual?.group.position.y ?? 0) + 2, pitGroundHit)'],
      ['      if (mpRace && mpFrame) {\n        mpRace.ingestPeers(samePeers, mpFrame.phase === "racing" ? mpFrame.raceTimeS : 0);',
       '      if (mpRace && mpFrame && !warmup) {\n        mpRace.ingestPeers(samePeers, mpFrame.phase === "racing" ? mpFrame.raceTimeS : 0);'],
      ['        if (driving && verdict.solid) {','        if (!serverContact && driving && verdict.solid && !stewards?.hold && !warmup) {'],
      ['          if (hit && mpRace?.damage && mpFrame?.phase === "racing") {','          if (hit && mpRace?.damage && mpFrame?.phase === "racing" && !stewards?.hold) {'],
      ['if (mpRace.damage && driving && mpFrame.phase === "racing")', 'if (mpRace.damage && driving && mpFrame.phase === "racing" && !stewards?.hold && !warmup)'],
      ['        rainCockpitCarId = camCarId;', `        if (drillField && !replaying) {
          const target = drillField.pitwallFocus();
          if (target) {
            const rig = visualFx.getOpponentRig(target.id);
            camCar = target.sim;
            camCarPos = target.sim.worldPosition;
            camCarVel = target.sim.worldVelocity ?? replayFocusVel.set(target.sim.vyMs, 0, target.sim.vxMs).applyQuaternion(target.sim.worldQuaternion);
            camChassis = rig?.chassisGroup ?? carRig.chassisGroup;
            camAnchors = rig?.getCameraAnchors() ?? null;
          }
        }
        if (raceView.enabled) {
          const p = drawnPeers.find(p => p.peerId === raceView.target) ?? drawnPeers[0];
          raceView.rendered = p?.peerId ?? null;
          if (raceView.probe) raceView.motion = null;
          if (p) {
            const opp = visualFx.getOpponentRig(p.peerId);
            if (raceView.probe && opp) {
              const ground = physics.groundQuery, query = ground?.queryBase ?? ground?.query;
              const visual = opp.root.position;
              const onMesh = query?.call(ground, visual.x, visual.z, visual.y + .65, broadcastGroundHit);
              raceView.motion = { id: p.peerId, position: opp.root.position.toArray(),
                forward: new THREE.Vector3(0, 0, 1).applyQuaternion(opp.root.quaternion).toArray(),
                velocity: p.linearVelocity.toArray(), speedKmh: p.speedKmh,
                groundClearanceM: onMesh ? visual.y - broadcastGroundHit.height : null,
                model: Boolean(opp.getLc26Body() || opp.chassisGroup.getObjectByName("PORTED_BODY")) };
            }
            replayCamCar.worldPosition.copy(p.position);
            replayCamCar.worldQuaternion.copy(p.quaternion);
            replayCamCar.sMeters = p.trackS;
            replayCamCar.vxMs = p.speedKmh / 3.6;
            replayCamCar.vyMs = 0;
            replayCamCar.wheelbaseM = physics.wheelbaseM;
            replayCamCar.cgHeightM = physics.cgHeightM;
            replayFocusTelemetry.speedKmh = p.speedKmh;
            replayFocusTelemetry.throttle = p.throttle;
            replayFocusTelemetry.brake = p.brake;
            replayCamCar.telemetry = replayFocusTelemetry;
            camCar = replayCamCar;
            camCarPos = p.position;
            camCarVel = p.linearVelocity;
            camChassis = opp?.chassisGroup ?? camChassis;
            camAnchors = opp?.getCameraAnchors() ?? null;
            camNudges = {};
          }
        }
        rainCockpitCarId = camCarId;`],
      ['        inVr ? "cockpit" : inMenu || podium.playing', '        raceView.enabled ? (samePeers.length ? raceView.camera : "helicopter") : inVr ? "cockpit" : inMenu || podium.playing'],
      ['        builtCircuit.updateEnvironment(nowMs * 0.001);', '        if (raceView.probe) camera.position.toArray(raceView.cameraPosition);\n        builtCircuit.updateEnvironment(nowMs * 0.001);'],
      ['      carRig.helmetGroup.visible = !lc26Cams;', '      carRig.helmetGroup.visible = !lc26Cams;\n      carRig.root.visible = !drillField && !raceView.enabled;'],
      ['          flagMultiplayerRace(mpRace, physics.telemetry.race, track, samePeers, dtSeconds, mpFrame.raceTimeS, physics.sMeters, (v, s) => vehicleOwnSpeedMs(track, v, s));', `          const status = physics.telemetry.race;
          if (stewards) {
            if (stewards.red) status.stewardsRed = true;
            else if (stewards.formation || sectorYellow(stewards.zones, physics.sMeters, track.totalLengthM)) status.yellow = true;
          } else flagMultiplayerRace(mpRace, status, track, samePeers, dtSeconds, mpFrame.raceTimeS, physics.sMeters, (v, s) => vehicleOwnSpeedMs(track, v, s));`],
    ]),
    pitStop: source => edit(source, [["  get controlsLocked(): boolean {", `  cancelPendingService(): void {
    this.strategy.boxRequested = false;
    if (this.phase !== "servicing") return;
    this.phase = "box";
    this.serviceLeftS = this.serviceTotalS = this.tyreSNow = this.repairSNow = 0;
  }

  get controlsLocked(): boolean {`]]),
    pitBox: source => edit(source, [
      ['update(pit: PitTelemetry | undefined, shown: boolean, timeS: number): void;',
       'update(pit: PitTelemetry | undefined, shown: boolean, timeS: number, guide?: boolean): void;'],
      ['  group.name = "player-pit-box";', '  group.name = "player-pit-box";\n  group.userData.boxIndex = box.index;'],
      ['  group.add(lollipop);', `  group.add(lollipop);
  const label = document.createElement("canvas");
  label.width = 256; label.height = 128;
  const ctx = label.getContext("2d");
  if (ctx) {
    ctx.fillStyle = "#101820";
    ctx.fillRect(4, 4, 248, 120);
    ctx.strokeStyle = "#79efff"; ctx.lineWidth = 8;
    ctx.strokeRect(8, 8, 240, 112);
    ctx.font = "700 36px system-ui, sans-serif";
    ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillStyle = "#effcff";
    ctx.fillText("PIT " + String(box.index + 1).padStart(2, "0"), 128, 65);
    const texture = new THREE.CanvasTexture(label);
    texture.colorSpace = THREE.SRGBColorSpace;
    const material = new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false, toneMapped: false });
    const number = new THREE.Sprite(material);
    number.position.set(0, 2.28, halfL + .6);
    number.scale.set(2.25, 1.125, 1);
    group.add(number);
    disposables.push(texture, material);
  }`],
      ['    update(pit, shown, timeS) {\n      const visible = Boolean(shown && pit && (pit.strategy.boxRequested || pit.phase !== "track"));\n      group.visible = visible;\n      if (!visible || !pit) return;',
       `    update(pit, shown, timeS, guide = false) {
      const state = shown && pit && (pit.strategy.boxRequested || pit.phase !== "track") ? pit : undefined;
      group.visible = Boolean(state || guide);
      if (!state) {
        if (guide) { setColour(0x79efff, 1.1); fill.opacity = .22; }
        return;
      }
      pit = state;`],
      ['group.position.y = y + 0.03;', 'group.position.y = y + 0.10;'],
    ]),
    recovery: source => edit(source, [
      ['  public aiSelfRecovery = true;', '  public aiSelfRecovery = true;\n  public pitwallNoRecovery = false;\n  public pitwallGridAnchor = false;\n  public pitwallGridShiftable = false;\n  private pitwallLost = false;\n  public get pitwallStranded(): boolean { return this.pitwallLost; }'],
      ['    const pinned = held && (this.aiAutopilot || keptOnGrid(v.velocity.length(), v.gear !== 0, inputs.clutch ?? 0, inputs.throttle ?? 0));', `    const pinned = held && (this.pitwallGridAnchor || this.aiAutopilot || keptOnGrid(v.velocity.length(), v.gear !== 0, inputs.clutch ?? 0, inputs.throttle ?? 0));
    const gearsHeld = held && !this.pitwallGridShiftable;`],
      ['        shiftUp: !held && shiftUp,\n        shiftDown: !held && shiftDown,', '        shiftUp: !gearsHeld && shiftUp,\n        shiftDown: !gearsHeld && shiftDown,'],
      ['        neutral: !held && neutral && !this.aiAutopilot,\n        selectGear: held || this.aiAutopilot || selectGear === 0 ? undefined : selectGear,',
       '        neutral: !gearsHeld && neutral && !this.aiAutopilot,\n        selectGear: gearsHeld || this.aiAutopilot || selectGear === 0 ? undefined : selectGear,'],
      ['  set activeAeroMode(mode: ActiveAeroMode) {\n    if (this.profile.hasDrs', `  private pitwallAeroLocked = false;
  private pitwallVscActive = false;
  public pitwallSetVsc(active: boolean): void {
    this.pitwallVscActive = active;
  }
  public pitwallSetAeroLocked(locked: boolean): void {
    if (this.pitwallAeroLocked === locked) return;
    this.pitwallAeroLocked = locked;
    this.vehicle.pitwallSetAeroLocked(locked);
    if (!locked) return;
    this.drsPressPending = false;
    this.channels.drsAvailable = this.channels.drsQueued = this.channels.drsZone = false;
    this.channels.drsDetection = this.channels.straightModeAhead = null;
    this.telemetry.activeAeroMode = 'Z_MODE';
  }

  set activeAeroMode(mode: ActiveAeroMode) {
    if (!this.pitwallAeroLocked && this.profile.hasDrs`],
      ['    if (inputs.toggleXMode && this.profile.hasDrs) this.drsPressPending = true;',
       '    if (inputs.toggleXMode && !this.pitwallAeroLocked && this.profile.hasDrs) this.drsPressPending = true;'],
      ['  public activateBoostOverride(): boolean {', '  public activateBoostOverride(): boolean {\n    if (this.pitwallVscActive) return false;'],
      ['    const overtakeOk = this.overtakeAvailable;', '    const overtakeOk = this.overtakeAvailable && !this.pitwallVscActive;'],
      ["    t.overtakeInUse = t.overtakeRace && (this.overtakeInUse || this.overtakeAutoNow);",
       "    t.overtakeInUse = t.overtakeRace && this.overtakeAvailable && !this.lowGrip && !this.pitwallVscActive && !this.pitwallAeroLocked && (this.overtakeInUse || this.overtakeAutoNow);"],
      ["t.overtakeAvailable = this.profile.hasErs && this.overtakeAvailable && !(this.rules === 'straight-mode-2026' && this.lowGrip);",
       "t.overtakeAvailable = this.profile.hasErs && this.overtakeAvailable && !(this.rules === 'straight-mode-2026' && (this.lowGrip || this.pitwallVscActive || this.pitwallAeroLocked));"],
      ['      const boost = this.profile.hasErs && (inputs.manualOverride || aiOvertake || aiStrategicBoost) && v.ersCanBoost;',
       '      const boost = !this.pitwallVscActive && this.profile.hasErs && (inputs.manualOverride || aiOvertake || aiStrategicBoost) && v.ersCanBoost;'],
      ['      v.ersOvertake = straight2026 && !lowGrip && (!racing || this.overtakeInUse || aiOvertake || autoOt);',
       '      v.ersOvertake = !this.pitwallVscActive && straight2026 && !lowGrip && (!racing || this.overtakeInUse || aiOvertake || autoOt);'],
      ['  /** Out of the pit lane and back on the road at', `  // The last metres into a standing-restart slot use a continuous low-speed path.
  // Keep normal track coordinates and tyre state while placing the rigid body along it.
  public pitwallDriveRestartGrid(x: number, z: number, yawRad: number, speedMs: number): void {
    this.vehicle.driveKinematic(x, z, yawRad, speedMs);
    this.syncPose();
    this.updateTelemetry(null);
  }

  public pitwallReleaseRestartGrid(): void {
    this.vehicle.endKinematic();
    this.aiSpeedCapMs = Infinity;
    this.speedLimiterMs = undefined;
    this.apPedal = 0;
    this.apThrottle = 0;
    this.apLaunch = false;
    this.apLaunchEngage = 0;
  }

  /** Out of the pit lane and back on the road at`],
      ['  public step(dtSeconds: number, raw: Partial<ControlInputs>): CarTelemetry {',
       '  public step(dtSeconds: number, raw: Partial<ControlInputs>): CarTelemetry {\n    if (this.pitwallNoRecovery && this.pitwallLost) return this.telemetry;'],
      ['  public teleportToDistance(sMeters: number, speedMs = 0, lateral = 0): void {',
       '  public teleportToDistance(sMeters: number, speedMs = 0, lateral = 0): void {\n    this.pitwallLost = false;'],
      ['    if (pose.outLap !== undefined) this.lineCrossingStartsLap = pose.outLap;',
       '    if (pose.pitLane === true) this.pitwallLost = false;\n    if (pose.outLap !== undefined) this.lineCrossingStartsLap = pose.outLap;'],
      ['    this.teleportToDistance(s, 0, 0);\n    return true;', '    if (this.pitwallNoRecovery) { this.pitwallLost = true; return true; }\n    this.teleportToDistance(s, 0, 0);\n    return true;'],
    ]),
    aero: source => edit(source, [
      ['  private updateDrs(inp: VehicleInputs, dt: number): void {', `  private pitwallAeroLocked = false;
  public pitwallSetAeroLocked(locked: boolean): void {
    if (this.pitwallAeroLocked === locked) return;
    this.pitwallAeroLocked = locked;
    if (!locked) return;
    const wasOpen = this.drsOpen;
    // Run this even while the official start lights hold the physics frame.
    this.drsOpen = false;
    this.drsBlend = 0;
    this.drsRequested = false;
    this.drsQueue = null;
    this.drsArmedZone = null;
    this.lastDrsZoneId = null;
    this.telemetry.drsAvailable = this.telemetry.drsQueued = this.telemetry.drsZone = false;
    if (wasOpen) this.onEvent?.({ type: 'CHANGED_DRS_OPEN', open: false });
  }

  private updateDrs(inp: VehicleInputs, dt: number): void {
    const fitted = this.drsFitted && !this.pitwallAeroLocked;`],
      ['    if (inp.drs && !this.prevInputs.drs) {', '    if (inp.drs && !this.prevInputs.drs && !this.pitwallAeroLocked) {'],
      ['        if (d > 0 && d < 0.05 && this.drsFitted) {', '        if (d > 0 && d < 0.05 && fitted) {'],
      ['    if (!this.drsFitted) inZone = armed = false;', '    if (!fitted) inZone = armed = false;'],
      ['      const target = this.drsFitted && this.lapLengthM > 0 ? lapWindowFor',
       '      const target = fitted && this.lapLengthM > 0 ? lapWindowFor'],
    ]),
    simulator: source => edit(source, [
      ['raceEvent?: { race: Partial<RaceSetup>', 'raceEvent?: RaceSessionInfo & { code?: string; mode?: "solo" | "multiplayer" | "drill"; managedSolo?: boolean; race: Partial<RaceSetup>'],
      ["  onRestart?: () => void;", "  onRestart?: () => void;\n  pitwallLobby?: (setup: RaceLobbySetup) => React.ReactNode;"],
      ["onSelectTrack, onRestart, raceEvent }) => {", "onSelectTrack, onRestart, raceEvent, pitwallLobby }) => {"],
      ["  const closeSettings = useCallback(() => setSettingsOpen(null), []);", `  const closeSettings = useCallback(() => setSettingsOpen(null), []);
  const [pitwallLobbySlot, setPitwallLobbySlot] = useState<HTMLDivElement | null>(null);`],
      ['import { startAiRace, type RaceSetup } from "@/lib/sim/race-setup";', `import { startAiRace, type RaceSetup } from "@/lib/sim/race-setup";
import { drill, hasAiWeekendHandoff } from "@pitwall/drill";
import { raceView } from "@pitwall/broadcast";
import { normalizeRaceCar } from "@pitwall/spec-car";
import { hasTimedHandoff, timedSession, type RaceLobbySetup, type RaceSessionInfo } from "@pitwall/race-room";`],
      ['const [carId, setCarId] = useState<CarId>(loadCarChoice);',
       'const [carId, setCarId] = useState<CarId>(() => raceEvent ? normalizeRaceCar(raceEvent.vehicle) : loadCarChoice());'],
      ['    (next: CarId) => {\n      if (session?.race.kind === "mp") return;',
       '    (next: CarId) => {\n      if (raceEvent || session?.race.kind === "mp") return;'],
      ['    [session, changeCar, showMpCarNotice]\n  );', '    [session, changeCar, showMpCarNotice, raceEvent]\n  );'],
      ['      const target = raceCarFor(switchTo, scheduled);',
       '      const target = raceEvent ? carById(normalizeRaceCar(raceEvent.vehicle)) : raceCarFor(switchTo, scheduled);'],
      ['      changeCar(target.id);\n      showMpCarNotice', '      changeCar(target.id, { remember: !raceEvent });\n      showMpCarNotice'],
      ['    [changeCar, showMpCarNotice]\n  );', '    [changeCar, showMpCarNotice, raceEvent]\n  );'],
      ['\n      if (switchTo) changeCar(raceCarFor(switchTo, mp.inScheduledRace).id);',
       '\n      if (mp.inPitwallRace && raceEvent) changeCar(normalizeRaceCar(raceEvent.vehicle), { remember: false });\n      else if (switchTo) changeCar(raceCarFor(switchTo, mp.inScheduledRace).id);'],
      ["    if (!raceEvent) savePlayerSettings(settings);\n  }, [settingsHydrated, settings, raceEvent]);", `    if (!raceEvent) savePlayerSettings(settings);
    else if (raceEvent.mode === "multiplayer" && phase === "title" && settingsOpen?.from === "title") {
      // Save the driver's preferences, leaving the local practice defaults and the published race preset intact.
      const personal = loadPlayerSettings();
      savePlayerSettings({ ...settings, race: personal.race, aiSkill: personal.aiSkill, conditions: personal.conditions,
        timeOfDayChosen: personal.timeOfDayChosen });
    }
  }, [settingsHydrated, settings, raceEvent, phase, settingsOpen]);`],
      ["      <OverheadNameplates overlayRef={nameplatesRef} />", `      {pitwallLobby?.({ settings, slot: pitwallLobbySlot, openSettings: target => {
        if (phase !== "title" || settingsOpen || hudEditing) return;
        if (target === "assists") openSettings("title", "driving", "assists");
        else openSettings("title", "controls", target);
      }, unlockAudio: () => session?.unlockAudio() })}
      <OverheadNameplates overlayRef={nameplatesRef} />`],
      ['  const handleLoadingDone = useCallback(() => setLoadingVisible(false), []);', `  const handleLoadingDone = useCallback(() => setLoadingVisible(false), []);
  useEffect(() => {
    if (!session || !assetsReady || phaseRef.current !== "loading" || !raceEvent?.code) return;
    if (raceEvent.mode === "multiplayer" ? !hasTimedHandoff(raceEvent.code, raceEvent) :
        !hasAiWeekendHandoff(raceEvent.code, raceEvent.sessionType === "race" ? "race" : raceEvent.segment)) return;
    const snapshot = session.getSnapshot();
    if (!snapshot.assetsReady || snapshot.gpuLost) return;
    // The matching, server-admitted next room can open once its real assets are ready.
    // Leave audio for the driver's explicit Ready gesture.
    setPhase("title");
    setLoadingVisible(false);
  }, [session, assetsReady, raceEvent, setPhase]);`],
      ['  /**\n   * The multiplayer race ends here: the host aborted it', `  useEffect(() => {
    if (raceView.enabled && session && assetsReady) setPhase("driving");
  }, [session, assetsReady, setPhase]);
  useEffect(() => {
    if ((raceEvent?.mode !== "drill" && !(raceEvent?.mode === "solo" && raceEvent.managedSolo)) || !session) return;
    drill.start = () => {
      if (!session.getSnapshot().assetsReady) return false;
      drill.prepared = true;
      if (drill.room?.raceId) {
        const rows = drill.room.drivers.filter(driver => driver.grid !== null).slice().sort((a,b) => a.grid! - b.grid!);
        const seats = rows.map(row => Number(row.id.slice(3)));
        if (!seats.length || seats.length > 24 || new Set(seats).size !== seats.length ||
            seats.some(i => !Number.isInteger(i) || i < 1 || i > 24)) return false;
        const pilot = Boolean(drill.room.managedSolo && rows.some(row => row.id === "ai_1" && row.pilot));
        const readyField = session.takePitwallDrill(seats, pilot);
        readyField.pitwallSetDriverEntries(rows, pilot);
        startSession({ kind: "ai", field: readyField });
        readyField.pitwallPitStopRequirement = raceEvent.race.pitStops ?? 0;
        startAiRace(readyField, settingsRef.current.race, pilot ? settingsRef.current.profile : null, true, !pilot || settingsRef.current.autoGearbox);
        readyField.pitwallLabel();
        session.setCameraOverride(pilot ? null : "tv_side");
        drill.sample = () => readyField.pitwallSample();
        drill.cockpit = () => drill.viewedDriverId ? readyField.pitwallCockpit(drill.viewedDriverId) : null;
        drill.poses = (id, now) => readyField.pitwallPoses(id, now, trackId);
      }
      return true;
    };
    return () => { drill.start = null; drill.sample = null; drill.cockpit = null; drill.poses = null; drill.prepared = false; };
  }, [raceEvent, session, startSession, trackId]);

  /**
   * The multiplayer race ends here: the host aborted it`],
      ['      const profile = settingsRef.current.profile;\n      const race = new MultiplayerRace', `      const own = mp.inPitwallRace ? roster.find(p => p.peerId === mp.localPeerId) : undefined;
      const profile = own ? { name: own.name, code: own.code, color: own.color } : settingsRef.current.profile;
      const race = new MultiplayerRace`],
      ['      race.onFinish = (finish) => mp.sendRaceFinish(finish);',
       '      if (!mp.inPitwallRace || !timedSession(raceEvent)) race.onFinish = (finish) => mp.sendRaceFinish(finish);'],
      ['        race.lapClock.reset(physics.sMeters);\n        if (rolling) race.startRollingFormation(physics.vxMs);', `        const timed = mp.inPitwallRace && timedSession(raceEvent);
        const pit = timed ? track.pitLane : null;
        const staging = mp.pitwallRoom?.raceId === start.id ? mp.pitwallRoom.timedStaging : null;
        const box = pit && (staging === "pit" || (staging !== "grid" && start.grid.length <= pit.boxes.length))
          ? pit.boxes[race.gridSlot] : null;
        if (box && pit) {
          const exit = pit.pointAt(box.laneM);
          physics.restorePose?.({ x: box.x, z: box.z, yawRad: Math.atan2(exit.tx, exit.tz), speedMs: 0,
            s: pit.trackSAt(box.laneM), lapCount: 0, outLap: true, pitLane: true });
        }
        race.lapClock.reset(physics.sMeters);
        if (rolling && !timed) race.startRollingFormation(physics.vxMs);`],
      ['    [session, track, changeCar, startSession, applyWeekRules, getTrackEnv]',
       '    [session, track, changeCar, startSession, applyWeekRules, getTrackEnv, raceEvent]'],
      ['      if (mp.inScheduledRace) applyWeekRules();','      if (mp.inScheduledRace && !mp.inPitwallRace) applyWeekRules();'],
      ['      if (mp.inScheduledRace && start.grid.length <= 1) {','      if (mp.inScheduledRace && !mp.inPitwallRace && start.grid.length <= 1) {'],
      ['        <TitleMenu\n', '        <TitleMenu\n          pitwallLeague={raceEvent?.mode === "multiplayer" || raceEvent?.mode === "drill"}\n          pitwallDrill={raceEvent?.mode === "drill"}\n          pitwallLobbySlot={pitwallLobby ? setPitwallLobbySlot : undefined}\n'],
      ['  return (\n    <div\n      className="relative h-screen w-screen', `  if (raceView.enabled) return (
    <div className="broadcast-scene" data-view-ready={assetsReady && !gpuNoticeKind}>
      <div ref={containerRef} className="broadcast-canvas" />
      {gpuNoticeKind && <span className="broadcast-load" role="status">此设备暂时无法渲染 3D，计时塔仍可使用。</span>}
      {!assetsReady && !gpuNoticeKind && <span className="broadcast-load" role="status">赛道画面载入中</span>}
    </div>
  );
  return (
    <div
      className="relative h-screen w-screen`],
      ['      {phase === "driving" || hudEditing ? (\n        <F1TelemetryHud',
       '      {(phase === "driving" || hudEditing) && raceEvent?.mode !== "drill" ? (\n        <F1TelemetryHud'],
      ['          telemetrySource={telemetrySource}\n          hudEditor={',
       '          telemetrySource={telemetrySource}\n          pitwallTimedSession={Boolean(raceEvent?.mode === "multiplayer" && timedSession(raceEvent))}\n          hudEditor={'],
    ]),
    results: source => edit(source, [
      ['  /** Marks the lap under way invalid', `  private pitwallEpoch = 0;
  pitwallWarmupPosition(s: number): void {
    this.prevS = s;
  }
  pitwallNeutral(s: number): void {
    this.prevS = s;
    this.invalidateCurrentLap();
  }
  pitwallAlign(s: number, epoch: number): void {
    if (this.pitwallEpoch === epoch) return;
    this.pitwallEpoch = epoch;
    const L = this.lapLengthM;
    this.distM = this.lapsDone * L + (s > L * .8 ? s - L : s);
    this.pitwallNeutral(s);
  }

  /** Marks the lap under way invalid`],
      ['  private frameAt(hostNowMs: number): MultiplayerRaceFrame {', `  private pitwallLaunchAt: number | null = null;
  private pitwallWarmedUp = false;
  pitwallWarmupPosition(s: number): void {
    this.pitwallWarmedUp = true;
    this.lapClock.pitwallWarmupPosition(s);
  }
  pitwallSetLaunchClock(hostOut: number, s: number): void {
    if (this.pitwallLaunchAt !== null) return;
    this.pitwallLaunchAt = hostOut;
    // A warmup retains the same car, tyres and gear. Only the empty official lap clock starts here.
    if (this.pitwallWarmedUp) this.lapClock.reset(s);
  }
  private frameAt(hostNowMs: number): MultiplayerRaceFrame {
    if (this.pitwallLaunchAt !== null) return { phase: "racing", lightsOn: 0, countdownS: 0,
      raceTimeS: Math.max(0, (hostNowMs - this.pitwallLaunchAt) / 1000) };`],
      ['        dnf: row.dnf,\n        dnfReason:', '        dq: row.dq,\n        dnf: row.dnf,\n        dnfReason:'],
      ['    const field = this.resolveFieldCodes([me, ...remote]);', `    const decisions = new Map(this.official?.rows.map(row => [row.peer, row]));
    const field = this.resolveFieldCodes([me, ...remote].map(driver => {
      const decision = decisions.get(driver.id);
      return decision?.dq ? { ...driver, dq: true, finishTimeS: null, dnf: false }
        : decision ? { ...driver, penaltyS: Math.max(driver.penaltyS ?? 0, decision.penaltyS) } : driver;
    }));`],
      ['        retired: r.dnf || undefined,\n        dnfReason: r.dnfReason,', '        retired: r.dnf || undefined,\n        dq: r.dq,\n        dnfReason: r.dnfReason,'],
      ['phase: frame.phase === "racing" ? (playerFinished ? "finished" : "racing") : "lights",',
       'phase: frame.phase === "racing" ? (playerFinished || official?.final ? "finished" : "racing") : "lights",'],
    ]),
    wire: source => edit(source, [
      ['export interface PeerRaceProgress {',
       'export interface PeerRaceProgress {\n  /** An invalid-lap hint can exclude a legacy timed-session lap. */\n  invalid?: boolean;\n  pitWork?: boolean;\n  /** Advisory native simulator state, not steward proof on its own. */\n  damageRisk?: number;\n  repairWork?: boolean;'],
      ['    best: finite(r.best, 0, 1e7),\n    last: finite(r.last, 0, 1e7),',
       '    best: finite(r.best, 0, 1e7),\n    last: finite(r.last, 0, 1e7),\n    ...(r.invalid === true && { invalid: true }),\n    ...(typeof r.pitWork === "boolean" && { pitWork: r.pitWork }),\n    ...(finite(r.damageRisk, 0, 1) !== null && { damageRisk: r.damageRisk as number }),\n    ...(typeof r.repairWork === "boolean" && { repairWork: r.repairWork }),'],
      ['  bestLapMs: number | null;\n  dnf: boolean;\n  /** Place on the grid', '  bestLapMs: number | null;\n  dnf: boolean;\n  dq?: boolean;\n  /** Place on the grid'],
      ['    dnf: r.dnf === true,\n    grid,', '    dnf: r.dnf === true,\n    ...(r.dq === true && { dq: true }),\n    grid,'],
    ]),
    telemetryHud: source => edit(source, [
      ['<div className="flex flex-col items-center gap-2" style={anchor(scale, "top center")}>',
       '<div className="flex flex-col items-center gap-2" style={anchor(phone ? Math.min(scale, 1) : scale, "top center")}>'],
      ['interface F1TelemetryHudProps extends MultiplayerPanelProps {',
       'interface F1TelemetryHudProps extends MultiplayerPanelProps {\n  pitwallTimedSession?: boolean;'],
      ['  const telemetry = telemetrySource ? liveTelemetry : props.telemetry;', `  const publishedTelemetry = telemetrySource ? liveTelemetry : props.telemetry;
  // Keep the ordinary wheel, tyre and sector widgets but hide race-distance scoring in timed official sessions.
  const telemetry = props.pitwallTimedSession && publishedTelemetry.race
    ? { ...publishedTelemetry, race: undefined } : publishedTelemetry;`],
      ["            vsc={race.vsc}", "            vsc={race.stewardsVsc ? undefined : race.vsc}"],
    ]),
    grandPrix: source => edit(source, [
      ['standings.slice(0, 20).map((e, i) => {', 'standings.slice(0, 24).map((e, i) => {'],
    ]),
    cars: source => edit(source, [
      ["export const CarBrowser: React.FC<{", `export const CarBrowser: React.FC<{
  offerDre?: boolean;`],
      ["}> = ({ carId, onChangeCar, selectedLivery", "}> = ({ offerDre, carId, onChangeCar, selectedLivery"],
      ['      items={CARS}', '      items={offerDre ? [...CARS, dreEntry] : CARS}'],
      ['const byName = ', `// The optional catalogue item never enters the LC vehicle registry or network protocol.
const dreEntry = { id:"dre26", title:"DRe26", classId:"f1", sub:"电动 · 四电机 · 80 kW · Hoosier R20", badge:"FSAE", year:2026, quality:"own", credit:{author:"DRe26"} } as CarDefinition;
const dreImage = (padding:string) => <img src="/drive/dre26/thumb.png" alt="" className={"size-full object-contain " + padding} />;
const byName = `],
      ['        media: <CarThumb car={c}', '        media: c === dreEntry ? dreImage("p-2.5 pt-9") : <CarThumb car={c}'],
      ['        const own = carTakesPhysicsSwitch(c.id)', `        if(c === dreEntry) return <>
          <span className="relative -mx-1 -mt-1 block aspect-video overflow-hidden rounded-lc-tile bg-lc-well">{dreImage("p-2")}</span>
          <h3 className="lc-h3 m-0">DRe26</h3>
          <p className="lc-body m-0">2026 · 电动方程式 · 单人计时</p>
          <span className="flex flex-wrap gap-1.5"><CarClassTag car={c}/><CarQualityBadge car={c} size="sm"/></span>
          <p className="lc-body">四电机 · 60 / 70 / 80 kW 可调<br/>Hoosier R20 · 干地模拟<br/>轴距 1,530 mm · 轮距 1,200 mm</p>
          <span className="text-lc-fog">选用后在「赛道」中可选雪邦、斯帕或骆岗公园。</span>
          <small>车辆美术资源 · All Rights Reserved</small>
        </>;
        const own = carTakesPhysicsSwitch(c.id)`],
    ]),
    menu: source => edit(source, [
      ['  const vehicle = carById(props.carId);', `  const [dreSelected, setDreSelected] = useState(() => new URLSearchParams(location.search).get("car")==="dre26");
  const offerDre = document.documentElement.hasAttribute("data-dre26") &&
    !new URLSearchParams(location.search).has("event") && !props.pitwallLeague && !props.lobby &&
    !props.raceRunning && !props.telemetry.race?.multiplayer && !returnToRef.current;
  const dreActive = dreSelected && offerDre;
  const startDre = () => location.assign("/drive/dre26/?track=" + encodeURIComponent(trackId));
  const vehicle = carById(props.carId);`],
      ['                      carId={props.carId}', `                      offerDre={offerDre}
                      carId={dreActive ? "dre26" : props.carId}`],
      ['                        props.onChangeCar(id);',`                        if (offerDre && id === "dre26") {
                          setDreSelected(true);
                          closePanel();
                          return;
                        }
                        setDreSelected(false);
                        props.onChangeCar(id);`],
      ['carLocked ? t("carLocked", { car: vehicle.title }) : vehicle.title', 'dreActive ? "DRe26" : carLocked ? t("carLocked", { car: vehicle.title }) : vehicle.title'],
      ['<span className="line-clamp-2 text-end">{vehicle.title}</span>', '<span className="line-clamp-2 text-end">{dreActive ? "DRe26" : vehicle.title}</span>'],
      ['      data-title-menu=""', '      data-title-menu=""\n      style={dreActive ? {background:panel ? "#101218" : "url(/drive/dre26/thumb.png) center 53% / min(52vw,850px) auto no-repeat, radial-gradient(ellipse at 50% 56%,#384052,#0a0d14 68%)"} : undefined}'],
      ['<dt className="lc-hint">{tn("assists")}</dt>', `{dreActive ? <>
                  <dt className="lc-hint">动力</dt><dd className="m-0 text-end">四电机 · 60–80 kW</dd>
                  <dt className="lc-hint">轮胎</dt><dd className="m-0 text-end">Hoosier R20</dd>
                  <dt className="lc-hint">高速避障</dt><dd className="m-0 text-end"><a href="/drive/dre26/?track=luogang" className="underline">骆岗公园 2023 ↗</a></dd>
                </> : <><dt className="lc-hint">{tn("assists")}</dt>`],
      ['                </dd>\n              </dl>\n            </Sheet>', '                </dd></>}\n              </dl>\n            </Sheet>'],
      ['{livery ? (','{livery && !dreActive ? ('],
      ['export interface TitleMenuProps extends PauseMenuProps {', 'export interface TitleMenuProps extends PauseMenuProps {\n  pitwallLeague?: boolean;\n  pitwallDrill?: boolean;\n  pitwallLobbySlot?: (element: HTMLDivElement | null) => void;'],
      ['      data-title-menu=""', '      data-title-menu=""\n      data-pitwall-race-lobby={props.pitwallLobbySlot ? "" : undefined}'],
      ['        {panel ? (\n          /* Panel view: slim rail', `        {props.pitwallLobbySlot && !panel ? (
          <div className="league-title-layout"><div className="league-title-slot" ref={props.pitwallLobbySlot} /></div>
        ) : panel ? (
          /* Panel view: slim rail`],
      ['            <ShellPrompts prompts={prompts} phonePrompts={phonePrompts} />',
       '            {(!props.pitwallLobbySlot || panel) && <ShellPrompts prompts={prompts} phonePrompts={phonePrompts} />}'],
      ['  const panelItems = items.filter((i) => i.panel);', `  const focusLeague = () => document.querySelector<HTMLElement>(".league-lobby input, .league-lobby button:not(:disabled)")?.focus();
  if (dreActive) {
    const unsupported = new Set(["race", "garage", "conditions", "leaderboard"]);
    items.splice(0, items.length, ...items.filter(item => !unsupported.has(item.id)));
    const drive = items.find(item => item.id === "drive")!;
    Object.assign(drive,{detail:"DRe26 · 四电机 · 60–80 kW · 单人计时",run:startDre});
  }
  if (props.pitwallLeague) {
    const unavailable = new Set(["race", "circuit", "car", "garage", "conditions", "leaderboard"]);
    items.splice(0, items.length, ...items.filter(item => !unavailable.has(item.id)));
    const primary = items.find(item => item.id === "drive")!;
    Object.assign(primary, { label: props.pitwallDrill ? "全 AI 观赛" : "正赛候场",
      detail: props.pitwallDrill ? "启用演练观赛窗口" : "设置车手名与准备状态", run: focusLeague });
  }
  const panelItems = items.filter((i) => i.panel);`],
      ['    onStart: raceOpen ? onRaceAi : panel ? undefined : onDrive,',
       '    onStart: raceOpen ? onRaceAi : panel ? undefined : props.pitwallLeague ? focusLeague : dreActive ? startDre : onDrive,'],
    ]),
    types: source => edit(source, [
      ["export interface RaceStatus {", "export interface RaceStatus {\n  stewardsRed?: boolean;\n  stewardsVsc?: boolean;"],
    ]),
    vsc: source => edit(source, [
      ["export interface VscUpdateInput {", `/** The original VSC Delta step, shared by offline and server-managed races. */
export function advanceVscDelta(deltaS: number, dt: number, playerSpeedMs: number, referenceSpeedMs: number): number {
  return Math.max(-10, Math.min(15, deltaS + (1 - playerSpeedMs / referenceSpeedMs) * dt));
}

export interface VscUpdateInput {`],
      ["      this.deltaS = Math.max(-10, Math.min(15, this.deltaS + (1 - playerV / vRef) * inp.dt));",
       "      this.deltaS = advanceVscDelta(this.deltaS, inp.dt, playerV, vRef);"],
      ["  public status(): VscStatus | undefined {", `  /** Let Race Control own the phase; retain all native AI pace and aid behavior. */
  public setManagedPhase(phase: VscPhase, raceTimeS: number): void {
    if (phase === this._phase) return;
    if (phase === 'none') { this.reset(); return; }
    if (!this.active) this.deploy(raceTimeS);
    this._phase = phase;
  }

  public status(): VscStatus | undefined {`],
    ]),
    vscFeed: source => edit(source, [
      ['  vsc?: RaceStatus["vsc"];', '  vsc?: RaceStatus["vsc"];\n  quietVsc?: boolean;'],
      ['}> = ({ messages, yellow, doubleYellow, blueFlag, blueFlagWarn, vsc }) => {',
       '}> = ({ messages, yellow, doubleYellow, blueFlag, blueFlagWarn, vsc, quietVsc }) => {'],
      ['          role={danger ? "alert" : "status"}', '          role={quietVsc ? undefined : danger ? "alert" : "status"}'],
      ['        role={danger ? "alert" : "status"}', '        role={quietVsc ? undefined : danger ? "alert" : "status"}'],
    ]),
    ai: source => edit(source, [
      ["import * as THREE from 'three';", `import * as THREE from 'three';
import type { drill } from "@pitwall/drill";
import { managedDamageRisk } from "@pitwall/race-room";
${placeRecoveredCar.toString()}
import type { NetworkVehiclePacket } from "@/lib/net/wire";

// The same pure cap used by the direct no-pass fixture. Inline it in the pinned port to avoid another runtime alias.
const pitwallVscPaceCap: (gapM: number, followerMs: number, aheadMs: number, aheadLongG?: number) => number = ${pitwallVscPaceCap.toString()};
;
const pitwallNeutralFallback: (optimalKmh: number, mode?: "red" | "vsc") => number = ${managedNeutralPaceMs.toString()};
const pitwallAi60Speed: (profile: { lengthM: number; samples: number; kmh: number[] }, distanceM: number) => number = ${ai60PaceMs.toString()};
const pitwallAiDeltaPace: (reference: number, deltaS: number | null | undefined) => number = ${aiDeltaPaceMs.toString()};
const pitwallAi60Profiles: Record<string, Record<string, { lengthM: number; samples: number; kmh: number[] }>> = ${JSON.stringify(referenceForClient)};
function pitwallNeutralReference(track: BuiltTrackData, vehicleId: string | undefined, distanceM: number,
    optimalKmh: number, mode: "red" | "vsc" = "vsc") {
  const id = vehicleId ?? "lc26";
  const profile = pitwallAi60Profiles[track.id ?? ""]?.[id];
  return profile && Math.abs(profile.lengthM - track.totalLengthM) < .01 && Number.isFinite(distanceM)
    ? pitwallAi60Speed(profile, distanceM) : pitwallNeutralFallback(optimalKmh, mode);
}

type PitwallGridTarget = { s: number; x: number; z: number; yawRad: number; progress: number };
type PitwallGridCar = SimulatorCar & {
  pitwallDriveRestartGrid?(x: number, z: number, yawRad: number, speedMs: number): void;
  pitwallReleaseRestartGrid?(): void;
};
type PitwallGridRun = { target: PitwallGridTarget; pace: number; distance: number; segment: number;
  points: Array<{ x: number; z: number; yaw: number; at: number }> };

function pitwallNose(sim: SimulatorCar): [number, number] {
  const q = sim.worldQuaternion;
  const x = 2 * (q.x * q.z + q.w * q.y), z = 1 - 2 * (q.x * q.x + q.y * q.y);
  const length = Math.hypot(x, z);
  return length > 1e-6 ? [x / length, z / length] : [0, 0];
}

function pitwallGridPath(sim: SimulatorCar, target: PitwallGridTarget): PitwallGridRun {
  const [fx, fz] = pitwallNose(sim);
  const { x: x0, z: z0 } = sim.worldPosition;
  const { x: x3, z: z3, yawRad } = target;
  const tangent = Math.max(.1, Math.hypot(x3 - x0, z3 - z0) / 3);
  const x1 = x0 + fx * tangent, z1 = z0 + fz * tangent;
  const x2 = x3 - Math.sin(yawRad) * tangent, z2 = z3 - Math.cos(yawRad) * tangent;
  const points: PitwallGridRun["points"] = [];
  let at = 0, lastX = x0, lastZ = z0;
  for (let i = 0; i <= 64; i++) {
    const u = i / 64, v = 1 - u;
    const x = v ** 3 * x0 + 3 * v * v * u * x1 + 3 * v * u * u * x2 + u ** 3 * x3;
    const z = v ** 3 * z0 + 3 * v * v * u * z1 + 3 * v * u * u * z2 + u ** 3 * z3;
    const dx = v * v * (x1 - x0) + 2 * v * u * (x2 - x1) + u * u * (x3 - x2);
    const dz = v * v * (z1 - z0) + 2 * v * u * (z2 - z1) + u * u * (z3 - z2);
    at += Math.hypot(x - lastX, z - lastZ);
    points.push({ x, z, yaw: Math.atan2(dx, dz), at });
    lastX = x; lastZ = z;
  }
  return { target, pace: Math.max(0, sim.vxMs), distance: 0, segment: 0, points };
}`],
      ['  defPace: number;', '  defPace: number;\n  pitwallSkill?: number;\n  pitwallSkillModifiers?: AiSkillModifiers;\n  pitwallSeat?: string;\n  pitwallGrid?: number;'],
      ['  private assignGrid(): void {', `  private assignGrid(): void {
    if (this.pitwallManaged && this.cars.every(car => car.pitwallSkill !== undefined)) {
      this.cars.forEach((car, i) => { car.gridSlot = car.pitwallGrid ?? i; });
      this.qualiResults = null;
      return;
    }`],
      ['      car.ai.aiSkill = this.skillLevel;\n      car.basePace = Math.min(1.035, (1 - (1 - car.defPace) * this.mods.spread) * this.mods.paceMult * this.tuning.params.pace);',
       '      const modifiers = car.pitwallSkillModifiers ?? this.mods;\n      car.ai.aiSkill = car.pitwallSkill ?? this.skillLevel;\n      car.basePace = Math.min(1.035, (1 - (1 - car.defPace) * modifiers.spread) * modifiers.paceMult * this.tuning.params.pace);'],
      ['    const m = this.mods;\n    car.pace = car.basePace', '    const m = car.pitwallSkillModifiers ?? this.mods;\n    car.pace = car.basePace'],
      ['    const m = this.mods;\n    const learner = car.learner;', '    const m = car.pitwallSkillModifiers ?? this.mods;\n    const learner = car.learner;'],
      ['    const reach =\n      this.started && car.clock.lapsDone === 0 ? (weather < 0.92 ? 0 : 0.45 * this.mods.gripReach) : this.mods.gripReach;',
       '    const skillReach = (car.pitwallSkillModifiers ?? this.mods).gripReach;\n    const reach = this.started && car.clock.lapsDone === 0 ? (weather < 0.92 ? 0 : 0.45 * skillReach) : skillReach;'],
      ['aiControlTraits(this.skillLevel, car.rng())', 'aiControlTraits(car.pitwallSkill ?? this.skillLevel, car.rng())'],
      ['launchReactionS(this.skillLevel, car.rng(), car.rng())', 'launchReactionS(car.pitwallSkill ?? this.skillLevel, car.rng(), car.rng())'],
      ['1 - this.skillLevel / 100', '1 - (car.pitwallSkill ?? this.skillLevel) / 100'],
      ['+ this.mods.cautionAdd -', '+ (car.pitwallSkillModifiers ?? this.mods).cautionAdd -'],
      ['* this.mods.defendMult +', '* (car.pitwallSkillModifiers ?? this.mods).defendMult +'],
      ['export class AiOpponentField implements AiRace {', `export class AiOpponentField implements AiRace {
  public pitwallManaged = false;
  public pitwallPitStopRequirement = 0;
  ${aiWarmupMethods}
  public pitwallSetDriverSkills(skills: readonly number[]): void {
    if (!this.pitwallManaged || skills.length !== this.cars.length ||
        skills.some(skill => !Number.isInteger(skill) || skill < 80 || skill > 100)) return;
    this.cars.forEach((car, i) => {
      car.pitwallSkill = skills[i];
      car.pitwallSkillModifiers = aiSkillModifiers(skills[i]);
    });
    this.applySkill();
  }
  public pitwallSetDriverEntries(rows: readonly { id: string; grid: number | null; aiSkill?: number }[], pilot: boolean): void {
    const ai = rows.filter(row => !pilot || row.id !== "ai_1");
    let index = 0;
    for (const car of this.cars) {
      const row = car.isPlayer ? rows.find(row => row.id === "ai_1") : ai[index++];
      if (!row || !row.grid) continue;
      const skill = row.aiSkill ?? 90;
      car.pitwallGrid = row.grid - 1;
      car.pitwallSeat = row.id;
      car.pitwallSkill = skill;
      car.pitwallSkillModifiers = aiSkillModifiers(skill);
    }
    this.applySkill();
  }
  private pitwallDriverId(car: FieldCar): string { return car.pitwallSeat ?? "ai_" + (car.gridSlot + 1); }
  private pitwallSignal: ReturnType<typeof drill.signal> = null;
  private pitwallPitM = new Map<string, { m: number; speed: number }>();
  private pitwallGridM = new Map<string, PitwallGridRun>();
  private pitwallEpoch = 0;
  private pitwallDq = new Set<number>();
  private pitwallPenalty = new Map<number, number>();
  private pitwallVscOrder: FieldCar[] | null = null;
  private pitwallVscEligible(c: FieldCar): boolean {
    if (!c.ai || c.retired || c.finishTimeS !== null || this.offRoad(c) || c.sim.telemetry.pitLane) return false;
    const width = this.track.getSampleAtDistance(c.sim.sMeters).width;
    return Math.abs(c.sim.lateralOffsetM) <= width / 2 + 1 && Math.abs(this.headingErr(c.sim)) < Math.PI / 2 && !this.isHazard(c);
  }
  private pitwallVscFollow(car: FieldCar): number {
    if (!this.pitwallVscOrder || !this.pitwallVscEligible(car)) return Infinity;
    const L = this.track.totalLengthM;
    for (let i = this.pitwallVscOrder.indexOf(car) - 1; i >= 0; i--) {
      const ahead = this.pitwallVscOrder[i];
      const physicalGap = wrapHalf(ahead.sim.sMeters - car.sim.sMeters, L);
      const progressGap = ahead.distM - car.distM;
      if (Math.abs(physicalGap - progressGap) > 5 || Math.abs(physicalGap) > 90 || !this.pitwallVscEligible(ahead)) continue;
      return pitwallVscPaceCap(physicalGap, car.sim.vxMs, ahead.sim.vxMs, ahead.sim.telemetry.longitudinalG);
    }
    return Infinity;
  }
  public pitwallPitBoxes() {
    return this.cars.map(c => ({ grid: c.gridSlot + 1, index: c.pitBox }));
  }
  public pitwallLabel(): void {
    for (const c of this.cars) {
      const suffix = this.pitwallDriverId(c).slice(3).padStart(2, "0");
      c.label = c.peer.driverCode = c.isPlayer ? "YOU" : "A" + suffix;
      c.peer.pitwallPaintKey = c.label;
      c.displayName = c.peer.name = c.isPlayer ? "自己驾驶" : "AI " + suffix;
    }
  }
  public pitwallSync(s: typeof this.pitwallSignal): void {
    const vscStarted = this.pitwallManaged && !!s?.vsc && !this.pitwallSignal?.vsc;
    this.pitwallSignal = s;
    this.vsc.setManagedPhase(s?.vsc?.phase ?? "none", this.raceTimeS);
    if (vscStarted) this.pitwallVscOrder = this.cars.filter(c => this.pitwallVscEligible(c)).sort((a, b) => b.distM - a.distM);
    else if (!s?.vsc) this.pitwallVscOrder = null;
    if (!s) return;
    for (const d of s.drivers) {
      if (!d.grid) continue;
      const slot = d.grid - 1;
      this.pitwallPenalty.set(slot, d.penaltyS);
      const c = this.cars.find(car => car.gridSlot === slot);
      if (c) {
        c.sim.pitwallNoRecovery = true;
        if (d.autoReset && s.pitPenaltyGreen && !s.warmup && !c.pitRun && !c.retired && !c.removed &&
            c.finishTimeS === null && !s.pitPenalties?.some(p => p.driver === d.id && p.crewBlocked) &&
            placeRecoveredCar(d, s.hostMs, c.sim, c.clock, this.pitLane, slot, this.track.totalLengthM)) {
          c.prevS = c.sim.sMeters;
          c.stuckS = 0;
          if (!c.isPlayer && c.ai && this.pitLane) {
            const box = this.pitLane.boxes[slot];
            c.pitWant = null;
            c.pitRun = new AiPitRun(this.pitLane, box, { x: box.x, z: box.z, speedMs: 0 },
              { compound: c.sim.tireCompound, repairS: c.damage.pristine ? 0 : repairS(c.damage.overall, 0) }, c.rng);
            c.pitRun.laneM = box.laneM;
            c.pitRun.pitwallRecovery = true;
          }
          this.syncPeer(c);
        }
        const sim = c.sim as PitwallGridCar & { pitwallSetVsc?(active: boolean): void; pitwallSetAeroLocked?(active: boolean): void };
        const sc = s.safetyCar;
        const scHold = Boolean(sc && !sc.drivers?.find(row => row.id === d.id)?.cleared);
        sim.pitwallSetVsc?.(s.vsc !== null || s.red || scHold);
        sim.pitwallSetAeroLocked?.(!!s.warmup || s.vsc !== null || s.neutral || scHold);
      }
      if (d.dq) this.pitwallDq.add(slot);
      if (c && (d.dq || d.retired) && !c.retired) { c.retired = true; c.retiredAtS = this.raceTimeS; c.control?.retire(); }
    }
  }
  public pitwallPoses(raceId: string, timestampMs: number, trackId: string): NetworkVehiclePacket[] {
    const v = new THREE.Vector3(0, 0, 0);
    return this.cars.map(c => {
      const sim = c.sim, id = this.pitwallDriverId(c), tq = sim.telemetry, p = sim.worldPosition, q = sim.worldQuaternion;
      // The native body/rig faces +Z. Keep physical world velocity and local signed forward speed aligned.
      const velocity = sim.worldVelocity ?? v.set(sim.vyMs, 0, sim.vxMs).applyQuaternion(q);
      return { peerId: id, name: c.displayName ?? c.label, driverCode: c.label, teamColorHex: c.teamColorHex, trackId, vehicle: sim.vehicleId,
        timestampMs, pos: [p.x, p.y, p.z], quat: [q.x, q.y, q.z, q.w],
        linVel: [velocity.x, velocity.y, velocity.z],
        angVel: [0, sim.yawRateRadS, 0], steerAngle: steerAngleOf(sim.steerAngleNorm),
        wheelRPMs: c.peer.wheelRPMs, speedKmh: Math.abs(sim.vxMs * 3.6), trackS: sim.sMeters,
        throttle: tq.throttle, brake: tq.brake,
        race: { id: raceId, dist: c.distM, fin: c.finishTimeS, best: c.bestLapMs, cmp: sim.tireCompound } };
    });
  }
  private pitwallGridStep(sim: PitwallGridCar, run: PitwallGridRun, dt: number, leaderCap: number): void {
    const { points, target } = run, total = points[points.length - 1].at;
    const distanceToGo = Math.max(0, total - run.distance);
    if (distanceToGo > .003) {
      const want = Math.min(14, leaderCap, Math.sqrt(2 * 4.0 * distanceToGo));
      const speed = run.pace + clamp(want - run.pace, -7.5 * dt, 3.2 * dt);
      run.distance += Math.min(distanceToGo, (run.pace + speed) * .5 * dt);
      run.pace = speed;
    }
    if (total - run.distance <= .003) {
      run.distance = total;
      run.pace = 0;
      sim.pitwallDriveRestartGrid?.(target.x, target.z, target.yawRad, 0);
      return;
    }
    while (run.segment + 1 < points.length - 1 && points[run.segment + 1].at <= run.distance) run.segment++;
    const a = points[run.segment], b = points[run.segment + 1];
    const f = (run.distance - a.at) / Math.max(1e-6, b.at - a.at);
    const yaw = a.yaw + wrapHalf(b.yaw - a.yaw, Math.PI * 2) * f;
    sim.pitwallDriveRestartGrid?.(a.x + (b.x - a.x) * f, a.z + (b.z - a.z) * f, yaw, run.pace);
  }
  private pitwallNeutralStep(dt: number): void {
    const s = this.pitwallSignal;
    const lane = this.pitLane;
    if (!s?.restart || !lane) return;
    const lights = s.restart.stage === "lights", form = s.restart.stage === "formation" || lights;
    const standing = form && s.restart.method === "standing", L = this.track.totalLengthM;
    const tail = form ? s.restart.drivers.reduce((last, row) => row.order != null && row.progress != null
      ? Math.min(last, row.progress) : last, Infinity) : Infinity;
    const convoySpan = Math.min(225, 36 + 8.5 * Math.max(0, s.restart.drivers.length - 1));
    this.lightsOn = lights ? s.restartLights : 0;
    for (const c of this.cars) {
      const sim = c.ai as PitwallGridCar | null;
      if (!sim || c.retired || c.removed || c.finishTimeS !== null) continue;
      const driverId = this.pitwallDriverId(c);
      const status = s.restart.drivers.find(d => d.id === driverId);
      const ahead = form && status?.order && status.order > 1 ? s.restart.drivers.find(d => d.order === status.order! - 1) : null;
      const leadCar = ahead ? this.cars.find(car => this.pitwallDriverId(car) === ahead.id && !car.retired) : null;
      const lead = leadCar?.sim;
      const target = standing ? status?.gridTarget : null;
      let grid = this.pitwallGridM.get(c.id);
      // Assignment can change after a retirement or another red flag. Hand the car back safely before routing it again.
      if (grid && (!target || target.x !== grid.target.x || target.z !== grid.target.z)) {
        sim.pitwallReleaseRestartGrid?.();
        this.pitwallGridM.delete(c.id);
        grid = undefined;
      }
      let pit = this.pitwallPitM.get(c.id);
      const place = sim.telemetry.pitLane;
      const toEntry = wrapHalf(sim.sMeters - lane.entryTrackS(), L);
      if (!form && !pit && (place || (toEntry >= -4 && toEntry <= 20))) {
        const near = place?.laneM ?? lane.nearestLaneM(sim.worldPosition.x, sim.worldPosition.z, lane.leaveM + 20).laneM;
        pit = { m: near, speed: Math.max(0, Math.min(lane.limitKmh / 3.6, sim.vxMs)) };
        this.pitwallPitM.set(c.id, pit);
        c.pitRun = null;
      }
      const pace = s.paceFor?.(driverId);
      const reference = pace?.targetKmh != null ? pace.targetKmh / 3.6
        : pitwallNeutralReference(this.track, sim.vehicleId, sim.sMeters, this.track.getSampleAtDistance(sim.sMeters).optimalSpeedKmh, "red");
      // The pace is an upper bound. The lead car eases off to bring up the back of the line.
      const spread = status?.order === 1 && status.progress != null ? status.progress - tail : 0;
      const convoyShare = form ? 1 - clamp((spread - convoySpan) / 130, 0, .56) : 1;
      let cap = pitwallAiDeltaPace(reference, pace?.deltaS) * convoyShare;
      // Plan the AI return and rolling restart at up to 11 m/s² of braking
      // before corners, within the current Delta and convoy pace.
      if (!standing && !pit && cap > 24) {
        const profile = pitwallAi60Profiles[this.track.id ?? ""]?.[sim.vehicleId ?? "lc26"];
        if (profile && Math.abs(profile.lengthM - L) < .01) {
          let square = cap * cap;
          for (let distance = 15; distance <= 210 && 22 * distance < square; distance += 15) {
            const aheadMs = pitwallAi60Speed(profile, sim.sMeters + distance);
            square = Math.min(square, aheadMs * aheadMs + 22 * distance);
          }
          cap = Math.sqrt(square);
        }
      }
      if (pit) {
        const target = !form ? status?.target ?? lane.limitEndM - 12 - (this.cars.length - 1) * 8 : Infinity;
        const toStop = Math.max(0, target - pit.m);
        // The 80 km/h pit lane is sampled separately from the track Delta. Keep the queue behind the car ahead.
        const leadPit = leadCar ? this.pitwallPitM.get(leadCar.id) : null;
        const pitGap = leadPit ? leadPit.m - pit.m : Infinity;
        const queue = leadPit && pitGap >= -3 && pitGap <= 65
          ? Math.max(0, leadPit.speed + .75 * (pitGap - 9)) : Infinity;
        const desired = Math.min(lane.limitKmh / 3.6, queue, Math.sqrt(2 * 3.0 * toStop));
        pit.speed += clamp(desired - pit.speed, -5 * dt, 3.5 * dt);
        pit.m += Math.min(Math.max(0, pit.speed * dt), toStop);
        const p = lane.pointAt(pit.m);
        // LC26 faces local +Z; the lane tangent follows increasing lane distance.
        const yaw = Math.atan2(p.tx, p.tz);
        sim.driveInPitLane?.(p.x, p.z, yaw, pit.speed, pit.m, 0);
        if (form && pit.m >= lane.rejoinM + 2) {
          sim.leavePitLane?.(p.x, p.z, yaw, pit.speed);
          this.pitwallPitM.delete(c.id);
          c.control?.reset();
        }
      } else {
        const trackRemaining = target ? wrapHalf(target.s - sim.sMeters, L) : Infinity;
        const dx = target ? target.x - sim.worldPosition.x : Infinity, dz = target ? target.z - sim.worldPosition.z : Infinity;
        const gridDistance = Math.hypot(dx, dz);
        // The authority verifies formation and assigns the slot. The actual approach uses the local car and authored line.
        const remaining = target && gridDistance <= 85 && Math.abs(trackRemaining) <= 90
          ? dx * Math.sin(target.yawRad) + dz * Math.cos(target.yawRad) : trackRemaining;
        const onGridApproach = Boolean(target && status?.formed && status.progress != null && status.progress >= L / 2);
        const missedSlot = onGridApproach && remaining < -.3;
        const leadTarget = ahead?.gridTarget;
        const staggered = target && ahead?.gridReady && leadTarget &&
          Math.abs((leadTarget.x - target.x) * Math.cos(target.yawRad) - (leadTarget.z - target.z) * Math.sin(target.yawRad)) > 2.8;
        if (!grid && onGridApproach && target && sim.pitwallDriveRestartGrid &&
            remaining > .15 && remaining <= 56 && trackRemaining >= -3 && trackRemaining <= 68 && gridDistance <= 66) {
          grid = pitwallGridPath(sim, target);
          this.pitwallGridM.set(c.id, grid);
        }
        if (grid) {
          const leaderCap = lead && !staggered ? Math.max(0, lead.vxMs + 1.4 * (wrapHalf(lead.sMeters - sim.sMeters, L) - 5.5)) : Infinity;
          this.pitwallGridStep(sim, grid, dt, leaderCap);
        } else {
          // A parked predecessor in the other column must not block steering into the assigned grid box.
          const canFollowParked = !ahead?.gridReady || (!missedSlot && !staggered);
          const gap = lead && ahead?.formed && status?.formed && canFollowParked ? wrapHalf(lead.sMeters - sim.sMeters, L) : Infinity;
          const queueGap = onGridApproach && remaining >= -.3 && remaining <= 100 ? 5.5 : 8.5;
          const queue = lead && gap >= -8 && gap <= 90 ? Math.max(0, lead.vxMs + .66 * (gap - queueGap)) : Infinity;
          const brakingRange = Math.max(100, Math.max(0, sim.vxMs) ** 2 / 7.6 + 60);
          const approachCap = standing && status?.gridReady ? 0 : Math.min(queue, onGridApproach && !missedSlot && remaining <= brakingRange
            ? Math.min(cap, Math.sqrt(7.6 * Math.max(3, remaining))) : cap);
          sim.aiAutopilot = true;
          sim.aiSpeedCapMs = lights ? 0 : approachCap;
          sim.speedLimiterMs = form ? sim.aiSpeedCapMs : undefined;
          sim.step(dt, EMPTY_AI_INPUTS);
        }
      }
      c.prevS = sim.sMeters;
      c.clock.pitwallNeutral(sim.sMeters);
      this.syncPeer(c);
    }
  }
  public pitwallSample() {
    return { phase: this.phase, lights: this.lightsOn, elapsed: this.raceTimeS,
      cars: this.cars.map(c => ({
        id: this.pitwallDriverId(c), grid: c.gridSlot + 1, dist: c.distM, retired: c.retired, speed: Math.abs(c.sim.vxMs * 3.6),
        pos: c.sim.worldPosition.toArray().map(n => Math.round(n * 100) / 100), s: Math.round(c.sim.sMeters * 10) / 10,
        forward: pitwallNose(c.sim),
        damageRisk: managedDamageRisk(c.damage) ?? 0,
        repairWork: c.isPlayer ? c.sim.telemetry.pit?.phase === "servicing" && c.sim.telemetry.pit.repairS > 0 :
          c.pitRun?.phase === "service" && c.pitRun.order.repairS > 0,
        hazard: c.sim.telemetry.offTrack || c.control?.mode === "spinning",
        aiSkill: c.pitwallSkill, cmp: c.sim.tireCompound, pitWork: c.pitRun?.phase === "service",
        time: c.finishTimeS, laps: c.finishLaps, best: c.bestLapMs,
        basePenalty: this.raceControl.penaltyOf(c.code), limited: c.sim.speedLimiterMs !== undefined,
        vscCapMs: this.vsc.active && Number.isFinite(c.sim.aiSpeedCapMs) ? c.sim.aiSpeedCapMs : null,
      })) };
  }
  public pitwallFocus() {
    return this.cars.reduce<FieldCar | null>((lead, c) =>
      c.removed || c.retired ? lead : !lead || c.distM > lead.distM ? c : lead, null) ?? this.cars[0] ?? null;
  }`],
      ['      for (const c of this.cars) c.pitBox = pitBoxIndex(this.pitLane, c.isPlayer ? 0 : slot++, this.cars.length);',
       '      for (const c of this.cars) c.pitBox = this.pitwallManaged ? c.gridSlot : pitBoxIndex(this.pitLane, c.isPlayer ? 0 : slot++, this.cars.length);'],
      ['    this.raceCount++;', `    if (this.pitwallManaged) this.pitwallEndWarmup();
    this.raceCount++;
    if (this.pitwallManaged) this.pitStopsRequired = this.pitwallPitStopRequirement;`],
      ['      car.pitLaps = car.ai && this.pitLane ? plannedStopLaps(this.raceLaps, this.pitStopsRequired, car.rng) : [];',
       `      // Managed short races can require a stop on every lap before the finish.
      const allEarlyLaps = this.pitwallManaged && this.pitStopsRequired === this.raceLaps - 1;
      car.pitLaps = car.ai && this.pitLane ? (allEarlyLaps
        ? Array.from({ length: this.pitStopsRequired }, (_, i) => i + 1)
        : plannedStopLaps(this.raceLaps, this.pitStopsRequired, car.rng)) : [];`],
      ['        const missed = this.pitLane && car.ai ? this.pitStopsRequired - car.pitStops : 0;',
       `        // The managed drill's server adds missed-stop time from observed service visits.
        const missed = !this.pitwallManaged && this.pitLane && car.ai ? this.pitStopsRequired - car.pitStops : 0;`],
      ['car.pitWant, car.rng);', 'car.pitWant, car.rng, this.pitwallManaged && this.pitStopsRequired > 0);'],
      ['    if (!(dt > 0)) return;\n    this.runPlanJobs();', `    if (!(dt > 0) || (this.pitwallManaged && (!this.pitwallSignal || this.pitwallSignal.hold))) return;
    if (this.pitwallManaged && this.phase === 'lights' && this.pitwallSignal) {
      if (this.pitwallSignal.warmup) {
        this.pitwallWarmupStep(dt, this.pitwallSignal.warmup);
        return;
      }
      const left = this.pitwallSignal.untilGoMs;
      this.lightsOn = left > 0 ? Math.min(5, Math.max(0, Math.ceil((5500 - left) / 1000))) : 0;
      if (left <= 0) { this.pitwallEndWarmup(); this.phase = 'racing'; }
      for (const c of this.cars) this.syncPeer(c);
      return;
    }
    this.runPlanJobs();`],
      ["    this.raceTimeS += dt;\n    this.incidents.length = 0;", `    if (this.pitwallManaged && this.pitwallSignal?.neutral) {
      this.pitwallNeutralStep(dt);
      return;
    }
    if (this.pitwallManaged && this.pitwallSignal?.epoch && this.pitwallSignal.epoch !== this.pitwallEpoch) {
      this.pitwallEpoch = this.pitwallSignal.epoch;
      this.lightsOn = 0;
      for (const c of this.cars) {
        if (this.pitwallGridM.has(c.id)) {
          (c.ai as PitwallGridCar | null)?.pitwallReleaseRestartGrid?.();
          c.control?.reset();
        }
        c.clock.pitwallAlign(c.sim.sMeters, this.pitwallEpoch);
      }
      this.pitwallGridM.clear();
    }
    this.raceTimeS += dt;
    this.incidents.length = 0;`],
      ['    this.recoverStuckCars(dt);', '    if (!this.pitwallManaged) this.recoverStuckCars(dt);'],
      ['      car.pitStops++;', '      if (!run.pitwallRecovery) car.pitStops++;'],
      ['    this.updateVsc(dt);', '    if (!this.pitwallManaged) this.updateVsc(dt);'],
      ['  public yellowLevelAt(s: number, except?: FieldCar): YellowLevel {', `  public yellowLevelAt(s: number, except?: FieldCar): YellowLevel {
    const marshalLevel = this.pitwallManaged ? this.pitwallSignal?.yellowAt?.(s, this.track.totalLengthM) : undefined;
    if (marshalLevel !== undefined) return marshalLevel;`],
      ['      const yellow = yellowFlag > 0 || vscActive;', `      const sc = this.pitwallSignal?.safetyCar;
      const scRow = sc?.drivers?.find(d => d.id === this.pitwallDriverId(car));
      const scHolding = Boolean(sc && !scRow?.cleared && scRow?.state !== "wave-by" && scRow?.state !== "unlap-pass");
      const yellow = yellowFlag > 0 || vscActive || scHolding;
      const marshalLapper = this.pitwallManaged && !yellow
        ? this.pitwallSignal?.blueLapperFor?.(this.pitwallDriverId(car)) ?? null : null;
      const scLimit = scRow?.targetKmh != null && Number.isFinite(scRow.targetKmh) && !scRow.cleared && scRow.state !== "pit"
        ? Math.max(0, scRow.targetKmh / 3.6) : Infinity;
      const vscLimit = vscActive && this.pitwallVscOrder ? this.pitwallVscFollow(car) : Infinity;
      speedCap = Math.min(speedCap, scLimit, vscLimit);
      if (scHolding || (vscActive && this.pitwallVscOrder)) { craft.passTargetId = null; craft.backOffId = null; craft.commitSide = 0; }`],
      ['        if (ds < 0 && ds > -110 && -ds < lapperGap && other.distM > car.distM + 0.5 * L && !other.retired && other.finishTimeS === null) {',
       `        const isLapper = this.pitwallManaged ? marshalLapper === this.pitwallDriverId(other) : other.distM > car.distM + 0.5 * L;
        if (ds < 0 && ds > (this.pitwallManaged ? -185 : -110) && -ds < lapperGap && isLapper && !other.retired && other.finishTimeS === null) {`],
      ['          if (!pilot && !yellow && !coolingDown && room >= passSpacing',
       '          if (!pilot && !yellow && !marshalLapper && !coolingDown && room >= passSpacing'],
      ['      const vscPace = vscActive ? VSC_PACE_SHARE : 1;',
       `      const pace = vscActive && this.pitwallManaged ? this.pitwallSignal?.paceFor?.(this.pitwallDriverId(car)) : null;
      const officialVscRef = vscActive && this.pitwallManaged && this.pitwallSignal?.vsc
        ? pitwallAiDeltaPace(pace?.targetKmh != null ? pace.targetKmh / 3.6
          : pitwallNeutralReference(this.track, car.sim.vehicleId, car.sim.sMeters, sample.optimalSpeedKmh), pace?.deltaS) : null;
      const vscPace = vscActive
        ? officialVscRef === null ? VSC_PACE_SHARE : Math.min(1, officialVscRef * 3.6 / Math.max(1, sample.optimalSpeedKmh))
        : 1;`],
      ['      if (vscActive) speedCap = Math.min(speedCap, vscReferenceSpeedMs(sample.optimalSpeedKmh));',
       `      const ai60VscRef = vscActive && this.pitwallManaged
        ? Math.min(officialVscRef ?? Infinity,
          pitwallNeutralReference(this.track, me.vehicleId, me.sMeters, sample.optimalSpeedKmh))
        : null;
      if (vscActive) speedCap = Math.min(speedCap, ai60VscRef ?? officialVscRef ?? vscReferenceSpeedMs(sample.optimalSpeedKmh));`],
      ['        me.aiSpeedCapMs = speedCap;\n        continue;', '        me.aiSpeedCapMs = Math.min(speedCap, scLimit, vscLimit);\n        continue;'],
      ['      me.aiSpeedCapMs = speedCap;\n      me.aiTopSpeedOpen', '      me.aiSpeedCapMs = Math.min(speedCap, scLimit, vscLimit);\n      me.aiTopSpeedOpen'],
      ['      if (!sim || car.removed) continue;\n      if (car.pitRun || this.turnIntoPits(car))', `      if (!sim || car.removed) continue;
      if (this.pitwallManaged) sim.speedLimiterMs = undefined;
      if (car.pitRun || this.turnIntoPits(car))`],
      ['      dq: (c.isPlayer && this.playerDq) || undefined,\n      dnfReason: c.retiredReason', '      dq: (c.isPlayer && this.playerDq) || this.pitwallDq.has(c.gridSlot) || undefined,\n      dnfReason: c.retiredReason'],
      ['      penaltyS: (c.isPlayer ? this.playerPenaltyS : 0) + this.raceControl.penaltyOf(c.code),',
       '      penaltyS: (c.isPlayer ? this.playerPenaltyS : 0) + this.raceControl.penaltyOf(c.code) + (this.pitwallPenalty.get(c.gridSlot) ?? 0),'],
    ]),
    blade: source => edit(source, [
      ['  if (race.doubleYellow) return { flag: "doubleYellow",', '  if (race.stewardsRed) return { flag: "red", word: "红旗", fill: "bg-lc-crimson" };\n  if (race.doubleYellow) return { flag: "doubleYellow",'],
    ]),
    endurance: source => edit(source, [
      ['  if (race.yellow) return block(', '  if (race.stewardsRed) return block("红旗", "bg-lc-crimson text-lc-void", "warning");\n  if (race.yellow) return block('],
    ]),
    pitwall: source => edit(source, [
      ['  if (race.yellow) return { word:', '  if (race.stewardsRed) return { word: "红旗", plate: "bg-lc-crimson text-lc-void" };\n  if (race.yellow) return { word:'],
    ]),
    racingLine: source => edit(source, [
      ['  if (race.yellow) return { word:', '  if (race.stewardsRed) return { word: "红旗", tone: "bg-lc-crimson text-lc-void", icon: "warning" };\n  if (race.yellow) return { word:'],
    ]),
    f1Like: source => edit(source, [
      ['  if (race.yellow) {', '  if (race.stewardsRed) return <div className="flex h-8 items-center gap-2 bg-lc-crimson px-3 text-lc-void"><Icon name="warning" size="xs" className="size-4" /><span className="lc-disp text-[13px]">红旗</span></div>;\n  if (race.yellow) {'],
    ]),
    blocks: source => edit(source, [
      ['      : race?.vsc\n', '      : race?.stewardsRed ? { text: "红旗", cls: "bg-lc-crimson text-lc-void" }\n      : race?.vsc\n'],
    ]),
    trackside: source => edit(source, [
      ['    } else if (race.yellow) {', '    } else if (race.stewardsRed) {\n      flag = "红旗"; tone = "text-lc-crimson"; rule = "bg-lc-crimson";\n    } else if (race.yellow) {'],
    ]),
  };
}
