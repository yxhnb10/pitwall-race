import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";

const issuer = "https://pitwallf1.tech";
const control = "/race-control/";
const flows = {
  control: { client: "pitwall-race-control", callback: "/auth/pitwall/callback", start: "/auth/pitwall/start", home: control,
    sessionCookie: "__Host-pitwall_race_pass", stateCookie: "__Host-pitwall_race_pass_state", access: "race-control-access", capacity: 80 },
  driver: { client: "pitwall-race-driver", callback: "/auth/pitwall/driver-callback", start: "/auth/pitwall/driver-start", home: "/drive/",
    sessionCookie: "__Host-pitwall_driver_pass", stateCookie: "__Host-pitwall_driver_pass_state", access: "race-driver-access", capacity: 512 },
};
// Use the loopback listener behind the public main site, not the independent staging listener.
const internal = "http://127.0.0.1:4182/api/auth/pass/";
const encryptedInternal = "https://127.0.0.1:4442/api/auth/pass/";
const random = () => randomBytes(32).toString("base64url");
const valid = value => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const hash = value => createHash("sha256").update(value).digest("base64url");
const cookie = (name, value, age) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`;
const readCookie = (req, name) => (req.headers.cookie || "").split(/;\s*/).find(c => c.startsWith(name + "="))?.slice(name.length + 1);
const bounce = (res, location, cookies = []) => res.writeHead(303, {
  location, "cache-control": "no-store", "referrer-policy": "no-referrer", ...(cookies.length && { "set-cookie": cookies }),
}).end();
const failure = (status, message) => Object.assign(Error(message), { status });
const eventPattern = /^[A-Za-z0-9_-]{16}$/;

async function driverReturn(req) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") return null;
  let body = "";
  for await (const part of req) {
    body += part.toString("utf8");
    if (body.length > 128) return null;
  }
  const params = new URLSearchParams(body), event = params.get("event");
  if (!params.size) return flows.driver.home;
  if (params.size === 1 && params.get("page") === "results") return "/results/";
  if (params.size !== 1 || !eventPattern.test(event ?? "")) return null;
  return flows.driver.home + "?" + new URLSearchParams({ event });
}

// This CA is scoped to the two loopback Pass requests. Node still checks the
// certificate chain, expiry and 127.0.0.1 IP SAN on every fresh TLS connection.
function privateOriginFetcher(ca) {
  return (url, options) => new Promise((resolve, reject) => {
    const request = httpsRequest(url, {
      method: options.method, headers: { ...options.headers, host: "pitwallf1.tech" },
      // Explicitly keep SNI empty: Node otherwise derives it from the canonical
      // Host header and checks that DNS name instead of the URL's loopback IP.
      ca, rejectUnauthorized: true, servername: "", agent: false, signal: options.signal,
    }, response => {
      const parts = []; let size = 0;
      response.on("error", reject);
      response.on("data", part => {
        size += part.length;
        if (size > 65536) request.destroy(Error("Pass origin response too large"));
        else parts.push(part);
      });
      response.on("end", () => {
        try {
          const status = response.statusCode;
          if (status >= 300 && status < 400) throw Error("Pass origin redirect refused");
          const headers = Object.entries(response.headers).flatMap(([name, value]) =>
            value === undefined ? [] : [[name, Array.isArray(value) ? value.join(", ") : value]]);
          resolve(new Response([204, 205, 304].includes(status) ? null : Buffer.concat(parts), { status, headers }));
        } catch (error) { reject(error); }
      });
    });
    request.on("error", reject);
    request.end(options.body);
  });
}

export function createRacePass({ origin, fetcher, clock = Date.now, env = process.env }) {
  if (origin !== "https://race.pitwallf1.tech") throw Error("Unexpected Race Control Pass origin");
  const caPath = env.PITWALL_PASS_ORIGIN_TLS_CA;
  let endpoint = internal, transport = fetcher || fetch;
  if (caPath) {
    const ca = readFileSync(caPath);
    if (ca.length > 65536 || !new X509Certificate(ca).ca) throw Error("Invalid Pass origin CA");
    endpoint = encryptedInternal;
    transport = fetcher || privateOriginFetcher(ca);
  }
  const byRole = Object.fromEntries(Object.entries(flows).map(([role, flow]) => [role,
    { ...flow, role, sessions: new Map(), attempts: new Map(), limits: new Map() }]));
  const purge = (map, time) => { for (const [key, entry] of map) if (entry.expires <= time) map.delete(key); };
  const lookup = (req, flow = byRole.control) => {
    const { sessionCookie, sessions } = flow;
    const value = readCookie(req, sessionCookie);
    if (!valid(value)) return null;
    const key = hash(value), session = sessions.get(key);
    if (!session || session.expires <= clock()) { sessions.delete(key); return null; }
    return session;
  };
  const clear = (req, flow = byRole.control) => {
    const { sessionCookie, sessions } = flow;
    const value = readCookie(req, sessionCookie);
    if (valid(value)) sessions.delete(hash(value));
    return cookie(sessionCookie, "", 0);
  };
  async function internalRequest(route, data) {
    return transport(endpoint + route, {
      method: "POST", headers: { "content-type": "application/json" }, redirect: "error",
      body: JSON.stringify(data), signal: AbortSignal.timeout(5000),
    });
  }
  async function isAuthorized(session, flow) {
    if (!session || flow.sessions.get(session.key) !== session || session.expires <= clock()) return false;
    let body;
    try {
      const reply = await internalRequest(flow.access, { grant: session.grant });
      if (!reply.ok) throw Error("Access service unavailable");
      body = await reply.json();
      if (typeof body?.active !== "boolean") throw Error("Invalid access result");
    } catch { throw failure(503, flow.role === "driver" ? "暂时无法向主站核验参赛登录，请稍后重试。" : "暂时无法向主站核验裁判权限，请稍后重试。"); }
    return body.active && flow.sessions.get(session.key) === session && session.expires > clock();
  }
  return {
    lookup, clear,
    authorized: session => isAuthorized(session, byRole.control),
    async authenticatedDriver(req) {
      const session = lookup(req, byRole.driver);
      if (!await isAuthorized(session, byRole.driver)) return null;
      return { subject: session.subject, name: session.name };
    },
    async handle(req, res, url) {
      const flow = Object.values(byRole).find(f => url.pathname === f.start || url.pathname === f.callback);
      if (!flow) return false;
      const { start, callback, client, sessionCookie, stateCookie, sessions, attempts, limits, home } = flow;
      const redirect = origin + callback;
      if (url.pathname === start) {
        if (req.method !== "POST" || req.headers.origin !== origin) {
          res.writeHead(403, { "cache-control": "no-store" }).end("请从比赛服发起登录");
          return true;
        }
        const returnTo = flow.role === "driver" ? await driverReturn(req) : home;
        if (!returnTo) { bounce(res, home + "?pass=expired"); return true; }
        const time = clock();
        purge(attempts, time); purge(limits, time);
        const address = req.headers["x-real-ip"], peer = req.socket.remoteAddress || "";
        const ip = peer === "127.0.0.1" && typeof address === "string" && isIP(address) ? address : peer;
        const count = limits.get(ip);
        if (attempts.size >= 512 || (count?.count || 0) >= 15) { bounce(res, returnTo + (returnTo.includes("?") ? "&" : "?") + "pass=busy"); return true; }
        limits.set(ip, { expires: count?.expires || time + 60000, count: (count?.count || 0) + 1 });
        const old = readCookie(req, stateCookie);
        if (valid(old)) attempts.delete(hash(old));
        const state = random(), verifier = random();
        attempts.set(hash(state), { verifier, returnTo, expires: time + 600000 });
        const target = new URL("/api/auth/pass/authorize", issuer);
        target.search = new URLSearchParams({ client_id: client, redirect_uri: redirect,
          response_type: "code", state, code_challenge: hash(verifier), code_challenge_method: "S256" });
        bounce(res, target.href, [cookie(stateCookie, state, 600)]);
        return true;
      }
      const clearState = cookie(stateCookie, "", 0);
      const state = url.searchParams.get("state"), code = url.searchParams.get("code");
      if (req.method !== "GET" || url.searchParams.size !== 2 || !valid(state) || !valid(code) || readCookie(req, stateCookie) !== state) {
        bounce(res, home + "?pass=expired");
        return true;
      }
      const key = hash(state), attempt = attempts.get(key);
      attempts.delete(key);
      if (!attempt || attempt.expires <= clock()) {
        bounce(res, home + "?pass=expired", [clearState]); return true;
      }
      try {
        const reply = await internalRequest("exchange", {
          grant_type: "authorization_code", client_id: client, redirect_uri: redirect, code, code_verifier: attempt.verifier,
        });
        if (!reply.ok) throw Error("Exchange refused");
        const result = await reply.json(), time = clock();
        if (result.issuer !== issuer || !valid(result.subject) || !valid(result.grant) ||
            typeof result.name !== "string" || !result.name || result.name.length > 80 ||
            !Number.isSafeInteger(result.expiresAt) || result.expiresAt <= time) throw Error("Invalid Pass identity");
        purge(sessions, time);
        if (sessions.size >= flow.capacity) sessions.delete(sessions.keys().next().value);
        const raw = random(), sessionKey = hash(raw), expires = Math.min(result.expiresAt, time + 8 * 3600_000);
        clear(req, flow);
        sessions.set(sessionKey, { key: sessionKey, subject: result.subject, name: result.name, grant: result.grant, csrf: random(), expires });
        bounce(res, attempt.returnTo, [clearState, cookie(sessionCookie, raw, Math.max(1, Math.floor((expires - time) / 1000)))]);
      } catch { bounce(res, attempt.returnTo + (attempt.returnTo.includes("?") ? "&" : "?") + "pass=expired", [clearState]); }
      return true;
    },
  };
}
