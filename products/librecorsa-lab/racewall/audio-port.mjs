/** Race viewer/runner audio. The optional engine tail leaves existing native packet offsets intact. */
export function raceAudioHooks(once) {
  const edit = (source, pairs) => pairs.reduce((code, [a, b]) => once(code, a, b), source);
  return {
    codec: source => edit(source, [
      ["const FLAG_INFO = 4;", "const FLAG_INFO = 4;\nconst FLAG_ENGINE = 8; // optional rpm + gear after the existing fields"],
      ["  speedKmh: number;\n  hz?: boolean;", "  speedKmh: number;\n  rpm?: number;\n  gear?: number;\n  hz?: boolean;"],
      ["  const size = FIXED_BYTES + id.length + (hasRace ? 4 : 0) + (info ? 2 + info.length : 0);",
       "  const hasEngine = typeof p.rpm === 'number' && p.rpm >= 0 && p.rpm <= 22000 && Number.isInteger(p.gear) && p.gear! >= -1 && p.gear! <= 8;\n  const size = FIXED_BYTES + id.length + (hasRace ? 4 : 0) + (info ? 2 + info.length : 0) + (hasEngine ? 3 : 0);"],
      ["(info ? FLAG_INFO : 0));", "(info ? FLAG_INFO : 0) | (hasEngine ? FLAG_ENGINE : 0));"],
      ["    new Uint8Array(buf, o + 2).set(info);\n  }\n  return buf;",
       "    new Uint8Array(buf, o + 2).set(info);\n    o += 2 + info.length;\n  }\n  if (hasEngine) { v.setUint16(o, Math.round(p.rpm!), true); v.setInt8(o + 2, p.gear!); }\n  return buf;"],
      ["      info = parsed as Record<string, unknown>;", "      info = parsed as Record<string, unknown>;\n      o += len;"],
      ["  const half3 = (at: number) =>", `  let engine: { rpm?: number; gear?: number } = {};
  if (flags & FLAG_ENGINE) {
    if (o + 3 !== bytes.length) return { ok: false, reason: 'malformed' };
    const rpm = v.getUint16(o, true), gear = v.getInt8(o + 2);
    if (rpm <= 22000 && gear >= -1 && gear <= 8) engine = { rpm, gear };
  }
  const half3 = (at: number) =>`],
      ["      driverCode: info.driverCode,", "      ...engine,\n      driverCode: info.driverCode,"],
    ]),
    wire: source => edit(source, [
      ["  speedKmh: number;\n  /** Sender's packet counter", "  speedKmh: number;\n  rpm?: number;\n  gear?: number;\n  /** Sender's packet counter"],
      ["    speedKmh: clampNum(p.speedKmh, 0, 600, 0),", `    speedKmh: clampNum(p.speedKmh, 0, 600, 0),
    ...(finite(p.rpm, 0, 22000) !== null && typeof p.gear === 'number' &&
       Number.isInteger(p.gear) && p.gear >= -1 && p.gear <= 8 ? { rpm: p.rpm as number, gear: p.gear } : {}),`],
    ]),
    manager: source => once(source, "    buffer.renderedState.race = pkt.race;",
      "    buffer.renderedState.race = pkt.race;\n    buffer.renderedState.rpm = pkt.rpm;\n    buffer.renderedState.gear = pkt.gear;"),
    session: source => edit(source, [
      ["      opponentLiveryOf(p)?.sound ?? displayedPeerCar(p.vehicle ?? \"lc26\").sound;",
       "      (raceView.enabled || drill.connected || multiplayerSync.inPitwallRace)\n        ? displayedPeerCar(p.vehicle ?? \"lc26\").sound\n        : opponentLiveryOf(p)?.sound ?? displayedPeerCar(p.vehicle ?? \"lc26\").sound;"],
      ["          brake: physics.telemetry.brake,\n          trackS: physics.sMeters,",
       "          brake: physics.telemetry.brake,\n          ...(multiplayerSync.inPitwallRace && { rpm: physics.telemetry.rpm, gear: physics.telemetry.gear }),\n          trackS: physics.sMeters,"],
      ["      opponentAudio.update({", "      const fieldAudio = raceView.enabled || drillSpectating;\n      audio?.setLocalCarAudible(!fieldAudio);\n      opponentAudio.update({\n        fieldAudio,"],
      ["      const spotterLive = driving && !podium.playing && settingsNow.audio.spotter;",
       "      const spotterLive = driving && !fieldAudio && !podium.playing && settingsNow.audio.spotter;"],
      ["        audio?.update(physics.telemetry, dtSeconds);", "        if (!fieldAudio) audio?.update(physics.telemetry, dtSeconds);"],
    ]),
    drill: source => once(source, "throttle: tq.throttle, brake: tq.brake,\n        race:",
      "throttle: tq.throttle, brake: tq.brake, rpm: tq.rpm, gear: tq.gear,\n        race:"),
    viewerGesture: source => once(source,
      '<div ref={containerRef} className="broadcast-canvas" />',
      '<div ref={containerRef} className="broadcast-canvas" onPointerDown={() => session?.unlockAudio()} />'),
    engine: source => edit(source, [
      ["  private masterGain: GainNode | null = null;", `  private masterGain: GainNode | null = null;
  private localCarGain: GainNode | null = null;
  private localCarAudible = true;

  /** The watched field still uses the master gain. Hide only the placeholder player's audio. */
  public setLocalCarAudible(audible: boolean): void {
    if (this.localCarAudible === audible) return;
    this.localCarAudible = audible;
    if (this.ctx && this.localCarGain) this.localCarGain.gain.setTargetAtTime(audible ? 1 : 0, this.ctx.currentTime, 0.02);
  }`],
      ["    compressor.connect(masterGain);", `    const localCarGain = ctx.createGain();
    localCarGain.gain.value = this.localCarAudible ? 1 : 0;
    compressor.connect(localCarGain);
    localCarGain.connect(masterGain);
    this.localCarGain = localCarGain;`],
    ]),
    opponent: source => edit(source, [
      ["const SPEED_OF_SOUND_MS = 343;", `const SPEED_OF_SOUND_MS = 343;

// Broadcast mic perspective: preserve a distant-car roll-off, but don't layer helmet and strong distance EQ
// onto already equalized field recordings. An actual driver's cockpit still uses its original audio mix.
export function fieldMicCutoffHz(distanceM: number, coneHz: number, fieldAudio: boolean): number {
  const traditional = Math.max(1400, 18000 / (1 + distanceM / 70));
  const broadcast = Math.max(2400, 18000 / (1 + distanceM / 160));
  return Math.min(coneHz, fieldAudio ? broadcast : traditional);
}`],
      ["    coneDeg = 0\n  ): void {", "    coneDeg = 0,\n    fieldAudio = false\n  ): void {"],
      ["Math.min(coneHz, Math.max(1400, 18000 / (1 + dist / 70)))", "fieldMicCutoffHz(dist, coneHz, fieldAudio)"],
      ["  cameraMode: CameraMode;\n  /** The cars to hear:", "  cameraMode: CameraMode;\n  fieldAudio?: boolean;\n  /** The cars to hear:"],
      ["const interior = CAMERA_MODES[f.cameraMode].interiorAudio ? 1 : 0;",
       "const interior = !f.fieldAudio && CAMERA_MODES[f.cameraMode].interiorAudio ? 1 : 0;"],
      ["  private interiorFilter: BiquadFilterNode | null = null;",
       "  private interiorFilter: BiquadFilterNode | null = null;\n  private fieldPresence: BiquadFilterNode | null = null;"],
      ["    this.interiorFilter?.frequency.setTargetAtTime(18000 - this.interiorMix * 15000, now, 0.03);",
       "    this.interiorFilter?.frequency.setTargetAtTime(18000 - this.interiorMix * 15000, now, 0.03);\n    this.fieldPresence?.gain.setTargetAtTime(f.fieldAudio ? 1.8 : 0, now, 0.035);"],
      ["    interiorFilter.connect(limiter);", `    const fieldPresence = ctx.createBiquadFilter();
    fieldPresence.type = 'highshelf';
    fieldPresence.frequency.value = 2800;
    fieldPresence.gain.value = 0;
    interiorFilter.connect(fieldPresence);
    fieldPresence.connect(limiter);
    this.fieldPresence = fieldPresence;`],
      ["    this.interiorFilter?.disconnect();", "    this.interiorFilter?.disconnect();\n    this.fieldPresence?.disconnect();"],
      ["    this.interiorFilter = null;", "    this.interiorFilter = null;\n    this.fieldPresence = null;"],
      ["      v.drive(p, this.rel, dist, doppler, cut, now, dt, coneDeg);",
       "      v.drive(p, this.rel, dist, doppler, cut, now, dt, coneDeg, f.fieldAudio);"],
    ]),
  };
}
