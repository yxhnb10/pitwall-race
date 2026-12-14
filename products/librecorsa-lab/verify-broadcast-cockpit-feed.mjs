import assert from "node:assert/strict";
import { test } from "node:test";
import { BroadcastCockpitFeed, readCockpitTelemetry, nativeHaloSample, readHaloSample, sampledNativeHalo, unpackHalo } from "./racewall/broadcast-cockpit-feed.ts";

const packet = (timestampMs, overrides = {}) => ({ peerId: "ai_1", race: { id: "fixture-race-a" }, timestampMs,
  speedKmh: 147, throttle: .61, brake: .24, gear: 4, rpm: 11_200, ...overrides });

test("measured zero values and optional engine values survive", () => {
  assert.deepEqual(readCockpitTelemetry(packet(1)), { speedKmh: 147, throttle: .61, brake: .24, gear: 4, rpm: 11_200 });
  assert.deepEqual(readCockpitTelemetry({ speedKmh: 0, throttle: 0, brake: 1, rpm: 0, gear: 0 }),
    { speedKmh: 0, throttle: 0, brake: 1, rpm: 0, gear: 0 });
  assert.deepEqual(readCockpitTelemetry({ speedKmh: 120 }),
    { speedKmh: 120, throttle: null, brake: null, rpm: null, gear: null });
  assert.deepEqual(readCockpitTelemetry({ speedKmh: 120, throttle: -1, brake: 4, rpm: Infinity, gear: .5 }),
    { speedKmh: 120, throttle: null, brake: null, rpm: null, gear: null });
  assert.equal(readCockpitTelemetry({ speedKmh: NaN }), null);
});

test("watch feed follows exact driver and race, rejecting replayed or stale frames", () => {
  const feed = new BroadcastCockpitFeed();
  feed.push(packet(5), 100);
  feed.push(packet(4, { speedKmh: 41 }), 110);
  feed.push(packet(5, { speedKmh: 50 }), 115);
  feed.push(packet(9, { speedKmh: 90 }), 85);
  feed.push(packet(7, { peerId: "ai_2", speedKmh: 99 }), 105);
  feed.push(packet(3, { race: { id: "fixture-race-b" }, speedKmh: 160 }), 120);
  assert.equal(feed.read("ai_1", "fixture-race-a", 125)?.speedKmh, 147);
  assert.equal(feed.read("ai_2", "fixture-race-a", 125)?.speedKmh, 99);
  assert.equal(feed.read("ai_1", "fixture-race-b", 125)?.speedKmh, 160);
  assert.equal(feed.read("ai_2", "fixture-race-b", 125), null);
  assert.equal(feed.read("ai_1", "fixture-race-a", 1001), null);
  feed.clear();
  assert.equal(feed.read("ai_2", "fixture-race-a", 130), null);
  feed.push(packet(1), 150);
  assert.equal(feed.read("ai_1", "fixture-race-a", 151)?.gear, 4);
});

test("24-car fields retain all current readings after changing race", () => {
  const feed = new BroadcastCockpitFeed();
  for (const r of ["prior", "intermediate", "current"]) for (let i = 1; i <= 24; ++i) {
    feed.push(packet(i, { peerId: `ai_${i}`, race: { id: r }, speedKmh: i }), 110 + i);
  }
  for (let i = 1; i <= 24; ++i) assert.equal(feed.read(`ai_${i}`, "current", 145)?.speedKmh, i);
  assert.equal(feed.read("ai_1", "prior", 145), null);
});

test("measured signed power, actual zero and modes remain independent of the pedals", () => {
  const native = { trackDistanceM: 783, mgukPowerKw: -157.4, ersBatteryPercent: 0, manualOverrideActive: false,
    ersBoostActive: true, overtakeRace: true, overtakeInUse: false, overtakeAvailable: true, lowGrip: false,
    overtakingRules: "straight-mode-2026", activeAeroMode: "X_MODE", f12026: { hasErs: true, hasDrs: true, CHANGED_DRS_OPEN: true } };
  const track = { getSampleAtDistance: () => ({ turnNumber: 12, curvature: -.01 }) };
  const halo = nativeHaloSample(native, track);
  const value = readCockpitTelemetry(packet(1, { throttle: 1, brake: 0, halo }));
  assert.deepEqual({ throttle: value.throttle, brake: value.brake, ...value.hybrid }, {
    throttle: 1, brake: 0, powerKw: -157, batteryPercent: 0, boost: true,
    overtake: "available", aeroOpen: true, turn: 12, turnDirection: -1,
  });
  assert.equal(readCockpitTelemetry(packet(2, { halo: [0, 0, 0, 0, 0] })).hybrid.powerKw, 0);
  assert.equal(readCockpitTelemetry(packet(3, { halo: [0, 101, 0, 0, 0] })).hybrid, undefined);
  assert.equal(readHaloSample([-Infinity, 0, 0, 0, 0]), undefined);
  assert.equal(readHaloSample([0, 0, 3, 0, 0]), undefined);
  const car = {};
  assert.deepEqual(sampledNativeHalo(car, native, track, 1), halo);
  assert.deepEqual(sampledNativeHalo(car, {...native, mgukPowerKw: 271}, track, 65), halo);
  assert.equal(sampledNativeHalo(car, {...native, mgukPowerKw: 271}, track, 125)[0], 271);
  assert.equal(nativeHaloSample({...native, f12026: {hasErs: false}}, track)[0], null);
});

test("halo never lights on a detection verdict, and forwards activation without waiting for the slow sample", () => {
  const native = { ...turningNative(0), trackDistanceM: 5112, overtakingRules: "straight-mode-2026",
    overtakeRace: true, overtakeInUse: true, overtakeAvailable: false,
    f12026: {hasErs:true, overtakeDetection:{earned:true}} };
  const track = { getSampleAtDistance: () => ({turnNumber:0,curvature:0}) }, car = {};
  const show = (data, now) => unpackHalo(sampledNativeHalo(car, data, track, now)).overtake;
  assert.equal(show(native,1),"off","new verdict and stale in-use state do not light the pill");
  const through = {...native, trackDistanceM:5162, overtakeAvailable:true, overtakeInUse:false };
  assert.equal(show(through,2),"available","no manual press required");
  assert.equal(show({...through,overtakeInUse:true},3),"active");
  assert.equal(show({...through,lowGrip:true},4),"off");
  assert.equal(show({...through,overtakeRace:false},5),"off","timed sessions remain neutral");
});

const geometryTrack = rows => {
  let measured = 0;
  const samples = rows.map(([turnNumber, degrees], index) =>
    ({ index, turnNumber, curvature: degrees / 5 * Math.PI / 180 }));
  const totalLengthM = samples.length * 5;
  return {
    samples, totalLengthM,
    measurements: () => measured,
    getSampleAtDistance(distance) {
      measured++;
      return samples[Math.floor(((distance % totalLengthM) + totalLengthM) % totalLengthM / 5)];
    },
  };
};

const turningNative = trackDistanceM => ({ trackDistanceM, mgukPowerKw: 0, ersBatteryPercent: 45,
  manualOverrideActive: false, activeAeroMode: "Z_MODE", f12026: { hasErs: true } });

test("arrows distinguish a kink, tight turn and hairpin, with one stable sign per whole corner", () => {
  const track = geometryTrack([
    [0, 0], [3, -5], [3, 10], [3, 12], [3, 15], [0, 0],
    [4, 15], [4, 22], [4, 25], [4, 29], [0, 0],
    [5, 3], [5, -30], [5, -40], [5, -60], [5, -50], [0, 0],
  ]);
  const at = distance => nativeHaloSample(turningNative(distance), track).slice(3);
  assert.deepEqual(at(5.1), [3, 1, 32], "the entry kink in the opposite direction must not flip the turn");
  const measured = track.measurements();
  assert.deepEqual(at(12), [3, 1, 32]);
  assert.deepEqual(at(24.9), [3, 1, 32]);
  assert.equal(track.measurements() - measured, 2, "subsequent frames read only the live sample");
  assert.deepEqual(at(31), [4, 1, 91]);
  assert.deepEqual(at(55.1), [5, -1, 177], "the opposite sign on the entry does not flip the hairpin");
  assert.deepEqual(at(79.9), [5, -1, 177]);
  assert.deepEqual(at(80), [0, 0], "the arrow clears on the first straight sample");
  assert.deepEqual(at(NaN), [null, 0]);
});

test("wrapping at the finish keeps a turn stable but reusing a number across separate corners does not", () => {
  const track = geometryTrack([[8, -24], [8, -50], [0, 0], [8, 17], [8, 31], [0, 0],
    [1, 55], [1, -52], [0, 0], [8, -62], [8, -53]]);
  const at = distance => nativeHaloSample(turningNative(distance), track).slice(3);
  assert.deepEqual(at(53), [8, -1, 180], "net bend angle is capped at 180 degrees");
  assert.deepEqual(at(56), [8, -1, 180]);
  assert.deepEqual(at(-2), [8, -1, 180]);
  assert.deepEqual(at(20), [8, 1, 48], "a second corner assigns its own direction and angle");
  assert.deepEqual(at(31), [1, 0], "ambiguous geometry produces no arrow");
  const car = {};
  assert.equal(sampledNativeHalo(car, turningNative(2), track, 100)[5], 180);
  const differentTrack = geometryTrack([[8, 12], [8, 23], [0, 0]]);
  assert.deepEqual(sampledNativeHalo(car, turningNative(2), differentTrack, 101).slice(3), [8, 1, 35]);
  const missingGeometry = geometryTrack([[3, NaN], [3, 40], [3, NaN], [0, 0]]);
  assert.deepEqual(nativeHaloSample(turningNative(7), missingGeometry).slice(3), [3, 0]);
});

test("wire accepts bounded turn angles while legacy five-field packets retain their direction", () => {
  const legacy = [-144, 20, 0, 12, -1];
  assert.deepEqual(readHaloSample(legacy), legacy);
  assert.equal(unpackHalo(legacy).turnDirection, -1);
  assert.equal(unpackHalo(legacy).turnShape, undefined);
  const right = [144, 20, 0, 12, 1, 98];
  assert.deepEqual(readHaloSample(right), right);
  assert.deepEqual([unpackHalo(right).turnDirection, unpackHalo(right).turnShape], [1, 98]);
  assert.equal(unpackHalo([...legacy, 180]).turnShape, 180);
  for (const angle of [0, -4, 181, 34.5, Infinity, null, undefined]) {
    assert.equal(readHaloSample([...legacy, angle]), undefined);
  }
  for (const [turn, direction] of [[null, 1], [0, -1], [12, 0]]) {
    assert.equal(readHaloSample([0, 20, 0, turn, direction, 120]), undefined);
  }
  assert.equal(readHaloSample([...right, 0]), undefined);
});
