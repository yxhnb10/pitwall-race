import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const defaultPath = "/api/race-broadcast";
const maxBatchBytes = 49_152;
const maxDrivers = 24;
const poseTtlMs = 2500;
const forceCloseCode = 4009;
const refusalText = { 400: "Bad Request", 403: "Forbidden", 404: "Not Found", 429: "Too Many Requests", 503: "Service Unavailable" };

function refuse(socket, status) {
  if (!socket.destroyed) socket.end(`HTTP/1.1 ${status} ${refusalText[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function exactOrigin(value) {
  const url = new URL(value);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.href !== `${url.origin}/`) {
    throw new Error("Expected an HTTP(S) origin");
  }
  return url.origin;
}

function checkedPath(path) {
  if (!/^\/(?:[\w-]+\/)*[\w-]+$/.test(path)) throw new Error("Invalid relay path");
  return path;
}

function fixedLookup(address) {
  if (!address) return undefined;
  const family = isIP(address);
  if (!family) throw new Error("Expected an IPv4 or IPv6 upstream address");
  return (_hostname, { all }, done) => all ? done(null, [{ address, family }]) : done(null, address, family);
}

// Owns only read-only browser sockets. The existing race server authorizes every invitation.
export function createBroadcastRelay({ wire, createTimingDecoder, publicOrigin, upstream,
  upstreamOrigin = upstream, upstreamIp, path = defaultPath, upstreamPath = defaultPath,
  maxChannels = 8, maxViewers = 256, maxPending = 32, connectMs = 4500, staleMs = 10_000,
  idleMs = 2000, heartbeatMs = 15_000, maxBufferedBytes = 192_000 }) {
  const endpoint = new URL(checkedPath(upstreamPath), exactOrigin(upstream));
  endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
  const local = new URL(exactOrigin(publicOrigin));
  const authority = new URL(exactOrigin(upstreamOrigin));
  const relayPath = checkedPath(path);
  const lookup = fixedLookup(upstreamIp);
  const { WebSocket, WebSocketServer } = wire;
  const open = ws => ws.readyState === WebSocket.OPEN;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  const channels = new Map();
  let viewers = 0, pending = 0, stopping = false;

  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(stopping ? 503 : 200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ok: !stopping, channels: channels.size, viewers, pending }));
    } else {
      res.writeHead(404, { "Cache-Control": "no-store" }).end();
    }
  });

  function idle(channel) {
    if (channel.closed || channel.peers.size || channel.waiting.size || channel.idleTimer) return;
    channel.idleTimer = setTimeout(() => dispose(channel), idleMs);
    channel.idleTimer.unref();
  }

  function release(channel, waiter) {
    if (!channel.waiting.delete(waiter)) return false;
    pending--;
    waiter.socket.off("close", waiter.onClose);
    return true;
  }

  function dispose(channel, status = 503, code = 1012) {
    if (channel.closed) return;
    channel.closed = true;
    channels.delete(channel.code);
    clearTimeout(channel.readyTimer);
    clearTimeout(channel.idleTimer);
    for (const waiter of channel.waiting) {
      release(channel, waiter);
      refuse(waiter.socket, status);
    }
    for (const peer of channel.peers.keys()) {
      closePeer(peer, code, code === forceCloseCode ? "Race closed" : "Upstream unavailable");
    }
    channel.poses.clear();
    channel.bootstrap = null;
    channel.upstream.terminate();
  }

  function closePeer(peer, code, reason) {
    if (!open(peer)) return;
    const deadline = setTimeout(() => peer.terminate(), 1000);
    deadline.unref();
    peer.once("close", () => clearTimeout(deadline));
    peer.close(code, reason);
  }

  function send(peer, payload, binary = false) {
    if (!open(peer)) return;
    if (peer.bufferedAmount + (binary ? payload.length : Buffer.byteLength(payload)) > maxBufferedBytes) {
      closePeer(peer, 1013, "Slow spectator");
      return;
    }
    peer.send(payload, { binary }, error => { if (error) peer.terminate(); });
  }

  function readPoses(channel, bytes) {
    const at = performance.now();
    let changed = false;
    for (let offset = 0; offset + 2 <= bytes.length;) {
      const size = bytes.readUInt16LE(offset);
      offset += 2;
      if (!size || offset + size > bytes.length) break;
      const { ok, packet, info } = wire.decodeState(bytes.subarray(offset, offset + size), channel.memory);
      offset += size;
      if (!ok || packet.trackId !== channel.trackId) continue;
      const id = packet.peerId;
      if (!channel.poses.has(id) && channel.poses.size >= maxDrivers) {
        for (const [key, pose] of channel.poses) {
          if (at - pose.at > poseTtlMs) channel.poses.delete(key);
        }
        if (channel.poses.size >= maxDrivers) continue;
      }
      if (info) channel.memory.set(id, info);
      channel.poses.set(id, { packet, at });
      changed = true;
    }
    if (changed) channel.bootstrap = null;
  }

  function latestPoses(channel) {
    const at = performance.now();
    if (channel.bootstrap && at < channel.bootstrap.expires) return channel.bootstrap.bytes;
    const packets = [];
    let length = 0, expires = Infinity;
    for (const [id, pose] of channel.poses) {
      if (at - pose.at >= poseTtlMs) { channel.poses.delete(id); continue; }
      const encoded = wire.encodeState(pose.packet, wire.stateInfoJson(pose.packet));
      if (!encoded?.byteLength || encoded.byteLength > 4096 || length + encoded.byteLength + 2 > maxBatchBytes) continue;
      const header = Buffer.allocUnsafe(2);
      header.writeUInt16LE(encoded.byteLength);
      packets.push(header, Buffer.from(encoded));
      length += encoded.byteLength + 2;
      expires = Math.min(expires, pose.at + poseTtlMs);
    }
    const bytes = length ? Buffer.concat(packets, length) : null;
    channel.bootstrap = { bytes, expires };
    return bytes;
  }

  function full(channel, compact) {
    if (compact) return channel.compactFull ??= JSON.stringify(channel.frame);
    if (!channel.legacyFull) {
      const { timingSeq: _sequence, ...frame } = channel.frame;
      channel.legacyFull = JSON.stringify(frame);
    }
    return channel.legacyFull;
  }

  function admit(channel, waiter) {
    if (!release(channel, waiter) || waiter.socket.destroyed) return;
    if (viewers >= maxViewers) return refuse(waiter.socket, 429);
    wss.handleUpgrade(waiter.req, waiter.socket, waiter.head, peer => {
      viewers++;
      channel.peers.set(peer, { compact: waiter.compact, timingOnly: waiter.timingOnly, alive: true });
      peer.on("pong", () => { const state = channel.peers.get(peer); if (state) state.alive = true; });
      peer.on("message", () => closePeer(peer, 1008, "Read-only feed"));
      peer.on("error", () => peer.terminate());
      peer.on("close", () => { if (channel.peers.delete(peer)) viewers--; idle(channel); });
      send(peer, full(channel, waiter.compact));
      if (!waiter.timingOnly) {
        const bytes = latestPoses(channel);
        if (bytes) send(peer, bytes, true);
      }
    });
  }

  function readUpstream(channel, bytes, binary) {
    if (channel.closed) return;
    if (binary) {
      if (!channel.frame || !bytes.length || bytes.length > maxBatchBytes) return;
      // Send native poses immediately. Build the next joiner's snapshot after fanout.
      for (const [peer, state] of channel.peers) if (!state.timingOnly) send(peer, bytes, true);
      readPoses(channel, bytes);
      return;
    }
    let packet;
    try { packet = JSON.parse(bytes.toString()); } catch { return; }
    if (packet?.type === "closed" && channel.frame) {
      channel.ending = true;
      if (packet.reason === "force-close") channel.forceClosed = true;
      let timingOnly;
      for (const [peer, state] of channel.peers) {
        if (state.timingOnly && packet.nextWatch !== undefined) {
          const { nextWatch: _nextWatch, ...notice } = packet;
          send(peer, timingOnly ??= JSON.stringify(notice));
        } else send(peer, bytes);
      }
      return;
    }
    const frame = channel.decode(packet);
    if (!frame || channel.ending) return;
    if (channel.frame && (channel.frame.raceId !== frame.raceId || channel.trackId !== frame.trackId)) {
      // Preserve native metadata across the lobby-to-start transition. State positions expire normally.
      channel.poses.clear();
      channel.bootstrap = null;
      if (channel.trackId !== frame.trackId) channel.memory = new wire.StateInfoMemory();
    }
    channel.frame = frame;
    channel.trackId = frame.trackId;
    channel.lastAt = performance.now();
    channel.compactFull = channel.legacyFull = null;
    clearTimeout(channel.readyTimer);
    for (const [peer, state] of channel.peers) send(peer, state.compact ? bytes : full(channel, false));
    for (const waiter of channel.waiting) admit(channel, waiter);
  }

  function openChannel(code) {
    const url = new URL(endpoint);
    url.searchParams.set("code", code);
    url.searchParams.set("compact", "1");
    const remote = new WebSocket(url, { origin: authority.origin, headers: { Host: authority.host }, lookup,
      handshakeTimeout: connectMs, perMessageDeflate: false, maxPayload: 512 * 1024 });
    const channel = { code, upstream: remote, waiting: new Set(), peers: new Map(),
      memory: new wire.StateInfoMemory(), poses: new Map(), decode: createTimingDecoder() };
    channels.set(code, channel);
    channel.readyTimer = setTimeout(() => dispose(channel), connectMs);
    channel.readyTimer.unref();
    remote.on("message", (bytes, binary) => readUpstream(channel, bytes, binary));
    remote.on("unexpected-response", (_request, response) => {
      response.resume();
      dispose(channel, response.statusCode === 404 ? 404 : response.statusCode === 429 ? 429 : 503);
    });
    remote.on("close", code => dispose(channel, 503, code === forceCloseCode || channel.forceClosed ? forceCloseCode : 1012));
    remote.on("error", () => dispose(channel));
    return channel;
  }

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    if (stopping) return refuse(socket, 503);
    if (req.method !== "GET" || req.headers.origin !== local.origin || req.headers.host !== local.host) return refuse(socket, 403);
    if ((req.url?.length ?? 0) > 256 || !req.url?.startsWith("/") || req.url.startsWith("//")) return refuse(socket, 400);
    if (req.headers.upgrade?.toLowerCase() !== "websocket" || req.headers["sec-websocket-version"] !== "13" ||
        !/^[+/0-9A-Za-z]{22}==$/.test(req.headers["sec-websocket-key"] ?? "") || head.length > 1024) return refuse(socket, 400);
    let url;
    try { url = new URL(req.url, local.origin); } catch { return refuse(socket, 400); }
    const query = url.searchParams, code = query.get("code") ?? "";
    const timingOnly = query.get("timing") === "1", compact = query.get("compact") === "1";
    if (url.origin !== local.origin || url.pathname !== relayPath || url.hash ||
        query.size !== 1 + Number(timingOnly) + Number(compact) || !/^[\w-]{16}$/.test(code)) return refuse(socket, 404);
    let channel = channels.get(code);
    if (channel?.ending) return refuse(socket, 404);
    if (channel?.frame && performance.now() - channel.lastAt > staleMs) { dispose(channel); channel = undefined; }
    if (viewers + pending >= maxViewers || pending >= maxPending || (!channel && channels.size >= maxChannels)) return refuse(socket, 429);
    if (!channel) channel = openChannel(code);
    clearTimeout(channel.idleTimer);
    channel.idleTimer = null;
    const waiter = { socket, req, head, timingOnly, compact, onClose: () => { release(channel, waiter); idle(channel); } };
    channel.waiting.add(waiter);
    pending++;
    socket.once("close", waiter.onClose);
    if (channel.frame) admit(channel, waiter);
  });

  const heartbeat = setInterval(() => {
    for (const channel of channels.values()) {
      if (channel.frame && performance.now() - channel.lastAt > staleMs) { dispose(channel); continue; }
      for (const [peer, state] of channel.peers) {
        if (!open(peer) || !state.alive) { peer.terminate(); continue; }
        state.alive = false;
        peer.ping();
      }
    }
  }, Math.min(heartbeatMs, staleMs));
  heartbeat.unref();

  return { server, close: () => {
    stopping = true;
    clearInterval(heartbeat);
    for (const channel of channels.values()) dispose(channel);
    return Promise.all([new Promise(resolve => server.close(resolve)), new Promise(resolve => {
      const deadline = setTimeout(() => { for (const peer of wss.clients) peer.terminate(); }, 500);
      deadline.unref();
      wss.close(() => { clearTimeout(deadline); resolve(); });
    })]);
  } };
}

const require = createRequire(import.meta.url);
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const env = process.env;
  const wire = require(env.RACE_RELAY_RUNTIME ? resolve(env.RACE_RELAY_RUNTIME) : "../race-runtime.cjs");
  const installedDecoder = new URL("../web/control/race-timing.mjs", import.meta.url);
  const decoderUrl = env.RACE_RELAY_DECODER ? pathToFileURL(resolve(env.RACE_RELAY_DECODER)) :
    existsSync(installedDecoder) ? installedDecoder : new URL("./ui/live-timing.mjs", import.meta.url);
  const { createTimingDecoder } = await import(decoderUrl.href);
  const { server, close } = createBroadcastRelay({ wire, createTimingDecoder,
    publicOrigin: env.RACE_RELAY_PUBLIC, upstream: env.RACE_RELAY_UPSTREAM,
    upstreamOrigin: env.RACE_RELAY_UPSTREAM_ORIGIN, upstreamIp: env.RACE_RELAY_UPSTREAM_IP,
    path: env.RACE_RELAY_PATH, upstreamPath: env.RACE_RELAY_UPSTREAM_PATH });
  server.listen(Number(env.RACE_RELAY_PORT || 4092), env.RACE_RELAY_HOST || "127.0.0.1");
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => { void close(); });
}
