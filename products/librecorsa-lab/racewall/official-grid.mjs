import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

export const OFFICIAL_PIT_LIMIT_KMH = 80;

const round = (v, places = 3) => Number(v.toFixed(places));

// The RISE main straight has room for two more staggered rows. Keep all
// authored slots and follow the sampled road grade, crown and tangent.
export function extendOfficialGrid(data) {
  assert.equal(data.spawnGrid.length, 20);
  const grid = [...data.spawnGrid];
  const tail = grid.at(-1), spacing = grid.at(-2).s - tail.s;
  assert(spacing >= 7 && spacing <= 9);
  for (let n = 1; n <= 4; n++) {
    const s = tail.s - n * spacing;
    const index = data.samples.findIndex(sample => sample.s >= s);
    assert(index > 0);
    const a = data.samples[index - 1], b = data.samples[index];
    assert.equal(a.zone, "main_straight");
    assert.equal(b.zone, "main_straight");
    const f = (s - a.s) / (b.s - a.s);
    const lerp = (x, y) => x + (y - x) * f;
    const xyz = a.p.map((v, i) => lerp(v, b.p[i]));
    const t = a.t.map((v, i) => lerp(v, b.t[i]));
    const h = Math.hypot(t[0], t[2]), norm = Math.hypot(...t);
    const lateral = (n % 2 ? -1 : 1) * tail.lateral;
    assert(lerp(a.w, b.w) / 2 > Math.abs(lateral) + 2);
    xyz[0] -= lateral * t[2] / h;
    xyz[1] -= lateral * Math.tan(lerp(a.b ?? 0, b.b ?? 0));
    xyz[2] += lateral * t[0] / h;
    grid.push({ slot: tail.slot + n, s, lateral, position: xyz.map(v => round(v)),
      yawRad: round(Math.atan2(t[0], t[2]), 4), forward: t.map(v => round(v / norm, 5)) });
  }
  return { ...data, spawnGrid: grid };
}

export function extendOfficialPitBoxes(data) {
  const authored = data.pitLane.boxes;
  assert.equal(authored.length, 22);
  // Both RISE layouts share this apron. Continue its garage-side bay pitch
  // toward pit exit, preserving the authored bays and using the measured GLB deck heights.
  const prev = authored.at(-2), last = authored.at(-1);
  const delta = last.slice(0, 3).map((n, i) => n - prev[i]);
  assert(Math.hypot(delta[0], delta[2]) >= 7.5 && Math.hypot(delta[0], delta[2]) <= 7.7);
  assert(Math.abs(Math.atan2(delta[0], delta[2]) - last[3]) < .01);
  const deckHeights = [46.902, 47.125];
  const extras = deckHeights.map((y, i) => [round(last[0] + (i + 1) * delta[0]), y,
    round(last[2] + (i + 1) * delta[2]), last[3]]);
  const boxes = [...authored, ...extras];
  return { ...data, metadata: { ...data.metadata, pitboxes: boxes.length },
    pitLane: { ...data.pitLane, limitKmh: OFFICIAL_PIT_LIMIT_KMH, boxes } };
}

export const extendedGridJSON = file => JSON.stringify(extendOfficialPitBoxes(extendOfficialGrid(JSON.parse(readFileSync(file, "utf8")))));
