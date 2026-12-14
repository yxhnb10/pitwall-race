export function phaseMapHooks(once) {
  const edit = (code, changes) => changes.reduce((text, [a, b]) => once(text, a, b), code);
  const componentImport = 'import { PitwallPhaseMap } from "@pitwall/phase-map";';
  return {
    types: code => once(code, 'export interface CarTelemetry {', `export interface CarTelemetry {
  /** World positions for neutralized race phases, independent of frozen timing positions. */
  pitwallMap?: import("@pitwall/phase-map").PhaseMapSnapshot;`),
    driver: code => once(code, '      latestRemotePeers = samePeers;', `      latestRemotePeers = samePeers;
      const mapRoom = multiplayerSync.inPitwallRace && multiplayerSync.pitwallOnline ? multiplayerSync.pitwallRoom : null;
      const mapPhase = mapRoom?.warmup ? "warmup" : mapRoom?.flag === "red" ? "red" : mapRoom?.flag === "formation" ? "formation" : null;
      if (driving && mapRoom && mapPhase) {
        const ownSet = mapRoom.warmup?.drivers.find(d => d.id === mapRoom.self)
          ?? mapRoom.restart?.drivers.find(d => d.id === mapRoom.self);
        const grid = ownSet?.gridTarget;
        const queue = mapPhase === "red" ? mapRoom.restart?.drivers.find(d => d.id === mapRoom.self) : null;
        const lane = track.pitLane;
        const queueM = queue && typeof queue.target === "number" ? queue.target : null;
        const pitTarget = mapPhase === "red" && lane ? lane.pointAt(queueM ?? lane.leaveM) : null;
        const visible = new Set(mapRoom.drivers.filter(d => d.connected && !d.dq && !d.retired).map(d => d.id));
        physics.telemetry.pitwallMap = { phase: mapPhase,
          own: { x: physics.worldPosition.x, z: physics.worldPosition.z }, inPit: Boolean(physics.telemetry.pitLane),
          target: pitTarget ? { x: pitTarget.x, z: pitTarget.z,
            label: queueM == null ? "入口" : queue?.order == null ? "停车" : "队" + queue.order, ready: queue?.parked === true }
            : grid && ownSet && mapPhase !== "red" ? { x: grid.x, z: grid.z, label: "P" + (ownSet.order ?? "–"), ready: ownSet.gridReady === true } : null,
          cars: samePeers.filter(p => !p.stale && p.peerId !== mapRoom.self && visible.has(p.peerId) &&
            Number.isFinite(p.position.x) && Number.isFinite(p.position.z)).map(p => ({ id: p.peerId,
              x: p.position.x, z: p.position.z, color: p.teamColorHex })),
        };
      } else if (physics.telemetry.pitwallMap) physics.telemetry.pitwallMap = undefined;`),
    shared: code => edit(code, [
      ['import React, { useEffect, useId, useMemo, useRef, useState } from "react";',
       'import React, { useEffect, useId, useMemo, useRef, useState } from "react";\n' + componentImport],
      ['export interface HudMap {\n  w: number;', `export interface HudMap {
  worldPoint?: (x: number, z: number) => [number, number];
  phasePit?: { path: string; entry: [number, number]; exit: [number, number] };
  w: number;`],
      ['export interface HudMapSource {\n  samples:', 'export interface HudMapSource {\n  readonly pitLane?: BuiltTrackData["pitLane"];\n  samples:'],
      ['  return {\n    w: Math.round(((maxX - minX) / span) * 1000),', `  const worldPoint = (x: number, z: number): [number, number] => [((x - minX) / span) * 1000, ((z - minZ) / span) * 1000];
  const lane = track.pitLane;
  const phasePit = lane && lane.rejoinM > lane.leaveM ? (() => {
    const n = Math.max(2, Math.ceil((lane.rejoinM - lane.leaveM) / 6));
    const pts = Array.from({ length: n + 1 }, (_, i) => {
      const p = lane.pointAt(lane.leaveM + (lane.rejoinM - lane.leaveM) * i / n);
      return worldPoint(p.x, p.z);
    });
    return { path: toPath(pts, false), entry: pts[0], exit: pts[pts.length - 1] };
  })() : undefined;
  return {
    worldPoint, phasePit,
    w: Math.round(((maxX - minX) / span) * 1000),`],
      ['  return (\n    <svg viewBox={viewBox} className={className} aria-hidden>', `  if (t.pitwallMap && map.worldPoint) return <PitwallPhaseMap map={map} state={t.pitwallMap} className={className} />;
  return (
    <svg viewBox={viewBox} className={className} aria-hidden>`],
    ]),
    blade: code => edit(code, [
      ['import React, { useId, useMemo } from "react";', 'import React, { useId, useMemo } from "react";\n' + componentImport],
      ['  // Map units per screen pixel: sizes below are in pixels', `  if (t.pitwallMap && map.worldPoint) return <div className={"shrink-0 " + className}>
    <PitwallPhaseMap map={map} state={t.pitwallMap} width={full.wPx} height={full.hPx} className="block" />
  </div>;
  // Map units per screen pixel: sizes below are in pixels`],
    ]),
    endurance: code => edit(code, [
      ['import React, { useId } from "react";', 'import React, { useId } from "react";\n' + componentImport],
      ['  // Heading-up: the line turns under the car; the dots are turned by hand so their numbers stay upright', `  if (t.pitwallMap && map.worldPoint) return <PitwallPhaseMap map={map} state={t.pitwallMap}
    width={Math.round(vbW * fit)} height={Math.round(vbH * fit)} className="block" />;
  // Heading-up: the line turns under the car; the dots are turned by hand so their numbers stay upright`],
    ]),
  };
}
