import catalog from "./white-line-layouts.json" with { type: "json" };
const finite = Number.isFinite;
const wrap = (s, length) => ((s % length) + length) % length;
const mix = (a, b, f) => a + (b - a) * f;
const toleranceM = .01;

export function whiteLineProfile(id, length, geometrySha256) {
  const profile = catalog.version === 1 && catalog.layouts?.[id];
  if (!profile || profile.lengthM !== length || profile.geometrySha256 !== geometrySha256 ||
      !/^[a-f\d]{64}$/.test(profile.meshSha256 ?? "") || !Array.isArray(profile.samples) || profile.samples.length < 64 ||
      profile.samples[0]?.[0] !== 0 || profile.samples.at(-1)[0] < length - 3 || profile.samples.at(-1)[0] >= length ||
      !profile.samples.every(([s, left, right], i, rows) => [s, left, right].every(finite) && left > 1 && right > 1 &&
        (!i || (s > rows[i - 1][0] && s - rows[i - 1][0] <= 3)))) return null;
  if (profile.surveyEdges) for (const side of ["left", "right"]) {
    const row = profile.surveyEdges[side];
    if (row?.length !== profile.samples.length + 1 ||
        !row.every((p, i) => p.length === 2 && p.every(finite) &&
          (!i || Math.hypot(p[0]-row[i-1][0],p[1]-row[i-1][1]) > .05)) ||
        row[0][0] !== row.at(-1)[0] || row[0][1] !== row.at(-1)[1]) return null;
  }
  return profile;
}

function nextIndex(rows, s, station) {
  let a = 0, b = rows.length;
  while (a < b) {
    const i = (a + b) >>> 1;
    if (station(rows[i]) <= s) a = i + 1;
    else b = i;
  }
  return a;
}

function offsets(profile, station) {
  const { samples, lengthM } = profile, bIndex = nextIndex(samples, station, row => row[0]);
  const a = samples[bIndex - 1], b = samples[bIndex % samples.length];
  const f = (station - a[0]) / ((bIndex === samples.length ? lengthM : b[0]) - a[0]);
  return [mix(a[1], b[1], f), mix(a[2], b[2], f)];
}

// Identify the nearest centreline segment on this branch. The car's own
// station is only a hint. The axial/height checks reject an unrelated deck.
function project(layout, pos, s) {
  const { samples, length } = layout, count = samples.length;
  const middle = nextIndex(samples, wrap(s, length), row => row.s) - 1;
  let best = Infinity, out = null;
  for (let i = -10; i <= 10; i++) {
    const index = (middle + i + count) % count, a = samples[index], b = samples[(index + 1) % count];
    const vx = b.p[0] - a.p[0], vz = b.p[2] - a.p[2], sq = vx * vx + vz * vz;
    if (sq < .01) continue;
    const dx = pos[0] - a.p[0], dz = pos[2] - a.p[2];
    const f = Math.max(0, Math.min(1, (dx * vx + dz * vz) / sq));
    const x = dx - f * vx, z = dz - f * vz, height = pos[1] - mix(a.p[1], b.p[1], f);
    const station = wrap(a.s + f * ((index === count - 1 ? length : b.s) - a.s), length);
    const score = x * x + z * z + Math.min(24, height * height) * .5;
    if (score >= best || Math.abs(height) > 9) continue;
    best = score;
    let tx = mix(a.t?.[0] ?? vx, b.t?.[0] ?? vx, f), tz = mix(a.t?.[2] ?? vz, b.t?.[2] ?? vz, f);
    const h = Math.hypot(tx, tz);
    if (h < .01) { tx = vx; tz = vz; }
    out = { station, offset: (-tz * x + tx * z) / Math.hypot(tx, tz) };
  }
  if (best > 95 ** 2 || !out) return null;
  // The visual edge follows a finer spline than the timing centreline.
  // Use signed clearance to the very same strip, including the closing vertex.
  const edges = layout.whiteLines.surveyEdges;
  if (edges && Math.abs(out.offset) > 4) {
    const side = out.offset > 0 ? 1 : -1;
    const line = side > 0 ? edges.right : edges.left;
    const segments = line.length - 1;
    const here = Math.floor(out.station * segments / length);
    let distance2 = Infinity, sign = 1;
    for (let k = -12; k <= 12; k++) {
      const j = (here + k + segments) % segments;
      const a = line[j], b = line[j + 1];
      const x = pos[0] - a[0], z = pos[2] - a[1], dx = b[0] - a[0], dz = b[1] - a[1];
      const t = Math.max(0, Math.min(1, (x * dx + z * dz) / (dx * dx + dz * dz)));
      const d = (x - dx * t) ** 2 + (z - dz * t) ** 2;
      if (d >= distance2) continue;
      distance2 = d;
      sign = side * Math.sign(dx * z - dz * x);
    }
    const boundary = offsets(layout.whiteLines, out.station)[side > 0 ? 1 : 0];
    out.offset = side * (boundary + sign * Math.sqrt(distance2));
  }
  return out;
}

function axes(quat, forward) {
  if (!Array.isArray(quat) || quat.length !== 4 || !quat.every(finite)) {
    if (!Array.isArray(forward) || forward.length !== 2 || !forward.every(finite)) return null;
    const n = Math.hypot(...forward);
    if (n < .2) return null;
    const [x, z] = forward.map(value => value / n);
    return [[z, 0, -x], [0, 1, 0], [x, 0, z]];
  }
  const norm = Math.hypot(...quat);
  if (norm < .1) return null;
  const [x, y, z, w] = quat.map(value => value / norm);
  return [[1 - 2 * (y*y + z*z), 2 * (x*y + z*w), 2 * (x*z - y*w)],
    [2 * (x*y - z*w), 1 - 2 * (x*x + z*z), 2 * (y*z + x*w)],
    [2 * (x*z + y*w), 2 * (y*z - x*w), 1 - 2 * (x*x + y*y)]];
}

/** An accident remains on the road if the body footprint intersects either painted boundary. */
export function bodyOccupiesWhiteLine(layout, packet, box) {
  if (!layout?.whiteLines || !Array.isArray(packet?.pos) || packet.pos.length !== 3 || !packet.pos.every(finite) ||
      !finite(packet.trackS) || !box || ![box.halfWidthM, box.halfLengthM, box.centreAheadM].every(finite)) return null;
  const basis = axes(packet.quat, packet.forward);
  if (!basis) return null;
  const [side, , forward] = basis;
  let allLeft = true, allRight = true;
  for (const x of [-box.halfWidthM, 0, box.halfWidthM]) for (const z of [-box.halfLengthM, 0, box.halfLengthM]) {
    const point = packet.pos.map((value, i) => value + side[i] * x + forward[i] * (z + box.centreAheadM));
    const hit = project(layout, point, packet.trackS);
    if (!hit) return null;
    const [left, right] = offsets(layout.whiteLines, hit.station);
    allLeft &&= hit.offset < -left - toleranceM;
    allRight &&= hit.offset > right + toleranceM;
  }
  return !allLeft && !allRight;
}

/** A wheel touching the outside edge of the painted white remains in. All
 * four contact patches, using the assigned car's dimensions, must miss it. */
export function judgeWhiteLine(layout, packet, spec) {
  if (!layout?.whiteLines || !spec || !Array.isArray(packet?.pos) || packet.pos.length !== 3 ||
      !packet.pos.every(finite) || !finite(packet.trackS)) return null;
  const basis = axes(packet.quat, packet.forward);
  if (!basis) return null;
  const [left, up, front] = basis;
  const steer = Math.max(-.55, Math.min(.55, packet.steerAngle ?? 0));
  let wheelsOutside = 0;
  for (const [offsetX, offsetZ, width, halfLength, steering] of spec.wheels) {
    const angle = steering ? steer : 0, cos = Math.cos(angle), sin = Math.sin(angle);
    let outsideLeft = true, outsideRight = true;
    for (const side of [-1, 1]) for (const long of [-1, 1]) {
      const dx = offsetX + side * width / 2 * cos + long * halfLength * sin;
      const dz = offsetZ - side * width / 2 * sin + long * halfLength * cos;
      const point = packet.pos.map((value, i) => value + left[i] * dx + front[i] * dz - up[i] * spec.cgHeight);
      const hit = project(layout, point, packet.trackS);
      if (!hit) return null;
      const [edgeLeft, edgeRight] = offsets(layout.whiteLines, hit.station);
      outsideLeft &&= hit.offset < -edgeLeft - toleranceM;
      outsideRight &&= hit.offset > edgeRight + toleranceM;
    }
    if (outsideLeft || outsideRight) wheelsOutside++;
  }
  return { outside: wheelsOutside === 4, wheelsOutside };
}
