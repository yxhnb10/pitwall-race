import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [upstreamPath, capturePath, reportPath] = process.argv.slice(2);
if (!upstreamPath) throw Error("Usage: node gamepad-check.mjs <LibreCorsa upstream> [XInput-capture.json] [result.json]");
const upstream = path.resolve(upstreamPath);
const { build } = createRequire(path.join(upstream, "package.json"))("esbuild");
const bundle = await build({
  absWorkingDir: upstream, tsconfig: path.join(upstream, "tsconfig.json"), write: false,
  bundle: true, format: "esm", platform: "node", target: "node22",
  stdin: {
    resolveDir: upstream, sourcefile: "gamepad-check.ts", loader: "ts",
    contents: String.raw`
import assert from "node:assert/strict";
import { DeviceInputReader, DEFAULT_WHEEL_SETTINGS, connectedPads } from "@/lib/input/device-input";
import { DEFAULT_PAD_BUTTONS } from "@/lib/input/bindings";
import { GamepadHaptics } from "@/lib/sim/gamepad-haptics";
import type { CarTelemetry } from "@/types/f1";

type Sample = {lx:number;ly:number;rx:number;ry:number;lt:number;rt:number;dpad:number;timeMs:number};
type Call = {effect:string; args:Record<string,number>};
const directions = [[1,12,"mfdUp"],[2,13,"mfdDown"],[4,14,"mfdPrev"],[8,15,"mfdNext"]] as const;
const neutral:Sample = {lx:0,ly:0,rx:0,ry:0,lt:0,rt:0,dpad:0,timeMs:0};
function mapped(frame:Sample) {
  const buttons = Array.from({length:17}, () => ({value:0,pressed:false}));
  const set = (id:number, value:number) => {buttons[id] = {value,pressed:value > .5};};
  set(6,frame.lt); set(7,frame.rt);
  for (const [mask,index] of directions) if (frame.dpad & mask) set(index,1);
  return {id:"XInput test fixture",index:0,mapping:"standard",connected:true,
    axes:[frame.lx,-frame.ly,frame.rx,-frame.ry],buttons};
}

export function check(capture?:{source:string;samples:Sample[];summary:unknown}) {
  const old = Object.getOwnPropertyDescriptor(globalThis,"navigator");
  let pad = mapped(neutral);
  let gamepads:object[] = [pad];
  Object.defineProperty(globalThis,"navigator",{configurable:true,value:{getGamepads:() => [null,...gamepads]}});
  const input = new DeviceInputReader();
  const settings = {wheel:DEFAULT_WHEEL_SETTINGS,padButtons:DEFAULT_PAD_BUTTONS};
  const read = (s:Sample) => {
    pad = mapped(s); gamepads = [pad];
    return input.read(connectedPads(),settings,.008,"lc26");
  };
  try {
    const states = [
      {...neutral,lx:-.9,lt:.6,rt:.1},
      {...neutral,lx:.9,lt:0,rt:.8},
      {...neutral},
    ];
    for(const s of states) {
      const frame = read(s);
      assert.equal(frame.source,"controller");
      assert.equal(frame.padSteer,s.lx);
      assert.equal(frame.throttle,s.rt);
      assert.equal(frame.brake,s.lt);
    }
    for (const [mask,,action] of directions) {
      read(neutral);
      assert(read({...neutral,dpad:mask}).pressed.has(action));
      assert(!read({...neutral,dpad:mask}).pressed.has(action));
      assert(!read(neutral).held?.has(action));
    }
    gamepads = [];
    const missing = input.read(connectedPads(),settings,.008,"lc26");
    assert.equal(missing.source,null); assert.equal(missing.throttle,0); assert.equal(missing.brake,0);

    let replay:null|{samples:number;observed:unknown} = null;
    if(capture) {
      assert.equal(capture.source,"Windows XInput");
      assert(capture.samples.length>0 && capture.samples.length<=10000);
      let lastTime=-Infinity;
      for(const s of capture.samples) {
        assert(Number.isFinite(s.timeMs) && s.timeMs>=lastTime);
        lastTime=s.timeMs;
        assert([s.lx,s.ly,s.rx,s.ry].every(v => Number.isFinite(v) && v>=-1 && v<=1));
        assert([s.lt,s.rt].every(v => Number.isFinite(v) && v>=0 && v<=1));
        assert(Number.isInteger(s.dpad) && s.dpad>=0 && s.dpad<=15);
        const {padSteer,throttle,brake,source}=read(s);
        assert.equal(source,"controller");
        assert.equal(padSteer,s.lx);
        assert.equal(throttle,s.rt);
        assert.equal(brake,s.lt);
      }
      replay={samples:capture.samples.length,observed:capture.summary};
    }

    const commands:Call[] = [];
    let resets=0;
    const actuator = (effects:string[]) => ({
      effects,
      playEffect: async (effect:string,args:Record<string,number>) => {commands.push({effect,args});},
      reset: async () => {resets+=1;},
    });
    const setActuator = (effects:string[]) => {gamepads=[{...mapped(neutral),vibrationActuator:actuator(effects)}];};
    const flat = {speedKmh:100,lateralG:0,longitudinalG:0,verticalG:1,
      tireSlipRatio:[0,0,0,0],wheelSlipRatios:[0,0,0,0],throttle:0,brake:0} as unknown as CarTelemetry;
    const kerb = {...flat,onKerbLeft:true,wheelKerbHit:[.85,0,.5,0]} as CarTelemetry;
    const lock = {...flat,brake:.8,wheelSlipRatios:[-.45,-.45,-.3,-.3]} as CarTelemetry;
    const spin = {...flat,throttle:.8,wheelSlipRatios:[0,0,.45,.45]} as CarTelemetry;
    const dt=1/120;
    function segment(h:GamepadHaptics, t:CarTelemetry) {
      const start=commands.length;
      for(let i=0;i<48;i++) h.update(t,dt,true,{triggerRumble:true});
      return commands.slice(start);
    }
    setActuator(["dual-rumble"]);
    const dual = new GamepadHaptics();
    const plain = segment(dual,flat);
    const kerbCalls = segment(dual,kerb);
    assert(kerbCalls.some(c=>c.args.weakMagnitude>.2));
    assert(kerbCalls.every(c=>c.effect==="dual-rumble"));
    assert(plain.every(c=>c.args.weakMagnitude<.1));
    dual.update(flat,dt,false);
    assert.equal(resets,1);
    setActuator(["dual-rumble","trigger-rumble"]);
    const impulses = new GamepadHaptics();
    const lockCalls = segment(impulses,lock);
    const spinCalls = segment(impulses,spin);
    assert(lockCalls.some(c=>c.effect==="trigger-rumble" && c.args.leftTrigger>.2 && c.args.rightTrigger===0));
    assert(spinCalls.some(c=>c.effect==="trigger-rumble" && c.args.rightTrigger>.2 && c.args.leftTrigger===0));
    impulses.stop();
    assert.equal(resets,2);
    for (const call of commands) {
      assert(Number.isFinite(call.args.duration) && call.args.duration>0);
      for (const [key,v] of Object.entries(call.args)) if(key!=="duration") assert(Number.isFinite(v)&&v>=0&&v<=1);
    }
    return {
      ok:true, capturedInputReplay:replay,
      scriptedInputChecks:["both steering directions","accelerator","brake","four D-pad rising edges","disconnect neutral"],
      softwareRumble:{hardwareActuated:false,mockedCalls:commands.length,effects:[...new Set(commands.map(c=>c.effect))],
        cues:["kerb","brake lock","rear wheelspin"],stopResets:resets},
    };
  } finally {
    if(old) Object.defineProperty(globalThis,"navigator",old);
    else Reflect.deleteProperty(globalThis,"navigator");
  }
}
`,
  },
});
try {
  const { check } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
  const result = check(capturePath ? JSON.parse(readFileSync(path.resolve(capturePath), "utf8")) : undefined);
  const json = JSON.stringify(result, null, 2);
  if (reportPath) writeFileSync(path.resolve(reportPath), json + "\n", "utf8");
  console.log(json);
} catch (error) {
  console.error(error.code ?? error.name, error.message);
  process.exitCode = 1;
}
