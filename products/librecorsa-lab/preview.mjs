import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRaceWall } from "./racewall/server.mjs";
import { createRaceControl } from "./racewall/control.mjs";
import { createRacePass } from "./racewall/pass.mjs";
import { createDriverNumbers } from "./racewall/driver-numbers.mjs";
import { driverSocketPath } from "./racewall/multiplayer.mjs";
import { eventCircuitIds, loadSafetyLayouts } from "./racewall/race-safety.mjs";
import { broadcastApi } from "./racewall/broadcast-feed.mjs";

const candidate = path.join(import.meta.dirname, "web");
const defaultDist = existsSync(candidate) ? candidate
  : path.resolve(import.meta.dirname, "../../outputs/librecorsa-lab/web");
const contentTypes = new Map([
  [".html","text/html; charset=utf-8"],[".js","text/javascript; charset=utf-8"],[".mjs","text/javascript; charset=utf-8"],[".css","text/css; charset=utf-8"],
  [".webmanifest","application/manifest+json"],[".json","application/json"],[".glb","model/gltf-binary"],[".wasm","application/wasm"],
  [".png","image/png"],[".svg","image/svg+xml"],[".webp","image/webp"],[".jpg","image/jpeg"],
  [".ico","image/x-icon"],[".woff2","font/woff2"],[".txt","text/plain; charset=utf-8"],
  [".md","text/plain; charset=utf-8"],[".wav","audio/wav"],[".ogg","audio/ogg"],[".zip","application/zip"],
]);
export const mount = "/toy/librecorsa-lab/";
export const driveMount = "/drive/";
export const watchMount = "/watch/";
const controlMount = "/race-control/";
const lobbyAudioPath = "media/lobby-audio-check.m4a";
const driverNumberPath = "/api/race/driver-number";
const json = (res, status, body) => res.writeHead(status, { "content-type": "application/json; charset=utf-8",
  "cache-control": "private, no-store", "x-content-type-options": "nosniff" }).end(JSON.stringify(body));

async function driverNumberRequest(req, res, { origin, pass, numbers }) {
  if (!origin) return json(res, 200, { required: false });
  if (!pass || !numbers) return json(res, 503, { error: "参赛登录服务暂不可用。" });
  const method = req.method;
  if (method !== "GET" && method !== "POST") return json(res, 405, { error: "请求方式不支持。" });
  if (method === "POST" && (req.headers.origin !== origin ||
      req.headers["content-type"]?.split(";")[0] !== "application/json")) return json(res, 403, { error: "请在比赛服内确认车号。" });
  const driver = await pass.authenticatedDriver(req);
  if (!driver) return json(res, method === "GET" ? 200 : 401, { authenticated: false });
  const profile = () => ({ authenticated: true, name: driver.name, carNumber: numbers.get(driver.subject), taken: numbers.taken() });
  if (method === "GET") return json(res, 200, profile());
  let body = "";
  for await (const part of req) {
    body += part.toString("utf8");
    if (body.length > 256) return json(res, 413, { error: "选号请求过长。" });
  }
  let input;
  try { input = JSON.parse(body); } catch { return json(res, 400, { error: "选号请求无效。" }); }
  if (!input || typeof input !== "object" || Object.keys(input).length !== 1) return json(res, 400, { error: "请选择车号。" });
  const { status, error } = numbers.claim(driver.subject, input.carNumber);
  return json(res, status, { ...profile(), ...(error && { error }) });
}

function acceptsGzip(header = "") {
  // Explicit refusal takes precedence over a wildcard.
  let wildcard = false;
  for (const entry of header.toLowerCase().split(",")) {
    const [coding, ...args] = entry.trim().split(/\s*;\s*/);
    const q = args.find(arg => /^q\s*=/.test(arg));
    const weight = q == null ? 1 : Number(q.split("=")[1]);
    if (coding === "gzip") return weight > 0 && weight <= 1;
    if (coding === "*") wildcard = weight > 0 && weight <= 1;
  }
  return wildcard;
}

function audioRange(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (!match || !size || (!match[1] && !match[2])) return null;
  const [, first, last] = match;
  if (!first) {
    const suffix = Number(last);
    return suffix ? { start: Math.max(0, size - suffix), end: size - 1 } : null;
  }
  const start = Number(first), end = Math.min(last ? Number(last) : size - 1, size - 1);
  return start <= end ? { start, end } : null;
}

export function createPreview(folder = defaultDist, {
  publicOrigin = null, now = Date.now, release = "local",
  source = path.resolve(folder, "../PITWALL-Race-source.zip"),
  registry = null, controlOnly = false, pass = null, driverNumbers = null,
} = {}) {
  const base = path.resolve(folder);
  if (publicOrigin !== null && publicOrigin !== "https://race.pitwallf1.tech") throw Error("Invalid Race Wall site origin");
  const raceWall = createRaceWall({ publicOrigin, now });
  const publicHost = publicOrigin ? new URL(publicOrigin).host : "";
  const runtime = path.resolve(base, "../race-runtime.cjs");
  // Without the runtime argument, a local control page can only retrieve a relay
  // that the game server already created. Its listener never owns that relay.
  const relay = controlOnly ? registry?.attachRelay?.() : registry?.attachRelay?.(
    existsSync(runtime) ? createRequire(import.meta.url)(runtime) : null,
    existsSync(runtime) ? loadSafetyLayouts(base, eventCircuitIds) : undefined);
  const server = createServer({ requestTimeout: 8000, headersTimeout: 5000, keepAliveTimeout: 3000 }, async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      const host = request.headers.host || "";
      const local = /^(localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(host);
      const hosted = Boolean(publicHost && host === publicHost && !controlOnly);
      if ((!local && host !== publicHost) || (controlOnly && !local)) {
        response.writeHead(400).end("Invalid host");
        return;
      }
      if (hosted && pass && await pass.handle(request, response, url)) return;
      if (!controlOnly && url.pathname === driverNumberPath) {
        if (publicOrigin && !hosted) return json(response, 403, { error: "请使用比赛服地址。" });
        try { await driverNumberRequest(request, response, { origin: publicOrigin, pass, numbers: driverNumbers }); }
        catch (error) { json(response, 503, { error: error.status === 503 ? error.message : "车号服务暂不可用，请稍后重试。" }); }
        return;
      }
      if (controlOnly && registry && await registry.manage(request, response, url)) return;
      if (hosted && registry && await registry.manage(request, response, url, { web: true })) return;
      if (!controlOnly && (registry?.public(request, response, url) || await raceWall(request, response, url))) return;
      if (!["GET","HEAD"].includes(request.method)) {
        response.writeHead(405,{allow:"GET, HEAD"}).end();
        return;
      }
      if (url.pathname === "/healthz") {
        response.writeHead(200, {"content-type":"application/json", "cache-control":"no-store"});
        response.end(request.method === "HEAD" ? "" : JSON.stringify({ ok: true, service: "pitwall-race", release }));
        return;
      }
      if (url.pathname === "/" && !controlOnly) {
        response.writeHead(302, { location: (hosted ? driveMount : mount+"index.html") + url.search }).end();
        return;
      }
      if (["/drive", "/watch", "/engineer", "/about", "/results"].includes(url.pathname) || (hosted && url.pathname === "/race-control")) {
        response.writeHead(302, { location: url.pathname+"/" + url.search }).end();
        return;
      }
      const hostedControl = hosted && url.pathname.startsWith(controlMount);
      const clean = controlOnly ? "control/" + url.pathname.slice(1)
        : hostedControl ? "control/" + url.pathname.slice(controlMount.length)
        : url.pathname.startsWith(watchMount) ? url.pathname.slice(watchMount.length)
        : url.pathname.startsWith(driveMount) ? url.pathname.slice(driveMount.length)
        : url.pathname.startsWith(mount) ? url.pathname.slice(mount.length) : url.pathname.slice(1);
      const relative = decodeURIComponent(clean.endsWith("/") ? clean + "index.html" : clean) || "index.html";
      const space = path.resolve(base, "control") + path.sep;
      const sourceRequest = relative === "source/PITWALL-Race-source.zip";
      const file = sourceRequest ? source : path.resolve(base, relative);
      if ((!sourceRequest && !file.startsWith(base+path.sep)) || relative.includes("\0")) throw Error("Outside package");
      const inControl = process.platform === "win32"
        ? file.toLowerCase().startsWith(space.toLowerCase())
        : file.startsWith(space);
      if (inControl !== (controlOnly || hostedControl)) throw Error("Outside permitted service");
      if (file.toLowerCase().endsWith(".glb.gz")) throw Error("Internal representation");
      const variants = file.endsWith(".glb") && existsSync(file + ".gz");
      const gzip = variants && !request.headers.range && acceptsGzip(request.headers["accept-encoding"]);
      const payload = gzip ? file + ".gz" : file;
      const stat = statSync(payload);
      if (!stat.isFile()) throw Error("Missing file");
      const lobbyAudio = relative === lobbyAudioPath;
      const etag = '"' + stat.size.toString(16) + "-" + Math.floor(stat.mtimeMs).toString(16) + (gzip ? "-gz" : "") + '"';
      const headers = {
        "content-type": lobbyAudio ? "audio/mp4" : contentTypes.get(path.extname(file)) || "application/octet-stream",
        "cache-control": "no-cache",
        ...(variants && { vary: "Accept-Encoding" }),
        ...(gzip && { "content-encoding": "gzip" }),
        "etag": etag,
        "x-content-type-options": "nosniff",
        "referrer-policy": inControl ? "same-origin" : "no-referrer",
        "content-security-policy": inControl
          ? "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self' https://pitwallf1.tech"
          : relative.startsWith("engineer/") || relative.startsWith("about/")
          ? "default-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'none'"
          : "frame-ancestors 'self'; object-src 'none'; base-uri 'self'",
        ...(sourceRequest && { "content-disposition": 'attachment; filename="PITWALL-Race-source.zip"' }),
        ...(lobbyAudio && { "accept-ranges": "bytes" }),
      };
      if (request.headers["if-none-match"] === etag) {
        response.writeHead(304, headers).end();
        return;
      }
      const requestedRange = request.headers.range, ifRange = request.headers["if-range"];
      let range;
      // Media playback needs single byte ranges. Ignore unsupported units or multipart requests.
      if (lobbyAudio && request.method === "GET" && typeof requestedRange === "string" && /^bytes=/i.test(requestedRange) &&
          !requestedRange.includes(",") && (ifRange === undefined || ifRange === etag)) {
        range = audioRange(requestedRange, stat.size);
        if (!range) {
          response.writeHead(416, { ...headers, "content-range": `bytes */${stat.size}`, "content-length": 0 }).end();
          return;
        }
      }
      response.writeHead(range ? 206 : 200, range ? {
        ...headers, "content-range": `bytes ${range.start}-${range.end}/${stat.size}`, "content-length": range.end - range.start + 1,
      } : { ...headers, "content-length": stat.size });
      if (request.method === "HEAD") response.end();
      else {
        const stream = createReadStream(payload, range).on("error", () => response.destroy());
        response.once("close", () => stream.destroy());
        stream.pipe(response);
      }
    } catch {
      if (response.headersSent) response.destroy();
      else response.writeHead(404, { "content-type":"text/plain; charset=utf-8" }).end("File not found");
    }
  });
  if (relay) {
    server.on("upgrade", async (req, socket, head) => {
      socket.on("error", () => socket.destroy());
      try {
        if (!req.url?.startsWith("/") || req.url.startsWith("//")) { socket.destroy(); return; }
        const url = new URL(req.url, "http://localhost");
        // The desk may subscribe to timing snapshots or patches, never car poses.
        if (controlOnly && (url.pathname !== broadcastApi || url.searchParams.get("timing") !== "1" ||
            url.searchParams.size !== 2 + Number(url.searchParams.get("compact") === "1"))) {
          socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
          return;
        }
        const host = req.headers.host || "";
        const origin = publicOrigin ? (host === publicHost ? publicOrigin : null)
          : (/^(localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(host) && req.socket.remoteAddress === "127.0.0.1" ? "http://" + host : null);
        let driver = null;
        if (publicOrigin && origin && req.headers.origin === origin && url.pathname === driverSocketPath &&
            url.searchParams.get("peer") !== "peer_ai_runner") {
          const identity = await pass?.authenticatedDriver(req);
          const number = identity && driverNumbers?.get(identity.subject);
          if (identity && number != null) driver = { ...identity, carNumber: number };
        }
        if (!socket.destroyed && !relay.upgrade(req, socket, head, url, origin, { requireDriver: Boolean(publicOrigin), driver })) socket.destroy();
      } catch {
        if (!socket.destroyed) socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      }
    });
    if (!controlOnly) server.on("close", () => relay.close());
  }
  return server;
}

if (process.argv[1] && existsSync(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const port = Number(process.argv[2] || 4282);
  if (!Number.isInteger(port) || (port !== 0 && port < 1024) || port > 65535) throw Error("Invalid local port");
  if (!existsSync(path.join(defaultDist, "index.html"))) throw Error("Missing web/index.html. Build the game or extract the complete package.");
  const publicOrigin = process.env.RACE_PUBLIC_ORIGIN || null;
  const pass = publicOrigin ? createRacePass({ origin: publicOrigin }) : null;
  const stateFile = process.env.RACE_STATE_FILE || null;
  if (publicOrigin && !stateFile) throw Error("Missing persistent Race Control state path");
  const driverNumbers = stateFile ? createDriverNumbers(path.join(path.dirname(stateFile), "driver-numbers.json")) : null;
  const approvedRelay = "wss://collector.pitwallf1.tech/api/pitwall-race-relay";
  const registry = createRaceControl({
    file: stateFile,
    publicOrigin: publicOrigin || (port ? "http://127.0.0.1:" + port : null),
    pass,
    relayWebSocket: publicOrigin === "https://race.pitwallf1.tech" && process.env.RACE_SPECTATOR_RELAY_URL === approvedRelay
      ? approvedRelay : null,
  });
  const preview = createPreview(defaultDist, { publicOrigin, registry, pass, driverNumbers, release: process.env.RACE_RELEASE || "local" });
  preview.listen(port, "127.0.0.1", () => {
    const url = "http://127.0.0.1:" + preview.address().port + mount + "index.html";
    console.log(url);
    if (process.argv.includes("--open") && process.platform === "win32") {
      execFile("rundll32.exe", ["url.dll,FileProtocolHandler", url], { windowsHide: true }, error => {
        if (error) console.log("Open the URL above in your browser.");
      });
    }
  });
  const controlPort = Number(!publicOrigin && process.argv.includes("--control") ? port + 1 : 0);
  if (controlPort) {
    if (!Number.isInteger(controlPort) || controlPort < 1024 || controlPort > 65535 || controlPort === port) throw Error("Invalid control port");
    const control = createPreview(defaultDist, { registry, controlOnly: true });
    control.listen(controlPort, "127.0.0.1", () => console.log("Race Control loopback: http://127.0.0.1:" + controlPort + "/"));
  }
}
