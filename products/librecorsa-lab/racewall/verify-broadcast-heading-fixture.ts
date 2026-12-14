import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Quaternion, Vector3 } from "three";
import * as wire from "@/lib/net/wire";
import { getTrackData, setActiveTrack } from "@/lib/track-data";
import { AiOpponentField, aiDriversFor } from "@/lib/sim/ai-opponents";
import { createLc26Sim } from "@/lib/sim/f12026-car/Lc26Sim";
import { MultiplayerSyncManager } from "@/lib/sim/multiplayer-sync";
import { encodeView } from "./broadcast-feed.mjs";
import { raceView } from "./broadcast-bridge";

export function verify(web: string) {
  const trackId = "rwanda_official_short";
  const model = readFileSync(path.join(web, "cars/f12026/model/f12026.glb"));
  assert.equal(model.toString("ascii", 0, 4), "glTF");
  const glb = JSON.parse(model.toString("utf8", 20, 20 + model.readUInt32LE(12)));
  const body = glb.nodes.find((node: { name: string }) => node.name === "LC26" || node.name === "VF26");
  const wheels = body?.extras?.wheelCentres;
  assert(wheels?.WHEEL_LF?.[2] > wheels?.WHEEL_LR?.[2]);
  assert(wheels?.WHEEL_RF?.[2] > wheels?.WHEEL_RR?.[2]);
  const frontZ = (wheels.WHEEL_LF[2] + wheels.WHEEL_RF[2]) / 2;
  const rearZ = (wheels.WHEEL_LR[2] + wheels.WHEEL_RR[2]) / 2;

  setActiveTrack(trackId, JSON.parse(readFileSync(path.join(web, "tracks", trackId, "track_data.json"), "utf8")));
  const track = getTrackData();
  const field = new AiOpponentField(track, createLc26Sim(track), aiDriversFor(1), undefined,
    { spectate: true, learning: false, seed: 20261202 });
  field.pitwallLabel();
  const sim = field.aiSims()[0];
  assert(sim);

  function render(packets: wire.NetworkVehiclePacket[], reverseLegacyVelocity: boolean) {
    const info = new wire.StateInfoMemory();
    const mp = new MultiplayerSyncManager();
    mp.timingOracle = (_, sent) => sent;
    try {
      for (const packet of packets) {
        const driver = { viewPacket: reverseLegacyVelocity ? { ...packet,
          linVel: new Vector3(0, 0, -30).applyQuaternion(new Quaternion(...packet.quat)).toArray() } : packet,
          viewAt: packet.timestampMs };
        const frame = encodeView(wire, { viewKeyframe: true, drivers: new Map([[packet.peerId, driver]]) }, packet.timestampMs);
        assert(frame && frame.readUInt16LE(0) === frame.length - 2);
        const decoded = wire.decodeState(frame.subarray(2), info);
        assert(decoded.ok);
        if (decoded.info) info.set(decoded.packet.peerId, decoded.info);
        mp.ingestPacket(decoded.packet, false, packet.timestampMs);
      }
      const last = packets.at(-1)!;
      const draw = mp.update(last.timestampMs + 40, null).find(p => p.peerId === last.peerId);
      assert(draw);
      const forward = new Vector3(0, 0, 1).applyQuaternion(draw.quaternion);
      return {
        extrapolationAlongNoseM: draw.position.clone().sub(new Vector3(...last.pos)).dot(forward),
        velocityAlongNoseMs: draw.linearVelocity.dot(forward),
      };
    } finally {
      mp.dispose();
    }
  }

  const road = [120, 1530, 4150].map(s => {
    const packets = [0, 3].map((offset, i) => {
      sim.teleportToDistance(s + offset, 30, 0);
      return field.pitwallPoses("heading-test", 1000 + i * 100, trackId)[0];
    });
    const first = packets[0], last = packets[1];
    const forward = new Vector3(0, 0, 1).applyQuaternion(new Quaternion(...last.quat));
    const displacementAlongNose = new Vector3(...last.pos).sub(new Vector3(...first.pos)).dot(forward);
    assert(displacementAlongNose > 2.8, `${s}: road heading conflicts with the vehicle nose`);
    assert(new Vector3(...last.linVel).dot(forward) > 29, `${s}: producer reported reverse world motion`);
    const legacy = render(packets, true);
    const fixed = render(packets, false);
    assert(legacy.extrapolationAlongNoseM < -1.0, `${s}: legacy reversal failed to reproduce`);
    assert(fixed.extrapolationAlongNoseM > 1.0, `${s}: projected frame must continue nose-first`);
    assert(fixed.velocityAlongNoseMs > 29, `${s}: projected velocity must continue nose-first`);
    return { s, displacementAlongNose, legacy, fixed };
  });
  // Drive the actual pinned native producer/renderer at a fixed 30 m/s, then
  // perturb only sender→server receipt. Use the same camera-side playback in
  // both runs so that the measurement isolates the earlier server clock bug.
  const jitter = [10, 48, 4, 43, 8, 29];
  const poses = Array.from({ length: 80 }, (_, index) => {
    const source = 1000 + index * 60;
    sim.teleportToDistance(120 + index * 1.8, 30, 0);
    return { pose: field.pitwallPoses("paced-test", source, trackId)[0], arrival: source + jitter[index % jitter.length] };
  });
  function playedSpeed(legacyReceiptTime: boolean) {
    const info = new wire.StateInfoMemory();
    const mp = new MultiplayerSyncManager();
    const before = raceView.enabled;
    raceView.enabled = true;
    const driver = { viewPacket: poses[0].pose, viewAt: 0 };
    const room = { viewKeyframe: true, drivers: new Map([[driver.viewPacket.peerId, driver]]) };
    const speeds: number[] = [];
    let next = 0, last: Vector3 | null = null;
    try {
      for (let now = 1000; now < 5430; now += 16) {
        while (next < poses.length && poses[next].arrival <= now) {
          const { pose, arrival } = poses[next++];
          driver.viewPacket = legacyReceiptTime ? { ...pose, timestampMs: arrival } : pose;
          driver.viewAt = arrival;
          const frame = encodeView(wire, room, now);
          assert(frame);
          const decoded = wire.decodeState(frame.subarray(2), info);
          assert(decoded.ok);
          if (decoded.info) info.set(decoded.packet.peerId, decoded.info);
          mp.ingestPacket(decoded.packet, false, arrival);
        }
        const draw = mp.update(now, null).find(p => p.peerId === driver.viewPacket.peerId);
        if (now < 1700 || !draw) continue;
        if (last) speeds.push(Math.hypot(draw.position.x - last.x, draw.position.z - last.z) / .016);
        (last ??= new Vector3()).copy(draw.position);
      }
    } finally {
      raceView.enabled = before;
      mp.dispose();
    }
    const errors = speeds.map(speed => Math.abs(speed - 30)).sort((a, b) => a - b);
    assert(errors.length > 150);
    return { samples: errors.length, speedErrorP95Ms: errors[Math.floor(errors.length * .95)] };
  }
  const legacy = playedSpeed(true), fixed = playedSpeed(false);
  assert(legacy.speedErrorP95Ms > 7, "fixture failed to reproduce receipt-clock speed fluctuations");
  assert(fixed.speedErrorP95Ms < 3.5 && fixed.speedErrorP95Ms < legacy.speedErrorP95Ms / 3,
    `native interpolation still varies speed under receipt jitter: ${JSON.stringify({ legacy, fixed })}`);
  return { model: { frontZ, rearZ }, road, playback: { legacy, fixed } };
}
