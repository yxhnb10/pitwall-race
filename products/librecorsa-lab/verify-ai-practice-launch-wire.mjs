import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { defaults } from "./racewall/control.mjs";
import { createRaceRelay } from "./racewall/multiplayer.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";

const base = resolve(process.argv[2]), proofFile = resolve(process.argv[3] ?? `${base}/ai-practice-launch-wire-result.json`);
const runtime = createRequire(import.meta.url)(resolve(base, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(resolve(base, "web"));
const results = [];
for (const [trackId, layout] of Object.entries(layouts)) {
  const event = { active: true, revision: 1, code: randomBytes(12).toString("base64url"), preset: {
    ...defaults, mode: "drill", sessionType: "practice", segment: "FP1", durationMinutes: 4, trackId,
    race: { ...defaults.race, opponents: 4, damage: "off" },
  } };
  let t = 1_800_000_000_000;
  const relay = createRaceRelay(runtime, { event: () => event, layouts, now: () => t });
  const server = createServer();
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  server.on("upgrade", (req, socket, head) => {
    if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
  });
  const url = new URL("/api/race-session", origin.replace("http:", "ws:"));
  url.search = new URLSearchParams({ event: event.code, peer: "peer_ai_runner", token: randomBytes(18).toString("hex"),
    v: runtime.PROTOCOL_VERSION, pv: "2" });
  const runner = new runtime.WebSocket(url, { origin });
  let room, ack;
  runner.on("error", () => {});
  runner.on("message", (data, binary) => {
    if (binary) return;
    const packet = JSON.parse(data);
    if (packet.t === "drill") room = packet.room;
    if (packet.t === "drill-pong") ack = packet.at;
  });
  const until = async (predicate, label) => {
    for (let i = 0; i < 250; i++) {
      if (predicate()) return;
      await delay(5);
    }
    throw Error(`${label}: ${JSON.stringify(relay.inspect().drivers.map(d => [d.id, d.timedPit, d.practiceLaunch, d.practiceGridDrop]))}`);
  };
  const send = obj => runner.send(JSON.stringify(obj));
  const current = () => relay.inspect();
  const d = grid => current().drivers.find(row => row.grid === grid);
  const L = layout.length;
  const wrap = s => ((s % L) + L) % L;
  function road(raw, side = 0, speed = 108) {
    const s = wrap(raw), index = Math.max(0, layout.samples.findLastIndex(row => row.s <= s)), a = layout.samples[index], b = layout.samples[index+1] ?? { ...layout.samples[0], s: L };
    const f = Math.max(0, Math.min(1, (s - a.s)/(b.s - a.s))), forward = [a.t[0], a.t[2]];
    return { s, pos: a.p.map((n, i) => n + (b.p[i] - n) * f + (i === 0 ? side * forward[1] : i === 2 ? -side * forward[0] : 0)),
      speed, forward };
  }
  const gridPose = (bay, speed = 0) => ({ s:bay.s, pos:[bay.x,bay.y,bay.z], speed, forward:[Math.sin(bay.yawRad),Math.cos(bay.yawRad)] });
  const pitPose = box => ({ s:wrap(layout.entryS + box.m), pos:[box.x,box.y,box.z], speed:0, forward:[box.sin,box.cos] });
  async function batch(poses, step = 250) {
    t += step;
    runner.pong();
    send({ t:"drill-frame", id:current().raceId, cars:poses.map((p, idx)=>({ ...p, grid:idx+1, dist:0, cmp:"soft", hazard:false })) });
    send({ t:"drill-ping", at:t });
    await until(()=>ack===t, "frame acknowledgement");
  }
  try {
    await until(() => room?.mode === "drill", "operator room");
    send({t:"drill-ready",count:4});
    await until(() => current().drivers.every(row => row.ready), "field ready");
    relay.command({action:"live-start",liveRevision:current().revision,raceId:null},"QA");
    const start = current().startsAt;
    t = start + 4*60_000 - 850;
    const at = s => [road(s,-3), road(s,0), road(s,3), pitPose(layout.serviceBoxes[3])];
    for (const m of [-47,-33,-18,-6,6,16]) await batch(at(m));
    await until(() => current().phase === "finished" && [1,2,3].every(i => d(i).practiceLaunch?.phase === "return-to-grid"), "three genuine flag crossings and frozen session");
    assert.equal(d(4).practiceLaunch, undefined);
    assert.equal(d(4).timedPit.box, 4);
    assert([1,2,3].every(i => d(i).timedPit === null && !d(i).returnedToPit));
    const frozen = current().drivers.map(row => [row.id,row.bestLapMs,row.validLaps]);
    for (let s=24;s<L-245;s+=9) await batch(at(s));
    const targets = [1,2,3].map(i => d(i).practiceLaunch.target);
    assert.equal(new Set(targets.map(v=>v.slot)).size,3);
    const grid = targets.slice(0,2).map(bay=>gridPose(bay));
    for (let s=L-245;s<L;s+=7) await batch([1,2,3].map((i)=>{
      const bay=targets[i-1];
      return i<3 && s>=bay.s-5 ? grid[i-1] : road(s,i===1?-3:i===2?0:3,95);
    }).concat(pitPose(layout.serviceBoxes[3])));
    for (let i=0;i<4;i++) await batch([...grid,road(2+i*3,3,30),pitPose(layout.serviceBoxes[3])]);
    assert.deepEqual([d(1).practiceLaunch.phase,d(2).practiceLaunch.phase],["ready","ready"]);
    assert(d(3).practiceGridDrop===5 && d(3).practiceLaunch.phase === "penalized");
    assert(current().practiceGrid.filter(b=>["ai_1","ai_2"].includes(b.occupiedBy)).length===2);
    // Dwell indefinitely until the actual native driver chooses to launch.
    for(let i=0;i<9;i++) await batch([...grid,road(13+i*2,3,28),pitPose(layout.serviceBoxes[3])]);
    const headings=targets.slice(0,2).map(b=>[Math.sin(b.yawRad),Math.cos(b.yawRad)]), launchSide=targets.slice(0,2)
      .map((b,i)=>{
        const p=road(b.s).pos, [fwdX,fwdZ]=headings[i];
        return (b.x-p[0])*fwdZ-(b.z-p[2])*fwdX;
      });
    for(let n=1;n<38;n+=1) await batch(targets.slice(0,2).map((b,i)=>road(b.s+n,launchSide[i],18)).concat(road(35,3),pitPose(layout.serviceBoxes[3])),160);
    assert([1,2].every(i=>d(i).practiceLaunch?.phase === "return-to-pit" && d(i).timedPit?.box===i));
    assert(current().practiceGrid.every(b=>b.occupiedBy==null));
    assert.equal(current().results.final,true);
    for(let n=0;n<6;n++) await batch(layout.serviceBoxes.slice(0,4).map(pitPose));
    await until(()=>current().drivers.every((row,i)=>row.returnedToPit && row.timedPit?.box===i+1 && row.timedPit.state==="parked"),"four home bays verified");
    assert.deepEqual(current().drivers.map(row=>[row.id,row.bestLapMs,row.validLaps]),frozen);
    assert(d(1).practiceGridDrop==null && d(2).practiceGridDrop==null);
    results.push({ trackId, launchCars:2, freeAndDistinctBays:targets.map(x=>x.slot), distanceFromActualPoses:true,
      noExtraScoredLaps:true, extraCrossingGridDrop:d(3).practiceGridDrop, inPitAtFlagExcluded:true, parkedCars:4 });
  } finally {
    runner.terminate();
    relay.close();
    await new Promise(done=>server.close(done));
  }
}
const proof = {ok:true, results};
await writeFile(proofFile,JSON.stringify(proof,null,2)+"\n");
console.log(JSON.stringify(proof));
