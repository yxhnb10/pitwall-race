/** Optional native telemetry in the existing metadata tail. Pose offsets and legacy peers stay unchanged. */
export function broadcastHaloHooks(once) {
  const edit = (source, pairs) => pairs.reduce((out, [from, to]) => once(out, from, to), source);
  return {
    codec: source => edit(source, [
      ['export interface StatePacketFields {', 'import { readHaloSample, type HaloSample } from "@pitwall/halo-feed";\n\nexport interface StatePacketFields {\n  halo?: HaloSample;'],
      ['    trackId: p.trackId,\n    race,', '    trackId: p.trackId,\n    halo: readHaloSample(p.halo),\n    race,'],
      ['      ...engine,\n      driverCode:', '      ...engine,\n      halo: readHaloSample(info.halo),\n      driverCode:'],
    ]),
    wire: source => edit(source, [
      ['export interface NetworkVehiclePacket {', 'import { readHaloSample, type HaloSample } from "@pitwall/halo-feed";\n\nexport interface NetworkVehiclePacket {\n  halo?: HaloSample;'],
      ['    seq,\n    sendDelayMs: finite', '    halo: readHaloSample(p.halo),\n    seq,\n    sendDelayMs: finite'],
    ]),
    session: source => edit(source, [
      ['          ...(multiplayerSync.inPitwallRace && { rpm: physics.telemetry.rpm, gear: physics.telemetry.gear }),',
       '          ...(multiplayerSync.inPitwallRace && { rpm: physics.telemetry.rpm, gear: physics.telemetry.gear,\n' +
       '            halo: sampledNativeHalo(physics, physics.telemetry, track) }),'],
    ]).replace(/^/, 'import { sampledNativeHalo } from "@pitwall/halo-feed";\n'),
    drill: source => edit(source, [
      ['throttle: tq.throttle, brake: tq.brake, rpm: tq.rpm, gear: tq.gear,\n        race:',
       'throttle: tq.throttle, brake: tq.brake, rpm: tq.rpm, gear: tq.gear,\n        halo: sampledNativeHalo(sim, tq, this.track),\n        race:'],
      ['    return { speedKmh: Math.abs(car.sim.vxMs * 3.6), throttle: t.throttle, brake: t.brake, rpm: t.rpm, gear: t.gear };',
       '    return { speedKmh: Math.abs(car.sim.vxMs * 3.6), throttle: t.throttle, brake: t.brake, rpm: t.rpm, gear: t.gear,\n' +
       '      hybrid: unpackHalo(sampledNativeHalo(car.sim, t, this.track)) };'],
    ]).replace(/^/, 'import { sampledNativeHalo, unpackHalo } from "@pitwall/halo-feed";\n'),
  };
}
