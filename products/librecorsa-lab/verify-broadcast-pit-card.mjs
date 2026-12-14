import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const here = import.meta.dirname;
const upstream = path.resolve(process.argv[2] ?? path.join(here, "../../.sites-runtime/librecorsa-study-20261127/port"));
const require = createRequire(path.join(upstream, "package.json"));
const { transformSync } = require("esbuild");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const file = new URL("./racewall/broadcast-pit.tsx", import.meta.url);
const { code } = transformSync(readFileSync(file, "utf8"), { loader: "tsx", format: "cjs" });
const fixture = { exports: {} };
new Function("module", "exports", "require", code)(fixture, fixture.exports, require);
const { BroadcastPitCard, pickBroadcastPit } = fixture.exports;
const now = 20_000;
const completed = { id: "driver-a", code: "A01", name: "Driver A", position: 3,
  pitTiming: { startedAt: 10_000, finishedAt: 19_000, laneMs: 9000, serviceMs: 1650, servicing: false } };
const active = { id: "driver-b", code: "B01", name: "Driver B", position: 14,
  pitTiming: { startedAt: 18_200, finishedAt: null, laneMs: 1800, serviceMs: null, servicing: true } };

assert.equal(pickBroadcastPit([completed, active], completed.id, now)?.row.id, completed.id);
assert.equal(pickBroadcastPit([completed, active], null, now)?.row.id, active.id);
assert.equal(pickBroadcastPit([completed], null, now + 6999)?.row.id, completed.id);
assert.equal(pickBroadcastPit([completed], null, now + 7000), null);
assert.equal(pickBroadcastPit([active], active.id, null), null);
assert.equal(pickBroadcastPit([active], active.id, active.pitTiming.startedAt - 1), null);

const render = (props) => renderToStaticMarkup(React.createElement(BroadcastPitCard, props));
assert.equal(render({ rows: [], serverTime: now }), "");
assert.match(render({ rows: [completed, active], followingId: active.id, serverTime: now }),
  /data-pit-driver="driver-b" data-pit-phase="service".*?data-pit-lane="true">1\.8 s.*?data-pit-service="true">—/s);
assert.match(render({ rows: [completed], serverTime: now }),
  /data-pit-driver="driver-a" data-pit-phase="exited".*?data-pit-lane="true">9\.0 s.*?data-pit-service="true">1\.7 s/s);
const bad = { ...active, pitTiming: { ...active.pitTiming, laneMs: -1, serviceMs: Infinity } };
assert.match(render({ rows: [bad], serverTime: now }), /data-pit-lane="true">—.*?data-pit-service="true">—/s);
console.log(JSON.stringify({ ok: true, followedPriority: true, staleAndFutureHidden: true, serverValuesOnly: true }));
