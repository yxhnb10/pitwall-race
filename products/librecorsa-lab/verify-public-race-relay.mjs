import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { createTimingDecoder } from "./racewall/ui/live-timing.mjs";

const { values: arg } = parseArgs({ options: {
  runtime: { type: "string" }, direct: { type: "string" }, relay: { type: "string" },
  "direct-origin": { type: "string" }, "relay-origin": { type: "string" },
  "watch-code-file": { type: "string" }, seconds: { type: "string", default: "12" },
  "outage-url": { type: "string" }, "require-moving-safety-car": { type: "boolean" }, output: { type: "string" },
} });
assert(arg.runtime && arg.direct && arg.relay, "Use --runtime <race-runtime.cjs> --direct <ws(s)> --relay <ws(s)>");
const wire = createRequire(import.meta.url)(path.resolve(arg.runtime));
const duration = Number(arg.seconds) * 1000;
assert(Number.isInteger(duration) && duration >= 3000 && duration <= 60000);
const code = arg["watch-code-file"] ? (await readFile(arg["watch-code-file"], "utf8")).trim() : process.env.PITWALL_RELAY_QA_CODE;
assert(/^[\w-]{16}$/.test(code ?? ""), "Provide the isolated watch code through a private file or PITWALL_RELAY_QA_CODE");
const seats = 24;
const now = () => performance.now();
const ms = num => Number(num.toFixed(2));
const openSockets = new Set();
const route = name => {
  const target = new URL(arg[name]);
  assert(["ws:", "wss:"].includes(target.protocol) && !target.username && !target.password && !target.search && !target.hash);
  const origin = arg[`${name}-origin`] || target.origin.replace(/^ws/, "http");
  assert.equal(new URL(origin).origin, origin, `${name} origin must be an exact HTTP(S) origin`);
  return { target, origin, name };
};
const direct = route("direct"), relay = route("relay");
const stats = values => {
  const sorted = [...values].sort((a, b) => a - b);
  return !sorted.length ? null : { n: sorted.length, min: ms(sorted[0]),
    p50: ms(sorted[Math.ceil(sorted.length * .5) - 1]), p95: ms(sorted[Math.ceil(sorted.length * .95) - 1]), max: ms(sorted.at(-1)) };
};
const frameSpacing = frames => stats(frames.slice(1).map((row, i) => row.receivedAt - frames[i].receivedAt));
const report = { ok: false, testedAt: new Date().toISOString(),
  scope: [direct, relay].every(x => x.target.protocol === "wss:") ? "Paired WSS endpoints from this test receiver" : "Paired WS endpoints (cleartext, may be loopback)",
  note: "Timing and native-pose arrival differences pair the same authoritative frame at the same receiver: relay arrival minus direct arrival. This removes inter-host clock skew. Test-source race time is synthetic. WebSocket RTT is network + server turnaround, not absolute one-way latency.",
  routes: Object.fromEntries([direct, relay].map(({ name, target, origin }) => [name, { transport: target.href, origin }])), seats };
const status = (data, body, receivedAt) => {
  const frame = JSON.parse(body);
  if (frame.type === "closed") { data.terminal = frame; return; }
  assert(["timing", "timing-delta"].includes(frame.type));
  data.firstType ??= frame.type;
  const decoded = data.decodeTiming(frame);
  assert(decoded, "timing frame reconstructs from this socket's own baseline");
  if (frame.type === "timing-delta") data.deltas++;
  if (frame.type === "timing" && Number.isSafeInteger(decoded.timingSeq)) data.compactKeyframes++;
  assert.equal(new Set(decoded.drivers.map(d => d.id)).size, seats, "expected a complete unique 24-seat timing field");
  data.firstTimingAt ??= receivedAt;
  if (Number.isSafeInteger(decoded.timingSeq)) data.timing.push({ receivedAt,
    key: `${decoded.raceId}:${decoded.timingSeq}`, value: decoded });
};
const pose = (data, body, receivedAt) => {
  assert(!data.timingOnly, "timing-only viewer received a binary pose");
  assert(body.length <= 49152 && body.length > 2, "native packet fits the browser's binary limit");
  const field = new Map();
  for (let at = 0; at < body.length;) {
    assert(at + 2 <= body.length, "native frame header fits the message");
    const length = body.readUInt16LE(at); at += 2;
    assert(length > 0 && at + length <= body.length, "native frame length fits the message");
    const decoded = wire.decodeState(body.subarray(at, at + length), data.identity);
    at += length;
    assert(decoded.ok, "fresh native decoder sees valid identity and state");
    const packet = decoded.packet;
    if (decoded.info) data.identity.set(packet.peerId, decoded.info);
    if (packet.peerId.startsWith("ai_")) {
      assert(!field.has(packet.peerId), "each seat occurs once per native frame");
      field.set(packet.peerId, packet);
      data.nativeSeats.add(packet.peerId);
    }
  }
  if (data.nativeSeats.size === seats) data.firstCompletePoseAt ??= receivedAt;
  if (field.size !== seats) return;
  const value = [...field.values()].sort((a, b) => a.peerId.localeCompare(b.peerId));
  const key = value.map(p => `${p.peerId}:${p.seq}:${p.timestampMs}`).join("|");
  data.poses.push({ receivedAt, key, value, hash: createHash("sha256").update(body).digest("hex") });
};

function connect(route, { timingOnly = false, watchCode = code, origin = route.origin } = {}) {
  const url = new URL(route.target);
  url.search = new URLSearchParams({ code: watchCode, compact: "1", ...(timingOnly && { timing: "1" }) });
  const startedAt = now();
  const ws = new wire.WebSocket(url, { origin, handshakeTimeout: 4000, perMessageDeflate: false });
  openSockets.add(ws);
  const data = { ws, startedAt, timingOnly, firstType: null, compactKeyframes: 0, deltas: 0, rejected: 0,
    timing: [], poses: [], identity: new wire.StateInfoMemory(), nativeSeats: new Set(), decodeTiming: createTimingDecoder() };
  ws.on("open", () => { data.openAt = now(); });
  ws.on("unexpected-response", (_request, response) => { data.rejected = response.statusCode; response.resume(); ws.terminate(); });
  ws.on("error", () => { data.error = true; });
  ws.on("close", closeCode => { data.closedAt = now(); data.closeCode = closeCode; openSockets.delete(ws); });
  ws.on("message", (body, binary) => {
    const receivedAt = now();
    try {
      if (binary) pose(data, body, receivedAt);
      else status(data, body, receivedAt);
    } catch (error) { data.invalid ??= error.message; }
  });
  return data;
}

async function until(predicate, label, members = [], timeout = 6000) {
  const end = now() + timeout;
  while (now() < end) {
    const invalid = members.find(x => x.invalid);
    if (invalid) throw Error(`${label}: ${invalid.invalid}`);
    if (predicate()) return;
    if (members.some(x => x.closedAt || x.rejected)) throw Error(`${label}: socket unavailable (${members.map(x => x.rejected || x.closeCode || 0).join(",")})`);
    await delay(15);
  }
  throw Error(`${label} timed out`);
}
const healthy = data => data.firstTimingAt && data.compactKeyframes > 0 && data.deltas > 0 &&
  (data.timingOnly || data.firstCompletePoseAt);
const activeSc = value => value?.flag === "sc" && value.safetyCar?.pose;
function verifySafetyCar(rows, start, end) {
  const frames = rows.filter(x => x.receivedAt >= start && x.receivedAt <= end).map(x => x.value);
  const poses = frames.filter(x => x.flag === "sc").map(x => x.safetyCar?.pose);
  assert(poses.length >= 20 && poses.every(p => p && [p.x, p.y, p.z, p.at, p.speed].every(Number.isFinite)),
    "SC timing always carries valid poses when the safety car is active");
  assert(poses.every((p, i) => !i || p.at >= poses[i - 1].at), "SC source poses stay in order");
  const moving = poses.filter(p => p.speed >= 10);
  assert(moving.length >= 10 && new Set(moving.map(p => p.at)).size >= 10, "moving SC repeatedly publishes updated positions");
  const first = moving[0], travelled = Math.max(...moving.map(p => Math.hypot(p.x - first.x, p.z - first.z)));
  assert(travelled >= 5, "moving SC pose advances along the track");
  return { frames: poses.length, movingFrames: moving.length, maxDisplacementMeters: ms(travelled), monotonicSourceTime: true };
}
const connectionStats = data => ({
  handshakeMs: ms(data.openAt - data.startedAt),
  firstTimingMs: ms(data.firstTimingAt - data.startedAt),
  firstCompletePoseMs: data.firstCompletePoseAt ? ms(data.firstCompletePoseAt - data.startedAt) : null,
  compactKeyframes: data.compactKeyframes, compactDeltas: data.deltas,
});
function ping(data) {
  return new Promise((resolve, reject) => {
    const started = now(), mark = randomBytes(8);
    const timer = setTimeout(() => { data.ws.off("pong", onPong); reject(Error("WebSocket ping timed out")); }, 3000);
    function onPong(body) {
      if (!body.equals(mark)) return;
      clearTimeout(timer);
      data.ws.off("pong", onPong);
      resolve(now() - started);
    }
    data.ws.on("pong", onPong);
    data.ws.ping(mark);
  });
}
function compare(base, via, label, start, end, min) {
  const within = rows => rows.filter(x => x.receivedAt >= start && x.receivedAt <= end);
  const directFrames = within(base), relayFrames = within(via);
  const byKey = new Map(via.map(x => [x.key, x]));
  const paired = directFrames.flatMap(frame => byKey.has(frame.key) ? [[frame, byKey.get(frame.key)]] : []);
  assert(paired.length >= min, `${label} paired frame sample too small (${paired.length})`);
  assert(paired.length >= Math.floor(directFrames.length * .9), `${label} paired below 90% of direct samples`);
  for (const [one, two] of paired) assert(isDeepStrictEqual(one.value, two.value), `${label} decoded payload differs`);
  return { paired: paired.length, directFrames: directFrames.length, relayFrames: relayFrames.length,
    identicalDecodedPayloads: true,
    addedMs: stats(paired.map(([one, two]) => two.receivedAt - one.receivedAt)),
    directFrameSpacingMs: frameSpacing(directFrames), relayFrameSpacingMs: frameSpacing(relayFrames),
    ...(label === "native pose" && { exactBinaryFrames: paired.filter(([one, two]) => one.hash === two.hash).length }) };
}

try {
  const badCode = randomBytes(12).toString("base64url");
  const denied = [connect(direct, { watchCode: badCode }), connect(relay, { watchCode: badCode }),
    connect(direct, { origin: "https://foreign.invalid" }), connect(relay, { origin: "https://foreign.invalid" })];
  await until(() => denied.every(x => x.rejected || x.openAt || x.closedAt), "invite and Origin checks");
  const rejection = denied.map(x => x.rejected);
  assert.deepEqual(rejection, [404, 404, 403, 403], "invalid invite and foreign Origin must be rejected before upgrading");
  report.auth = { invalidWatchCodeStatus: rejection.slice(0, 2), foreignOriginStatus: rejection.slice(2) };
  const upstream = connect(direct), audience = connect(relay), timing = connect(relay, { timingOnly: true });
  const initial = [upstream, audience, timing];
  await until(() => initial.every(healthy), "24-seat compact keyframe/delta and native identity bootstrap", initial);
  assert(initial.every(x => x.firstType === "timing"), "fresh clients receive a full snapshot before deltas");
  if (arg["require-moving-safety-car"]) await until(() => initial.every(x => activeSc(x.timing.at(-1)?.value)?.speed >= 10),
    "moving safety car reaches timing observers", initial);
  const start = now(), roundTrip = { direct: [], relay: [] };
  await Promise.all([delay(duration), (async () => {
    for (let i = 0; i < 9; i++) {
      const [d, r] = await Promise.all([ping(upstream), ping(audience)]);
      roundTrip.direct.push(d); roundTrip.relay.push(r);
      await delay(180);
    }
  })()]);
  const end = now();
  assert(initial.every(x => !x.invalid && !x.closedAt), "all channels stay healthy throughout the measurement window");
  assert(timing.timing.length >= Math.floor(duration / 1000 * 5), "timing-only channel keeps flowing");
  report.baseline = {
    seconds: ms((end - start) / 1000), timing: compare(upstream.timing, audience.timing, "timing", start, end, 14),
    nativePose: compare(upstream.poses, audience.poses, "native pose", start, end, 20),
    direct: { ...connectionStats(upstream), pingMs: stats(roundTrip.direct) },
    relay: { ...connectionStats(audience), pingMs: stats(roundTrip.relay) },
    timingOnly: { ...connectionStats(timing), validTimingFrames: timing.timing.length, nativePoses: 0 },
  };
  if (arg["require-moving-safety-car"]) report.baseline.safetyCarTiming = {
    direct: verifySafetyCar(upstream.timing, start, end), relay: verifySafetyCar(audience.timing, start, end),
    timingOnly: verifySafetyCar(timing.timing, start, end),
  };

  const localDropAt = now();
  const lastTiming = audience.timing.at(-1);
  audience.ws.terminate();
  await until(() => audience.closedAt, "viewer's physical socket closes");
  await delay(850);
  const recovered = connect(relay);
  await until(() => healthy(recovered), "viewer reconnects with fresh decoder and complete native identities", [recovered]);
  assert.equal(recovered.firstType, "timing");
  assert(recovered.timing.at(-1).value.timingSeq > lastTiming.value.timingSeq, "viewer reconnect advances the ongoing race");
  if (arg["require-moving-safety-car"]) assert(activeSc(recovered.timing.at(-1).value), "viewer reconnect also restores the SC pose");
  report.viewerDisconnect = { localAbruptCloseCode: audience.closeCode,
    untilFreshTimingMs: ms(recovered.firstTimingAt - localDropAt), untilCompletePoseMs: ms(recovered.firstCompletePoseAt - localDropAt),
    ...connectionStats(recovered) };

  if (arg["outage-url"]) {
    const outageToken = process.env.PITWALL_RELAY_QA_OUTAGE_TOKEN;
    assert(outageToken, "The isolated fixture outage trigger requires PITWALL_RELAY_QA_OUTAGE_TOKEN");
    const interruption = await fetch(arg["outage-url"], { method: "POST", headers: { authorization: `Bearer ${outageToken}` },
      redirect: "error", signal: AbortSignal.timeout(8000) });
    assert.equal(interruption.status, 204, "only use an isolated test fixture outage action");
    await until(() => recovered.closedAt && timing.closedAt && upstream.closedAt, "fixture outage reaches both subscriptions and direct observer");
    assert.equal(recovered.closeCode, 1012, "upstream transport loss tells watchers to reconnect, not close the race");
    assert.equal(timing.closeCode, 1012, "timing-only observers also reconnect after upstream transport loss");
    const recent = recovered.timing.at(-1).value;
    let resumed, attempt;
    for (attempt = 1; attempt <= 4 && !resumed; attempt++) {
      await delay(attempt * 850);
      const next = connect(relay);
      await until(() => healthy(next) || next.closedAt || next.rejected || next.invalid, "resubscribe after fixture outage");
      if (healthy(next) && !next.invalid) resumed = next;
      else next.ws.terminate();
    }
    assert(resumed, "viewer eventually reconnects after the outage");
    assert.equal(resumed.firstType, "timing");
    assert(resumed.timing.at(-1).value.raceId === recent.raceId && resumed.timing.at(-1).value.timingSeq > recent.timingSeq,
      "upstream recovery resumes the same ongoing race at newer authority sequence");
    if (arg["require-moving-safety-car"]) assert(activeSc(resumed.timing.at(-1).value), "upstream recovery also restores the SC pose");
    report.upstreamDisconnect = { downstreamCloseCode: recovered.closeCode, timingOnlyCloseCode: timing.closeCode,
      directCloseCode: upstream.closeCode, attempt: attempt - 1, interruptionToFreshTimingMs: ms(resumed.firstTimingAt - recovered.closedAt),
      interruptionToCompletePoseMs: ms(resumed.firstCompletePoseAt - recovered.closedAt), ...connectionStats(resumed) };
  } else report.upstreamDisconnect = { skipped: "No isolated fixture outage trigger supplied" };
  report.ok = true;
} catch (error) {
  report.failure = error.message;
  process.exitCode = 1;
} finally {
  for (const ws of openSockets) ws.terminate();
  const result = JSON.stringify(report, null, 2) + "\n";
  if (arg.output) await writeFile(arg.output, result);
  process.stdout.write(result);
}
