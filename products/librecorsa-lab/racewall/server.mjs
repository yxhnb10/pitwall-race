import { randomBytes } from "node:crypto";
import { eventCircuits } from "./race-safety.mjs";

const path = "/api/racewall";
const calls = new Set(["box", "stay", "save", "push"]);
const phases = new Set(["loading", "title", "driving", "paused", "replay"]);
const expiryMs = 45_000;
const liveMs = 3500;
const idleMs = 15 * 60_000;
const lifetimeMs = 12 * 3600_000;
const key = (bytes = 24) => randomBytes(bytes).toString("base64url");
const num = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi ? v : null;
const text = (v, n = 50) => typeof v === "string" ? v.trim().replace(/[\x00-\x1f\x7f]/g, "").slice(0, n) : "";
const bool = v => typeof v === "boolean" ? v : null;
const pendingCall = entry => entry.state === "sent" || entry.state === "delivered";
const prependRecent = (list, entry, limit) => {
  list.unshift(entry);
  if (list.length > limit) list.length = limit;
};
const series = (v, size, lo, hi) => Array.from({ length: size }, (_, i) => num(Array.isArray(v) ? v[i] : null, lo, hi));
const originOfLocal = v => /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(v);
const extensionOrigin = v => /^chrome-extension:\/\/[a-p]{32}$/.test(v);
const bad = (status, message) => Object.assign(Error(message), { status });

async function body(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) throw bad(415, "需要 JSON 请求。");
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 20_000) throw bad(413, "数据过大。");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw bad(400, "数据格式错误。"); }
}

function readCircuit(raw) {
  if (!(raw && Object.hasOwn(eventCircuits, raw.id) && Array.isArray(raw.line) && raw.line.length >= 20 && raw.line.length <= 160)) return null;
  const line = raw.line.map(point => series(point, 2, -50000, 50000));
  const pitLine = Array.isArray(raw.pitLine) && raw.pitLine.length <= 48 ? raw.pitLine.map(point => series(point, 2, -50000, 50000)) : [];
  if (line.some(p => p.includes(null)) || pitLine.some(p => p.includes(null))) return null;
  const circuit=eventCircuits[raw.id], expected=circuit.length;
  if (Math.abs(raw.lengthM - expected) > 3 || !Number.isFinite(raw.lengthM)) return null;
  return { id: raw.id, name:circuit.name, layout:circuit.layout, lengthM: expected, line, pitLine };
}

function readFrame(v, circuit) {
  if (!v || !Number.isSafeInteger(v.seq) || v.seq < 0 || !phases.has(v.phase)) return null;
  if (v.circuit !== circuit.id) return null;
  const split = value => {
    const code = text(value?.driverCode, 12), gap = num(value?.gapS, 0, 3600);
    return code && gap !== null ? { code, gap, estimated: bool(value?.estimated) } : null;
  };
  const field = new Map();
  for (const car of Array.isArray(v.field) ? v.field.slice(0, 64) : []) {
    const id = text(car?.id, 64), code = text(car?.code, 12), location = series(car?.location, 2, -50000, 50000);
    if (id && code && !location.includes(null)) field.set(id, {
      id, code, name: text(car?.name, 28), location, rank: num(car?.rank, 1, 99),
      pit: bool(car?.pit), retired: bool(car?.retired), ai: bool(car?.ai),
    });
  }
  return {
    seq: v.seq, phase: v.phase, mode: text(v.mode, 24), epoch: text(v.epoch, 64), manual: bool(v.manual),
    timingCode: typeof v.timingCode === "string" && /^[\w-]{16}$/.test(v.timingCode) ? v.timingCode : null,
    location: series(v.location, 2, -50000, 50000), s: num(v.s, 0, circuit.lengthM + 3),
    speed: num(v.speed, 0, 500), gear: num(v.gear, -1, 12), lap: num(v.lap, 0, 999), sector: num(v.sector, 1, 3),
    racePosition: num(v.racePosition, 1, 99),
    field: [...field.values()], ahead: split(v.splits?.ahead), behind: split(v.splits?.behind),
    lapMs: num(v.lapMs, 0, 3600000), lastMs: num(v.lastMs, 1, 3600000), bestMs: num(v.bestMs, 1, 3600000),
    valid: bool(v.valid), lastValid: bool(v.lastValid), outLap: bool(v.outLap), sectors: series(v.sectors, 3, 1, 3600000),
    fuel: num(v.fuel, 0, 200), energy: num(v.energy, 0, 100), compound: text(v.compound, 24),
    temps: series(v.temps, 4, -30, 300), wear: series(v.wear, 4, 0, 100), pressures: series(v.pressures, 4, 0, 80),
    throttle: num(v.throttle, 0, 1), brake: num(v.brake, 0, 1),
    aero: text(v.aero, 18), pit: bool(v.pit), limiter: bool(v.limiter), pitLimit: num(v.pitLimit, 1, 160),
    inLimitZone: bool(v.inLimitZone), pitPhase: text(v.pitPhase, 18),
    serviceLeft: num(v.serviceLeft, 0, 3600), stops: num(v.stops, 0, 999),
  };
}

/** One private driver/engineer pairing. The server relays snapshots and calls, never car inputs. */
export function createRaceWall({ publicOrigin = null, now = Date.now } = {}) {
  const rooms = new Map();
  const opens = new Map();
  const stale = (room, time) => time - (room.latestAt || room.openedAt) > idleMs || time - room.openedAt > lifetimeMs;
  const collect = time => {
    for (const [id, room] of rooms) if (stale(room, time) || (room.closedAt && time - room.closedAt > 10 * 60_000)) rooms.delete(id);
    for (const [ip, entry] of opens) if (time - entry.at > 60_000) opens.delete(ip);
  };
  const message = (room, event, time, detail) => prependRecent(room.events, { event, at: time, ...detail }, 24);
  const snapshot = (room, time, withMap) => ({
    driver: room.driver, ...(withMap && { circuit: room.circuit }), frame: room.frame, sampleAt: room.latestAt,
    now: time, live: Boolean(room.latestAt && time - room.latestAt <= liveMs && !room.closedAt),
    closed: Boolean(room.closedAt), calls: room.calls, recentLaps: room.laps, events: room.events,
  });
  const expire = (room, time, end = false) => {
    for (const entry of room.calls) {
      if (pendingCall(entry) && (end || time >= entry.expires)) { entry.state = "expired"; entry.at = time; }
    }
  };
  return async (req, res, url) => {
    if (url.pathname !== path && !url.pathname.startsWith(path + "/")) return false;
    const method = req.method;
    const origin = req.headers.origin ?? "";
    const host = req.headers.host ?? "";
    const local = originOfLocal(`http://${host}`);
    const own = (local && origin === `http://${host}`) || (publicOrigin && origin === publicOrigin && new URL(publicOrigin).host === host);
    const isExtension = extensionOrigin(origin);
    const cors = own || isExtension ? { "access-control-allow-origin": origin, vary: "Origin" } : {};
    const reply = (status, result) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...cors }).end(JSON.stringify(result));
      return true;
    };
    try {
      if (!local && (!publicOrigin || new URL(publicOrigin).host !== host)) throw bad(403, "此地址没有启用工程台。");
      if (origin && !own && !isExtension) throw bad(403, "不接受此来源的连接。");
      if (method === "OPTIONS") {
        if (!own && !isExtension) throw bad(403, "不接受此来源的连接。");
        res.writeHead(204, { ...cors, "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "authorization, content-type", "access-control-max-age": "600" }).end();
        return true;
      }
      const time = now();
      const op = url.pathname.slice(path.length);
      if (op === "/open" && method === "POST") {
        if (!own) throw bad(403, "请从游戏页开启车手席位。");
        const v = await body(req);
        const driver = text(v?.name, 28), circuit = readCircuit(v?.circuit);
        if (!driver || !circuit) throw bad(400, "缺少车手名称或赛道数据。");
        collect(time);
        const remote = req.socket.remoteAddress;
        // Only the TLS proxy on this server can supply the address used for opening-rate limits.
        const forwarded = publicOrigin && remote === "127.0.0.1" && req.headers["x-real-ip"];
        const ip = typeof forwarded === "string" && /^[\da-f.:]{1,50}$/i.test(forwarded) ? forwarded : remote;
        const quota = opens.get(ip);
        if (quota?.count >= 6) throw bad(429, "短时间内开启的席位太多，请稍后重试。");
        if (rooms.size >= 120) throw bad(503, "本次联调席位已满。");
        opens.set(ip, { at: quota?.at || time, count: (quota?.count || 0) + 1 });
        const id = key(10), driverKey = key(), engineerKey = key();
        const room = { id, driverKey, engineerKey, driver, circuit, openedAt: time, latestAt: 0, closedAt: 0,
          frame: null, calls: [], events: [], laps: [], lastCallAt: 0, lastPit: null };
        rooms.set(id, room);
        return reply(201, { id, driverKey, engineerKey });
      }
      const id = url.searchParams.get("id");
      const room = rooms.get(id);
      const auth = req.headers.authorization ?? "";
      const driver = room && auth === `Bearer ${room.driverKey}` && !isExtension;
      const engineer = room && auth === `Bearer ${room.engineerKey}`;
      if (!driver && !engineer) throw bad(401, "席位邀请无效。请让车手重新发一条邀请。");
      if (room.closedAt && (op !== "/view" || !engineer)) throw bad(410, "车手已经结束联调。");
      if (stale(room, time)) { rooms.delete(id); throw bad(410, "席位已到期。"); }
      expire(room, time);
      if (method === "GET" && op === "/view" && engineer) {
        return reply(200, snapshot(room, time, url.searchParams.get("map") !== "0"));
      }
      if (method === "POST" && op === "/frame" && driver) {
        const frame = readFrame(await body(req), room.circuit);
        if (!frame) throw bad(400, "收到不属于本布局的遥测。");
        if (room.closedAt) throw bad(410, "车手已经结束联调。");
        if (!room.frame || frame.seq > room.frame.seq) {
          const restarted = room.frame?.epoch && frame.epoch && room.frame.epoch !== frame.epoch;
          if (restarted) { room.laps.length = 0; room.lastPit = null; message(room, "restart", time); }
          if (restarted || frame.phase !== "driving" || frame.manual === false) expire(room, time, true);
          if (!restarted && frame.phase === "driving" && room.frame?.phase === "driving" && frame.lap !== null && room.frame.lap !== null) {
            const newTime = frame.lastMs !== room.frame.lastMs ||
              (room.frame.lapMs !== null && room.frame.lapMs > Math.min(45000, room.circuit.lengthM / 90) - 1500);
            if (frame.lap > room.frame.lap && frame.lastMs !== null && newTime) {
              prependRecent(room.laps, { lap: frame.lap - 1, ms: frame.lastMs, valid: frame.lastValid, at: time }, 15);
            } else if (frame.lap < room.frame.lap) { room.laps.length = 0; message(room, "restart", time); }
          }
          if (frame.phase === "driving" && frame.pit !== null) {
            if (room.lastPit !== null && frame.pit !== room.lastPit) message(room, frame.pit ? "pitIn" : "pitOut", time, { lap: frame.lap });
            room.lastPit = frame.pit;
          } else room.lastPit = null;
          room.frame = frame.phase === "replay" && !restarted && room.frame ? { ...room.frame, phase: "replay", seq: frame.seq, manual: false } : frame;
          room.latestAt = time;
        }
        const pending = room.frame?.phase === "driving" ? room.calls.filter(pendingCall) : [];
        return reply(200, { pending, now: time });
      }
      if (method === "POST" && op === "/call" && engineer) {
        const v = await body(req);
        if (!calls.has(v?.kind)) throw bad(400, "未知指令。");
        if (room.closedAt || !room.latestAt || time - room.latestAt > liveMs || room.frame?.phase !== "driving" || room.frame.manual !== true) throw bad(409, "车手未在实时驾驶，指令没有发出。");
        if (time - room.lastCallAt < 1100) throw bad(429, "上一条指令刚发出。");
        for (const entry of room.calls) {
          if (pendingCall(entry)) { entry.state = "replaced"; entry.at = time; }
        }
        const entry = { id: key(8), kind: v.kind, issued: time, expires: time + expiryMs, state: "sent", at: time };
        room.lastCallAt = time;
        prependRecent(room.calls, entry, 16);
        return reply(201, { call: entry });
      }
      if (method === "POST" && op === "/ack" && driver) {
        const v = await body(req);
        expire(room, now(), room.closedAt !== 0 || room.frame?.phase !== "driving" || !room.frame.manual || now() - room.latestAt > liveMs);
        const entry = room.calls.find(i => i.id === v?.call);
        if (!entry || !["delivered", "confirmed"].includes(v?.state)) throw bad(400, "找不到这条指令。");
        if (entry.state === "sent" || (entry.state === "delivered" && v.state === "confirmed")) { entry.state = v.state; entry.at = time; }
        return reply(200, { state: entry.state });
      }
      if (method === "POST" && op === "/close" && driver) {
        room.closedAt = time; message(room, "closed", time);
        expire(room, time, true);
        return reply(200, { closed: true });
      }
      throw bad(403, "当前席位不能执行这项操作。");
    } catch (error) {
      return reply(error.status || 500, { error: error.status ? error.message : "工程台暂时不可用。" });
    }
  };
}
