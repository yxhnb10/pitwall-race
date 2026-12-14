// Reuse the TV instrument only in the player's T-Cam. Leave native racing cues
// and its configurable HUD in place; suppress only covered readouts.
export const driverHaloHooks = once => {
  const apply = (...pairs) => source => pairs.reduce((code, [from, to]) => once(code, from, to), source);
  return {
    mount: apply(
      ['import * as THREE from "three";', 'import * as THREE from "three";\nimport { readDriverHalo } from "@pitwall/driver-halo-settings";'],
      ['    const renderCarPos = new THREE.Vector3();', `    const renderCarPos = new THREE.Vector3();
    const haloMount = container.closest<HTMLElement>(".broadcast-stage") ?? container.parentElement;
    const haloProjector = new THREE.Vector3();
    const haloLens = new THREE.Quaternion();
    const haloFlip = new THREE.Quaternion(0, 1, 0, 0);
    const haloPitchAxis = new THREE.Vector3(1, 0, 0);
    const haloKeys = ["--halo-camera-x", "--halo-camera-top", "--halo-camera-width", "--halo-camera-roll"] as const;
    let haloLayout = "", haloSampleAt = -Infinity;
    const clearHaloLayout = () => {
      if (!haloLayout) return;
      haloLayout = "";
      for (const key of haloKeys) haloMount?.style.removeProperty(key);
    };`],
      ['        builtCircuit.updateEnvironment(nowMs * 0.001);', `        // The glass is registered to the LC26 T-Cam's authored, unshaken mount.
        // Reproject its calibration plane through the camera currently filming it.
        const haloAnchor = camAnchors?.tcam;
        if (haloMount && readDriverHalo() && mode === "tv_pod" && !inMenu && !inVr && !screensNow && !preRaceShow.playing && !podium.playing &&
            haloAnchor && camChassis.children.some(node => node.name === "LC26_BODY")) {
          if (nowMs - haloSampleAt >= 32 || nowMs < haloSampleAt) {
            haloSampleAt = nowMs;
            const depth = .75;
            const unit = depth * Math.tan(haloAnchor.fovDeg * Math.PI / 360);
            const nominalWidth = unit * (16 / 9);
            const origin = .15, top = .245, halfSpan = .56;
            haloLens.setFromAxisAngle(haloPitchAxis, haloAnchor.pitchRad).premultiply(haloFlip);
            camChassis.updateWorldMatrix(true, false);
            camera.updateMatrixWorld();
            haloProjector.set(nominalWidth * (origin - halfSpan), unit * top, -depth).applyQuaternion(haloLens)
              .add(haloAnchor.pos).applyMatrix4(camChassis.matrixWorld).project(camera);
            const lx = haloProjector.x, ly = haloProjector.y, lz = haloProjector.z;
            haloProjector.set(nominalWidth * (origin + halfSpan), unit * top, -depth).applyQuaternion(haloLens)
              .add(haloAnchor.pos).applyMatrix4(camChassis.matrixWorld).project(camera);
            const rx = haloProjector.x, ry = haloProjector.y;
            const span = (rx - lx) * 50;
            const values = [50 + (rx + lx) * 25, 50 - (ry + ly) * 25, span,
              Math.atan2(ly - ry, (rx - lx) * camera.aspect) * 180 / Math.PI];
            if (span > 12 && lz > -1 && lz < 1 && haloProjector.z > -1 && haloProjector.z < 1 && values.every(Number.isFinite)) {
              const next = values.map((value, i) => value.toFixed(2) + (i === 3 ? "deg" : "%"));
              const key = next.join("|");
              if (key !== haloLayout) {
                haloLayout = key;
                for (let i = 0; i < haloKeys.length; i++) haloMount.style.setProperty(haloKeys[i], next[i]);
              }
            } else clearHaloLayout();
          }
        } else clearHaloLayout();
        builtCircuit.updateEnvironment(nowMs * 0.001);`]),
    hud: apply(
      ['import { ersButtons } from "./hud/ers-buttons";', 'import { ersButtons } from "./hud/ers-buttons";\nimport { BroadcastCockpit } from "@pitwall/halo-instrument";\nimport { nativeHaloSample, unpackHalo } from "@pitwall/halo-feed";\nimport { readDriverHalo, defaultDriverHalo, subscribeDriverHalo, supportsDriverHalo } from "@pitwall/driver-halo-settings";'],
      ['  const hidden = hudMode === "hidden" && !editMode;',
        '  const hidden = hudMode === "hidden" && !editMode;\n' +
        '  const haloEnabled = React.useSyncExternalStore(subscribeDriverHalo, readDriverHalo, defaultDriverHalo);\n' +
        '  const pitwallHalo = haloEnabled && supportsDriverHalo(props.vehicleModel) && cameraMode === "tv_pod" && hudMode === "live" && !hudHidden;\n' +
        '  const haloHybrid = pitwallHalo ? unpackHalo(nativeHaloSample(telemetry, track)) : null;\n' +
        '  const haloDriver = pitwallHalo ? race?.standings.find(row => row.isPlayer) : null;\n' +
        '  const haloAhead = pitwallHalo && race && race.position > 1 ? race.standings[race.position - 2] : null;'],
      ['      data-hud-root=""', '      data-hud-root=""\n      data-pitwall-halo-tcam={pitwallHalo ? "" : undefined}'],
      ['      {/* The race\'s broadcast: driver cards',
        `      {pitwallHalo ? <BroadcastCockpit className="pitwall-driver-halo"
        telemetry={{ speedKmh: telemetry.speedKmh, throttle: telemetry.throttle, brake: telemetry.brake,
          rpm: telemetry.rpm, gear: telemetry.gear }}
        focused={{ name: haloDriver?.name || props.profile?.name || haloDriver?.driverCode || props.profile?.code || "YOU",
          position: race?.position, teamColorHex: haloDriver?.teamColorHex || props.profile?.color }}
        ahead={haloAhead ? { name: haloAhead.name || haloAhead.driverCode, position: (race?.position ?? 1) - 1,
          teamColorHex: haloAhead.teamColorHex } : undefined}
        hybrid={haloHybrid}
      /> : null}

      {/* The race's broadcast: driver cards`],
      ['              <div className="hidden sm:block">\n                <InputTrace',
        '              <div className="hidden sm:block" data-pitwall-native-input>\n                <InputTrace']),
    settings: apply(
      ['export function HudTab() {', 'import { readDriverHalo, defaultDriverHalo, subscribeDriverHalo, setDriverHalo } from "@pitwall/driver-halo-settings";\n\nexport function HudTab() {\n  const haloEnabled = React.useSyncExternalStore(subscribeDriverHalo, readDriverHalo, defaultDriverHalo);'],
      ['      <HudPlacementCard />', `      <HudPlacementCard />
      <SettingsCard title="Halo HUD">
        <label className="pitwall-halo-setting">
          <span>Halo HUD</span>
          <input type="checkbox" {...({ switch: "" })} checked={haloEnabled} onChange={event => setDriverHalo(event.currentTarget.checked)} />
        </label>
      </SettingsCard>`]),
    blade: apply(
      ['<div role="group" aria-label={w.instrument} data-hud-avoid', '<div role="group" aria-label={w.instrument} data-hud-avoid data-pitwall-blade'],
      ['<div aria-hidden className="absolute right-[calc(50%+62px)]', '<div aria-hidden data-pitwall-native-readout className="absolute right-[calc(50%+62px)]'],
      ['<div aria-hidden className="absolute bottom-[87px] left-[calc(50%+72px)]', '<div aria-hidden data-pitwall-native-readout className="absolute bottom-[87px] left-[calc(50%+72px)]'],
      ['        className={`absolute inset-x-0 bottom-0 grid h-20', '        data-pitwall-blade-plate\n        className={`absolute inset-x-0 bottom-0 grid h-20'],
      ['        <div />\n        <DeltaCell', '        <div data-pitwall-native-readout />\n        <DeltaCell'],
      ['<div className={`${CELL} items-end pr-[22px]!`} aria-label={w.speed}>', '<div className={`${CELL} items-end pr-[22px]!`} aria-label={w.speed} data-pitwall-native-readout>'],
      ['<span className={`${VAL} text-[27px]`}>{Math.round(t.ersBatteryPercent)}</span>\n        <span className={UNIT}>%</span>',
        '<span className={`${VAL} text-[27px]`} data-pitwall-native-energy>{Math.round(t.ersBatteryPercent)}</span>\n        <span className={UNIT} data-pitwall-native-energy>%</span>'],
      ['<div aria-hidden className="relative mt-auto h-[5px] overflow-hidden bg-lc-titanium">\n        <i className="absolute inset-0 origin-left" style={{ backgroundColor: color, transform: `scaleX(${soc.toFixed(3)})` }} />',
        '<div aria-hidden data-pitwall-native-energy className="relative mt-auto h-[5px] overflow-hidden bg-lc-titanium">\n        <i className="absolute inset-0 origin-left" style={{ backgroundColor: color, transform: `scaleX(${soc.toFixed(3)})` }} />'],
      ['        aria-label={w.gear(gearLabel(t.gear))}', '        aria-label={w.gear(gearLabel(t.gear))}\n        data-pitwall-native-readout'],
      ['<div className={`px-3.5 pt-2.5 pb-3 ${PLATE}`}>\n      <InputTrace', '<div className={`px-3.5 pt-2.5 pb-3 ${PLATE}`} data-pitwall-native-input>\n      <InputTrace']),
    phone: apply(['      {/* Speed pod: top-centre in landscape, under the top row in portrait */}\n      <div',
      '      {/* Speed pod: top-centre in landscape, under the top row in portrait */}\n      <div data-pitwall-native-readout']),
    minimal: apply(
      ['<section aria-label={L.minimalRegion}', '<section data-pitwall-native-readout aria-label={L.minimalRegion}'],
      ['aria-label={shiftLights}>', 'aria-label={shiftLights} data-pitwall-native-readout>']),
    grandPrix: apply(['        <HaloCluster t={t} deltaS={deltaS} hasErs={hasErs} revRange={revRange} scale={scale} />',
      '        <div data-pitwall-native-readout><HaloCluster t={t} deltaS={deltaS} hasErs={hasErs} revRange={revRange} scale={scale} /></div>']),
  };
};
