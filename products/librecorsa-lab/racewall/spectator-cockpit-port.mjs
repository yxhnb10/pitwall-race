// Reuse the same authored wheel, steering axis and driver pose as the stock
// cockpit. Only the car producing the spectator's true cockpit is promoted.
export function spectatorCockpitHooks(once) {
  const edit = (source, changes) => changes.reduce((code, [from, to]) => once(code, from, to), source);
  return {
    session: source => once(source, "        visualFx.update(\n          drawDtS,",
      `        const observerCockpit = mode === "cockpit" && (raceView.enabled || drillSpectating && !replaying);
        const observerCar = observerCockpit ? raceView.enabled
          ? (drawnPeers.find(peer => peer.peerId === raceView.target) ?? drawnPeers[0])?.peerId
          : drillField?.pitwallFocus(drill.followDriverId)?.id : null;
        visualFx.pitwallCockpitPeer = observerCar ?? null;
        visualFx.update(
          drawDtS,`),
    visual: source => edit(source, [
      ["  private updateOpponentCars(dt: number, peers: InterpolatedPeerState[]): void {",
       "  public pitwallCockpitPeer: string | null = null;\n\n  private updateOpponentCars(dt: number, peers: InterpolatedPeerState[]): void {"],
      ["      if (peer.wheels) {\n        wheels = entry.wheels ??=",
       "      const observerCockpit = peer.peerId === this.pitwallCockpitPeer;\n      if (peer.wheels || observerCockpit) {\n        wheels = entry.wheels ??="],
      ["        wheels.tyres = peer.wheels.tyres;\n        wheels.ground = isLow ? null : peer.wheels.ground;",
       "        wheels.tyres = peer.wheels?.tyres;\n        wheels.ground = isLow ? null : peer.wheels?.ground ?? null;\n        wheels.pitwallCockpit = observerCockpit;"],
      ["      }\n      carRig.updateFromTelemetry(syntheticTelemetry, pitchRad, rollRad, wheelRot, dt, wheels);",
       "        if (observerCockpit) wheels.lod = 0;\n      }\n      carRig.updateFromTelemetry(syntheticTelemetry, pitchRad, rollRad, wheelRot, dt, wheels);"],
    ]),
    wheel: source => once(source, "  lod?: 0 | 1;", "  lod?: 0 | 1;\n  pitwallCockpit?: boolean;"),
    formula: source => once(source, "    if (!options.opponent && steerBase) steerBase.rotation.z = t.steering * lockRad;",
      `    if (steerBase) {
      const showWheel = !options.opponent || wheels?.pitwallCockpit === true;
      if (options.opponent) steerBase.visible = showWheel;
      if (showWheel) steerBase.rotation.z = t.steering * lockRad;
    }`),
    ported: source => edit(source, [
      ["  let opponentWheel: THREE.Object3D | null = null;", "  let opponentWheel: THREE.Object3D | null = null;\n  let observerWheel: THREE.Object3D | null = null;"],
      ["        steerNode.visible = false;\n      } else {\n        steerPivot = steerNode;",
       "        steerNode.visible = false;\n        observerWheel = steerNode;\n        steerRest.copy(steerNode.quaternion);\n      } else {\n        steerPivot = steerNode;"],
      ["      opponentWheel = null;\n      proceduralLivery?.dispose();", "      opponentWheel = null;\n      observerWheel = null;\n      proceduralLivery?.dispose();"],
      ["    if (steerPivot) {\n      // About the column (local +Z): a positive angle takes the top of the rim to -X, i.e. right\n      steerPivot.quaternion.copy(steerRest);\n      steerPivot.rotateZ(t.steering * steerLockRad);",
       "    const cockpitWheel = wheels?.pitwallCockpit === true;\n    const rotatingWheel = steerPivot ?? (cockpitWheel ? observerWheel : null);\n    if (rotatingWheel) {\n      // About the native steering column.\n      rotatingWheel.quaternion.copy(steerRest);\n      rotatingWheel.rotateZ(t.steering * steerLockRad);"],
      ["      if (opponentWheel) opponentWheel.visible = lod === 0;",
       "      if (observerWheel) observerWheel.visible = cockpitWheel || observerWheel === opponentWheel && lod === 0;"],
    ]),
  };
}
