import assert from "node:assert/strict";
import { createRequire, Module } from "node:module";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { raceAudioHooks } from "./audio-port.mjs";
import { raceHooks } from "./port-hooks.mjs";

const upstream = path.resolve(process.argv[2] ?? ".sites-runtime/librecorsa-study-20261127/port");
const once = (source, from, to) => {
  assert.equal(source.split(from).length, 2, "Missing or ambiguous splice: " + from.slice(0, 90));
  return source.replace(from, to);
};
const race = raceHooks(once);
const fix = raceAudioHooks(once);
const { transform } = createRequire(path.join(upstream, "package.json"))("esbuild");
const prove = async (name, adapt, loader = "ts", executable = false) => {
  const filename = path.join(upstream, "src", name);
  const original = (await readFile(filename, "utf8")).replaceAll("\r\n", "\n");
  const result = adapt(original);
  const js = await transform(result, { loader, format: "cjs", sourcefile: filename });
  if (!executable) return result;
  const instance = new Module(filename);
  instance._compile(js.code, filename);
  return instance.exports;
};
const version = source => once(source, "export const PROTOCOL_VERSION = 3;", "export const PROTOCOL_VERSION = 5;");
const oldWire = await prove("lib/net/state-codec.ts", version, "ts", true);
const newWire = await prove("lib/net/state-codec.ts", s => fix.codec(version(s)), "ts", true);
await prove("lib/net/wire.ts", s => fix.wire(race.wire(s)));
await prove("lib/sim/multiplayer-sync.ts", s => fix.manager(race.manager(s)));
const drive = await prove("lib/drive-session.ts", s => fix.session(race.session(s.replaceAll("carForVehicle(", "displayedPeerCar("))));
const ai = await prove("lib/sim/ai-opponents.ts", s => fix.drill(race.ai(s)));
const canvas = '<div ref={containerRef} className="broadcast-canvas" />';
assert(race.simulator.toString().includes(canvas));
await transform("const scene = " + fix.viewerGesture(canvas), { loader: "tsx" });
const engine = await prove("lib/sim/CarAudio.ts", fix.engine);
const opponent = await prove("lib/sim/opponent-audio.ts", fix.opponent);

assert.match(drive, /createSafetyCarView/);
assert.match(drive, /setLocalCarAudible\(!fieldAudio\)/);
assert.match(ai, /rpm: tq.rpm, gear: tq.gear/);
assert.match(engine, /compressor.connect\(localCarGain\);\s*localCarGain.connect\(masterGain\)/);
assert.match(engine, /get output\(\): AudioNode \| null \{\s*return this.masterGain;/);
assert.match(opponent, /!f.fieldAudio && CAMERA_MODES\[f.cameraMode\].interiorAudio/);
assert.match(opponent, /fieldPresence\?\.gain.setTargetAtTime\(f.fieldAudio \? 1\.8 : 0/);
assert.match(opponent, /fieldPresence\.type = 'highshelf';\s*fieldPresence\.frequency\.value = 2800/);

const peer = { peerId: "exampleCar", timestampMs: 1000, driverCode: "PIT", teamColorHex: "#ab1212",
  trackId: "rwanda_official", vehicle: "lc26", pos: [1,-.32,3], quat: [0,0,0,1], linVel: [0,0,30],
  angVel: [0,0,0], steerAngle: 0, throttle: .4, brake: 0, wheelRPMs: [850,850,850,850], trackS: 120, speedKmh: 108,
  race: {id: "coverage", dist: 120}, rpm: 10582, gear: 4 };
const priorInfo = oldWire.stateInfoJson(peer);
assert.equal(newWire.stateInfoJson(peer), priorInfo, "RPM is not a slow field");
for (const withInfo of [true, false]) {
  const freshMemory = () => {
    const m = new newWire.StateInfoMemory();
    if (!withInfo) m.set(peer.peerId, JSON.parse(priorInfo));
    return m;
  };
  const old = oldWire.encodeState(peer, withInfo ? priorInfo : undefined);
  const enhanced = newWire.encodeState(peer, withInfo ? priorInfo : undefined);
  assert.equal(enhanced.byteLength, old.byteLength + 3, "Optional engine extension adds only 3 bytes");
  const p = newWire.decodeState(enhanced, freshMemory());
  assert(p.ok && p.packet.gear === 4 && p.packet.rpm === 10582, "New decoder receives measured engine telemetry");
  const legacyRead = oldWire.decodeState(enhanced, freshMemory());
  assert(legacyRead.ok && legacyRead.packet.rpm === undefined && legacyRead.packet.pos[2] === 3);
  assert.equal(newWire.decodeState(old, freshMemory()).packet.rpm, undefined, "New decoder reads legacy cars");
  assert.equal(newWire.decodeState(enhanced.slice(0, -1), freshMemory()).reason, "malformed");
  const invalid = enhanced.slice(0);
  new DataView(invalid).setInt8(invalid.byteLength - 1, 99);
  assert.equal(newWire.decodeState(invalid, freshMemory()).packet.rpm, undefined);
  for (const [rpm, gear] of [[0, 0], [1200, -1], [22_000, 8]]) {
    const edge = newWire.decodeState(newWire.encodeState({ ...peer, rpm, gear }, withInfo ? priorInfo : undefined), freshMemory());
    assert(edge.ok && edge.packet.rpm === rpm && edge.packet.gear === gear);
  }
  assert.equal(newWire.encodeState({ ...peer, rpm: 22001 }, withInfo ? priorInfo : undefined).byteLength, old.byteLength);
}
const from = opponent.indexOf("export function fieldMicCutoffHz");
const to = opponent.indexOf("\n}", from) + 2;
const cutoffText = opponent.slice(from, to);
const func = await transform(cutoffText, { loader: "ts", format: "cjs" });
const temp = new Module("field-mic");
temp._compile(func.code, "field-mic.cjs");
const { fieldMicCutoffHz } = temp.exports;
assert.equal(fieldMicCutoffHz(0, Infinity, false), 18000);
assert.equal(fieldMicCutoffHz(0, Infinity, true), 18000);
assert.equal(fieldMicCutoffHz(225, 4300, true), 4300, "Model-specific bank cone still governs");
const measurements = [35, 150, 300].map(m => ({
  distanceM: m, driverCutoffHz: Math.round(fieldMicCutoffHz(m, Infinity, false)),
  fieldCutoffHz: Math.round(fieldMicCutoffHz(m, Infinity, true)),
}));
assert(measurements.every(m => m.fieldCutoffHz > m.driverCutoffHz));
console.log(JSON.stringify({ engineWire: "legacy/new clean with and without keyframe", measurements, hiddenEngine: "separate local gain" }));
