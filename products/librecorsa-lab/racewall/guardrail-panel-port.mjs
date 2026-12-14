export function guardrailPanelDriverHook(once) {
  return source => [
    ['import { createSafetyCarView } from "@pitwall/sc-view";',
     'import { createSafetyCarView } from "@pitwall/sc-view";\n' +
     'import { createSepangAtmosphere } from "@pitwall/sepang-atmosphere";\nimport { createSepangWeekend } from "@pitwall/sepang-weekend";\nimport { createStartGantry } from "@pitwall/start-gantry";\n' +
     'import { createGuardrailPanels } from "@pitwall/guardrail-panels";\n' +
     'import { createPracticeMarshal } from "@pitwall/practice-marshal";\n' +
     'import type { MarshalPanelFeed } from "@pitwall/marshal-panel-feed";'],
    ['    const builtCircuit = buildCircuitScene(track);', `    const builtCircuit = buildCircuitScene(track);
    let atmosphere: ReturnType<typeof createSepangAtmosphere> | undefined;
    let weekend: ReturnType<typeof createSepangWeekend> | undefined;
    let gantry: ReturnType<typeof createStartGantry> | undefined;
    let guardrailPanels: ReturnType<typeof createGuardrailPanels> | undefined;
    let paintedMarshalFeed: MarshalPanelFeed | null = null;
    const practiceMarshal = createPracticeMarshal(trackId, track.totalLengthM);
    let practiceMarshalNext = 0;
    let paintedPracticeSignals: ReturnType<NonNullable<typeof practiceMarshal>["update"]> | null = null;
    let marshalProofCamera: { position: THREE.Vector3; target: THREE.Vector3 } | null = null;
    const marshalProof = location.hostname === "127.0.0.1" && new URLSearchParams(location.search).has("proof");
    const focusMarshalPanel = (station: number | null, close = false) => {
      if (disposed) return false;
      marshalProofCamera = station === null ? null : guardrailPanels?.focus(station, close) ?? null;
      return station === null || marshalProofCamera !== null;
    };
    if (marshalProof) Object.assign(window, { __labFocusMarshalPanel: focusMarshalPanel });`],
    ['        safetyCarRender: safetyCarView?.proof() ?? null,',
     `        safetyCarRender: safetyCarView?.proof() ?? null,
        marshalPanels: guardrailPanels?.proof() ?? null,
        venueLamps: (() => {
          const result: Record<string, number> = {};
          trackRoot?.traverse(o => {
            if (!/^(AC_SEMAPHORE_RED0[1-5]|PITWALL_START_REPEATER_RED0[1-5]|PITWALL_PIT_EXIT_LAMP)$/.test(o.name)) return;
            if (o instanceof THREE.Mesh && o.material instanceof THREE.MeshStandardMaterial) result[o.name] = o.material.emissiveIntensity;
          });
          return result;
        })(),
        venuePitExitSignal: (() => {
          const lamp = trackRoot?.getObjectByName("PITWALL_PIT_EXIT_LAMP");
          return lamp instanceof THREE.Mesh && lamp.material instanceof THREE.MeshStandardMaterial
            ? lamp.material.emissive.getHex() : null;
        })(),`],
    ['      builtCircuit.setStartLights(\n        mpFrame', `      let officialRed: number | undefined;
      if (trackId === "sepang_practice" && trackRoot && this.snapshot.assetsReady) {
        gantry ??= createStartGantry(trackRoot);
        const view = raceView.enabled ? raceView.startBoard : null;
        const stamp = performance.now();
        weekend ??= createSepangWeekend(trackRoot);
        const still = reducedMotion?.matches ?? false;
        weekend.update(stamp, still || this.snapshot.paused);
        atmosphere ??= createSepangAtmosphere(trackRoot);
        atmosphere.update(stamp, trackEnv.weather, this.snapshot.paused, still,
          settings.graphics.quality === "low" || renderer.xr.isPresenting ||
          (settings.graphics.autoQuality && governor.level > 0));
        const state = raceView.enabled ? (view && stamp - view.receivedAt < 2500 ? view.state : null)
          : drill.connected ? drill.room?.startPanel
          : stewards && multiplayerSync.pitwallOnline && !eventClosed ? ownRoom?.startPanel : null;
        const clock = raceView.enabled ? stamp + (view?.offset ?? 0)
          : drill.connected ? stamp + drill.offset : mpRace ? hostRaceMs : stamp;
        const count = gantry.update(state, clock);
        if (raceView.enabled || drill.connected || state !== undefined && multiplayerSync.inPitwallRace) officialRed = count;
      }
      if (practiceMarshal && multiplayerSync.inPitwallRace) {
        const red = stewards?.standingLights ? stewards.restartLights ?? 0
          : stewards?.warmupStage === "lights" ? stewards.warmupLights ?? 0
          : stewards?.red || stewards?.warmupStage === "lap" ? 0
          : mpFrame?.phase === "lights" ? mpFrame.lightsOn : 0;
        builtCircuit.setStartLights(officialRed ?? red);
        const gate = trackRoot?.getObjectByName("PITWALL_PIT_EXIT_LAMP");
        if (gate instanceof THREE.Mesh && gate.material instanceof THREE.MeshStandardMaterial) {
          const green = stewards !== null && !stewards.hold &&
            (!stewards.red || stewards.stage === "formation");
          if (gate.userData.redOffsetY) gate.position.y = green ? 0 : gate.userData.redOffsetY;
          gate.material.color.setHex(green ? 0x16a34a : 0xad1111);
          gate.material.emissive.setHex(green ? 0x36e869 : 0xff2118);
          gate.material.emissiveIntensity = 2.15;
        }
      } else if (officialRed !== undefined) builtCircuit.setStartLights(officialRed);
      else builtCircuit.setStartLights(
        mpFrame`],
    ['        if (inVr) {\n          // The head\'s pose', `        if (this.snapshot.assetsReady) {
          const marshalsOnline = raceView.enabled || drill.connected || multiplayerSync.inPitwallRace;
          if (guardrailPanels === undefined && (marshalsOnline || practiceMarshal) && trackRoot) {
            guardrailPanels = createGuardrailPanels(trackId, trackRoot);
            if (guardrailPanels) builtCircuit.sceneGroup.add(guardrailPanels.group);
          }
          if (guardrailPanels) {
            // Network receipts use performance.now(). A RAF timestamp can be earlier
            // than a message already delivered before this draw.
            const receiveClockNow = performance.now();
            const feed = raceView.enabled ? raceView.marshalFeed(trackId, receiveClockNow) : drill.connected ? drill.marshalFeed(trackId, receiveClockNow)
              : multiplayerSync.pitwallMarshalFeed(trackId, receiveClockNow);
            if (!marshalsOnline && practiceMarshal && nowMs >= practiceMarshalNext) {
              practiceMarshalNext = nowMs + 80;
              const sample = track.getSampleAtDistance(physics.sMeters);
              const p = physics.worldPosition;
              const edgeM = Math.hypot(p.x-sample.position.x, p.z-sample.position.z) - sample.width * .5;
              const signals = practiceMarshal.update({
                now: nowMs, stationM: physics.sMeters, speedKmh: physics.telemetry.speedKmh, edgeM,
                alongMs: physics.worldVelocity?.dot(sample.tangent) ?? physics.vxMs,
                ready: driving && !frozen && !replaying && !inMenu && !localInPitlane &&
                  Math.abs(p.y - sample.position.y) < 4 &&
                  !gridHeldLastFrame && raceNow().kind === "practice",
              });
              if (signals !== paintedPracticeSignals) {
                guardrailPanels.setSignals(signals, { nowMs });
                paintedPracticeSignals = signals;
              }
            } else if ((!practiceMarshal || marshalsOnline) && (paintedMarshalFeed !== feed || paintedPracticeSignals !== null)) {
              paintedPracticeSignals = null;
              guardrailPanels.setSignals(feed?.panelSignals ?? [], { fullGreen: feed?.allGreenUntil != null, nowMs });
              paintedMarshalFeed = feed;
            }
            guardrailPanels.tick(nowMs);
          }
          if (marshalProofCamera && !inVr) {
            camera.position.copy(marshalProofCamera.position);
            camera.lookAt(marshalProofCamera.target);
            camera.updateMatrixWorld(true);
          }
        }
        if (inVr) {
          // The head's pose`],
    ['      safetyCarView?.dispose();', `      safetyCarView?.dispose();
      atmosphere?.dispose();
      atmosphere = undefined;
      weekend?.dispose();
      weekend = undefined;
      gantry?.dispose();
      gantry = undefined;
      guardrailPanels?.dispose();
      guardrailPanels = null;
      if (marshalProof && Object.is(Reflect.get(window, "__labFocusMarshalPanel"), focusMarshalPanel)) {
        Reflect.deleteProperty(window, "__labFocusMarshalPanel");
      }`],
  ].reduce((code, [from, to]) => once(code, from, to), source);
}
