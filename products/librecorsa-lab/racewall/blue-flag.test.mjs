import assert from "node:assert/strict";
import test from "node:test";
import { createBlueFlags, numberedBluePanels } from "./blue-flag.mjs";
import { trackMiniLayout } from "./live-timing.mjs";
import { loadSafetyLayouts } from "./race-safety.mjs";

const track = { lengthM: 1200, edgesM: Array.from({ length: 21 }, (_, i) => i * 60) };
const wrap = (s, l) => ((s % l) + l) % l;
const prompt = (role, peer, gapS, passedGates = 0) => ({ role, peer, gapS, passedGates });

function fixture(layout = track) {
  const blue = createBlueFlags(layout);
  let t = 1000;
  const row = (id, distM, speed = 216, other = {}) => ({ id, s: wrap(distM, layout.lengthM), distM, speed, at: t, ...other });
  function send(dist, gap = 30, { dt = 140, speed = 216, omit, enabled, a, b } = {}) {
    t += dt;
    const current = [row("fast", dist + layout.lengthM - gap, speed, a), row("tail", dist, speed, b)];
    return blue.update(t, omit ? current.filter(r => r.id !== omit) : current, { enabled });
  }
  return { blue, row, send, now: () => t };
}

test("both drivers see the same warning at 1.5 seconds, and a true lap gap is required around the line", () => {
  const f = fixture();
  assert.deepEqual(f.send(178, 90.01), []);
  assert.equal(f.blue.status("fast"), null);
  f.send(185, 90);
  assert.deepEqual(f.blue.status("fast"), prompt("lapping", "tail", 1.5));
  assert.deepEqual(f.blue.status("tail"), prompt("lapped", "fast", 1.5));
  f.send(194, 90.01);
  assert.equal(f.blue.status("fast"), null);
  assert.equal(f.blue.status("tail"), null);

  const now = 4000, a = f.row("A", 1187, 158, { at: now }), b = f.row("B", 1206, 164, { at: now });
  f.blue.update(now, [a, b]);
  assert.equal(f.blue.status("A"), null, "same-race-lap proximity straddling S0 does not trigger blue");
  f.blue.update(now, [{ ...a, distM: a.distM + track.lengthM }, b]);
  assert.equal(f.blue.status("A").role, "lapping");
  assert.equal(f.blue.status("B").role, "lapped");
});

test("five independent victim gates earn one penalty for the encounter, excluding grid jitter and repeat packets", () => {
  const f = fixture();
  f.send(55);
  assert.deepEqual(f.send(65), []);
  assert.equal(f.blue.status("tail").passedGates, 1);
  f.send(57);
  f.send(65);
  f.send(65, 30, { dt: 0 });
  assert.equal(f.blue.status("tail").passedGates, 1);
  const penalties = [];
  for (let d = 73; d <= 500; d += 8) {
    const current = f.send(d);
    if (current.length) {
      assert.ok(d >= 300 && d < 308);
      assert.equal(f.blue.status("fast").passedGates, 5);
      penalties.push(...current);
    }
  }
  assert.deepEqual(penalties, [{ id: "tail", peer: "fast" }]);
});

test("gates traversed by stale, jumped, or ambiguous clustered samples are not charged", () => {
  const f = fixture();
  f.send(55);
  f.send(365, 30, { dt: 100 });
  assert.equal(f.blue.status("tail").passedGates, 0);
  f.send(414, 30, { dt: 1000 });
  assert.equal(f.blue.status("tail").passedGates, 0);
  f.send(425);
  assert.equal(f.blue.status("tail").passedGates, 1);

  const grouped = fixture({ lengthM: 1000, edgesM: [0, 99, 100, 101, 102, 103, 200, 1000] });
  grouped.send(97);
  assert.deepEqual(grouped.send(104), []);
  assert.equal(grouped.blue.status("tail").passedGates, 0);
});

test("red/SC/VSC or a missing/pit/unsafe participant pause both alerts and gate evidence", () => {
  const f = fixture();
  f.send(55);
  f.send(65);
  assert.equal(f.blue.status("tail").passedGates, 1);
  const oldAt = f.now();
  f.send(113, 30, { enabled: false });
  assert.equal(f.blue.status("tail"), null);
  assert.equal(f.blue.status("fast"), null);
  f.send(113, 30, { a: { at: oldAt }, b: { at: oldAt } }); // stale-in-phase packet held back
  assert.equal(f.blue.status("tail").passedGates, 1);
  f.send(123);
  assert.equal(f.blue.status("tail").passedGates, 1, "a gate between an ineligible stale anchor and return is not charged");
  for (const opts of [{ b: { pit: 0 } }, { omit: "fast" }, { b: { onRoad: false } }]) {
    f.send(130, 30, opts);
    assert.equal(f.blue.status("tail"), null);
    assert.equal(f.blue.status("fast"), null);
  }
  f.send(136);
  assert.equal(f.blue.status("tail").passedGates, 1);
});

test("negative post-pass order ends both alerts and independently rearms a later encounter", () => {
  const f = fixture();
  const all = [];
  for (let d = 50; d < 338; d += 8) all.push(...f.send(d));
  assert.equal(all.length, 1);
  for (let i = 0; i <= 13; i++) f.send(338 + i * 8, 30 - i * 3);
  assert.equal(f.blue.status("tail"), null);
  assert.equal(f.blue.status("fast"), null);
  for (let i = 0; i <= 13; i++) {
    f.send(450 + i * 8, -9 + i * 3);
    if (i === 4) assert.equal(f.blue.status("tail").passedGates, 0);
  }
  assert.equal(f.blue.status("tail").passedGates, 1, "the new encounter has now travelled through its own first gate");
  for (let d = 562; d <= 966; d += 8) all.push(...f.send(d));
  assert.deepEqual(all, [{ id: "tail", peer: "fast" }, { id: "tail", peer: "fast" }]);
});

test("brief threshold jitter clears the card without duplicate penalties, sustained observed separation rearms", () => {
  const f = fixture();
  for (let d = 50; d <= 330; d += 8) f.send(d, 89);
  assert.equal(f.blue.status("tail").passedGates, 5);
  f.send(338, 91);
  assert.equal(f.blue.status("tail"), null);
  f.send(346, 89);
  assert.equal(f.blue.status("tail").passedGates, 5);
  for (let d = 354; d <= 394; d += 8) f.send(d, 91);
  f.send(402, 89);
  assert.equal(f.blue.status("tail").passedGates, 0);
});

test("simultaneous lapping and being lapped retains independent pairs and prioritizes own yield prompt", () => {
  const t = 1000, L = track.lengthM, blue = createBlueFlags(track);
  const at = (id, s, laps, speed = 216) => ({ id, s, distM: laps * L + s, speed, at: t });
  blue.update(t, [at("A", 100, 2), at("B", 130, 1), at("C", 160, 0)]);
  assert.deepEqual(blue.statuses("A"), [prompt("lapping", "B", .5), prompt("lapping", "C", 1)]);
  assert.deepEqual(blue.statuses("B"), [prompt("lapped", "A", .5), prompt("lapping", "C", .5)]);
  assert.deepEqual(blue.status("B"), prompt("lapped", "A", .5));
  assert.deepEqual(blue.statuses("C"), [prompt("lapped", "B", .5), prompt("lapped", "A", 1)]);
});

test("large packet skew, irrelevant structural fields, and invalid track configuration fail closed", () => {
  const f = fixture();
  f.send(100, 30, { a: { at: f.now() - 420 } });
  assert.equal(f.blue.status("fast"), null);
  f.send(105, 30, { a: { distM: 98182 } });
  assert.equal(f.blue.status("fast"), null);
  for (const broken of [null, {}, { lengthM: 1200, edgesM: [0, 600, 599, 1200] }, { lengthM: 1200, edgesM: [0, 600, 800] }]) {
    const blue = createBlueFlags(broken);
    assert.deepEqual(blue.update(f.now(), [f.row("first", 1300), f.row("second", 150)]), []);
    assert.equal(blue.status("first"), null);
  }
});

test("blue panels display the selected account number verbatim and arbitrate a shared panel by road distance", () => {
  const layout = { lengthM: 500, edgesM: [0, 100, 250, 500] };
  assert.deepEqual(numberedBluePanels(layout, [
    { driver: "late", carNumber: "02", s: 30 },
    { driver: "a", carNumber: "003", s: 82 },
    { driver: "b", carNumber: "03", s: 245 },
    { driver: "c", carNumber: "3", s: 492 },
    { driver: "anonymous", s: 249 },
    { driver: "numeric", carNumber: 7, s: 499 },
  ]), [
    { station: 1, driver: "a", carNumber: "003" },
    { station: 2, driver: "b", carNumber: "03" },
    { station: 3, driver: "c", carNumber: "3" },
  ]);
  assert.deepEqual(numberedBluePanels(layout, [{ driver: "zero", carNumber: "000", s: 500 }]),
    [{ station: 1, driver: "zero", carNumber: "000" }]);
});

test("a fractional finish counts once even when a packet lands exactly on lap 20", () => {
  const lengthM = 5545.21;
  const f = fixture({ lengthM, edgesM: [0, 205.08, 410.16, lengthM] });
  for (const offset of [-12, 0, 12]) {
    f.send(20 * lengthM + offset, 42, { dt: 170, speed: 259.2 });
    assert.equal(f.blue.status("tail").passedGates, offset < 0 ? 0 : 1);
  }
});

test("fractional authored minisector boundaries and S0 count once on both race layouts",
  { skip: !process.env.PITWALL_TEST_TRACKS_ROOT }, () => {
    for (const layout of Object.values(loadSafetyLayouts(process.env.PITWALL_TEST_TRACKS_ROOT))) {
      const mini = trackMiniLayout(layout), L = layout.length, f = fixture(mini), penalties = [];
      // Include the last line, then four fractional gates after it, and work
      // far enough into a race for absolute indices to differ from wrapped s.
      for (let d = 20 * L - 120; d <= 20 * L + mini.edgesM[6]; d += 12) {
        const res = f.send(d, 42, { dt: 170, speed: 259.2 });
        if (res.length) {
          assert.ok(d >= 20 * L + mini.edgesM[4] && d <= 20 * L + mini.edgesM[4] + 12);
          penalties.push(...res);
        }
      }
      assert.deepEqual(penalties, [{ id: "tail", peer: "fast" }]);
    }
  });
