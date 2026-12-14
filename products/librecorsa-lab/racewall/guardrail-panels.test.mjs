import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { readFile } from "node:fs/promises";

const cwd = path.resolve(process.argv[2] || ".sites-runtime/librecorsa-study-20261127/port");
const require = createRequire(path.join(cwd, "package.json"));
const { chromium } = require("playwright-core");
const { build } = require("esbuild");
const entry = path.join(import.meta.dirname, "guardrail-panels.ts");
const { outputFiles: [bundle] } = await build({
  absWorkingDir: cwd,
  tsconfig: path.join(cwd, "tsconfig.json"),
  nodePaths: [path.join(cwd, "node_modules")],
  stdin: {
    contents: `import * as THREE from "three"; import { createGuardrailPanels } from ${JSON.stringify(entry.replaceAll("\\","/"))};
      const canvas = document.querySelector("canvas"), renderer = new THREE.WebGLRenderer({canvas});
      renderer.setSize(800, 500);
      const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(49, 1.6, .12, 4000);
      scene.background = new THREE.Color(0x181b20);
      scene.add(new THREE.HemisphereLight(0xffffff, 0x86817a, 2.25));
      const pixels = new THREE.Object3D();
      pixels.name = "Sepang_LightPixels";
      scene.add(pixels);
      window.railsHarness = { createGuardrailPanels: id => createGuardrailPanels(id,scene), scene, pixels, camera, renderer, Matrix4: THREE.Matrix4 };`,
    resolveDir: cwd,
  },
  platform: "browser", format: "iife", bundle: true, write: false,
});
const reference = JSON.parse(await readFile(path.join(import.meta.dirname, "guardrail-panel-sites.json"), "utf8"));
const embedded = JSON.parse(await readFile(path.join(import.meta.dirname, "practice-panel-sites.json"), "utf8"));
const layouts = Object.entries(reference.layouts).map(([id, layout]) => [id, layout.stations.length, false]);
for (const [id, stations] of Object.entries(embedded)) {
  const model = await readFile(path.join(import.meta.dirname, "../practice-circuits", id, id+".glb"));
  const gltf = JSON.parse(model.toString("utf8",20,20 + model.readUInt32LE(12)));
  const visible = new Set();
  function add(i) {
    const node = gltf.nodes[i];
    if (node.extras?.hidden) return;
    if (Number.isInteger(node.mesh)) visible.add(node.name);
    node.children?.forEach(add);
  }
  gltf.scenes[gltf.scene ?? 0].nodes.forEach(add);
  for (const name of ["Sepang_LightPixels", "Sepang_LightFrame", "Sepang_LightFace"]) {
    assert(visible.has(name), id + " missing " + name);
  }
  layouts.push([id, stations.length, true]);
}
assert(layouts.some(([id]) => id === "sepang_practice"));
const browser = await chromium.launch({ channel: "chrome", headless: true,
  args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist"] });
try {
  const page = await browser.newPage({ viewport: { width: 800, height: 500 } });
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text()); });
  await page.setContent("<canvas></canvas>");
  await page.addScriptTag({ content: bundle.text });
  const result = await page.evaluate(layouts => {
    const { createGuardrailPanels, scene, camera, renderer, Matrix4 } = railsHarness;
    const colours = {
      yellow: (r, g, b) => r > 120 && g > 100 && b < 115 && r >= g,
      green: (r, g, b) => g > 120 && g > r * 1.35 && g > b * 1.25,
      red: (r, g, b) => r > 120 && r > g * 1.4 && r > b * 1.3,
      blue: (r, g, b) => b > 120 && b > r * 1.4 && b > g * 1.3,
      white: (r, g, b) => r > 170 && g > 170 && b > 170,
    };
    const masks = canvas => {
      if (!canvas) throw Error("Cannot inspect the physical LED face material");
      const data = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
      const result = Object.fromEntries(Object.keys(colours).map(name => [name, []]));
      // Probe the centre of each actual LED dot, so canvas edge antialiasing
      // cannot turn an intentional dark phase into a dim coloured sample.
      for (let y = 0; y < 32; y++) for (let x = 0; x < 38; x++) {
        const i = ((16 + y * 13) * canvas.width + 15 + x * 13) * 4;
        for (const [name, hasColour] of Object.entries(colours))
          if (hasColour(data[i], data[i + 1], data[i + 2])) result[name].push(y * 38 + x);
      }
      return result;
    };
    const ledMeshes = room => room.group.children.filter(o => o.name.startsWith("Guardrail panel LED · ") && o.count > 0);
    function faceMaterial(room, target) {
      const matrix = new Matrix4();
      for (const mesh of ledMeshes(room)) for (let i = 0; i < mesh.count; i++) {
        mesh.getMatrixAt(i, matrix);
        if (matrix.equals(target)) return mesh.material.map.image;
      }
      return null;
    }
    const outputs = [];
    for (const [track, total, builtIn] of layouts) {
      const room = createGuardrailPanels(track);
      if (builtIn && railsHarness.pixels.visible) throw Error("Static lights still visible");
      scene.add(room.group);
      const initial = room.proof();
      const shot = room.focus(8, true);
      camera.position.copy(shot.position);
      camera.lookAt(shot.target);
      const focus = { position: shot.position.toArray(), target: shot.target.toArray() };
      const texture = () => room.group.children.find(o => o.name.startsWith("Guardrail panel LED · blue:0:") && o.count > 0)?.material.map.image.toDataURL();
      const blue = [], distinct = new Set();
      for (const [i, car] of ["003", "03", "3"].entries()) {
        room.setSignals([{ station: 8, flag: "blue", carNumber: car }], { nowMs: 1000 + i });
        const data = room.proof();
        blue.push(data.displayed[7].carNumber);
        distinct.add(texture());
      }
      room.setSignals([{ station: 7, flag: "double" }, { station: 8, flag: "yellow" }, { station: 9, flag: "green" }], { nowMs: 2000 });
      const cautionA = room.proof();
      room.tick(2250);
      const cautionB = room.proof();
      room.setSignals([{ station: 8, flag: "double" }, { station: 9, flag: "yellow" }, { station: 10, flag: "green" }], { nowMs: 2300 });
      const cautionMoved = room.proof();
      room.setSignals(Array.from({ length: total }, (_, i) => ({ station: i + 1, flag: "green" })), { fullGreen: true, nowMs: 4000 });
      const greenA = room.proof();
      renderer.render(scene, camera);
      const greenCalls = renderer.info.render.calls;
      room.tick(4250);
      const greenB = room.proof();
      room.setSignals([{ station: 8, flag: "blue", carNumber: 3 }, { station: 9, flag: "double" }, { station: 9, flag: "green" }], { nowMs: 5000 });
      const clear = room.proof();
      const flash = [];
      // Check a single local green as well as the full-course case above.
      for (const [i, [flag, colour]] of [["yellow", "yellow"], ["double", "yellow"], ["green", "green"],
        ["red", "red"], ["blue", "blue"], ["sc", "yellow"], ["vsc", "yellow"], ["ss", "red"], ["rs", "green"]].entries()) {
        const at = 10000 + i * 2000;
        const signal = { station: 8, flag, ...(flag === "blue" && { carNumber: "003" }) };
        room.setSignals([signal], { nowMs: at });
        const on = ledMeshes(room).find(o => o.name.startsWith(`Guardrail panel LED · ${flag}:0:`));
        if (!on || on.count !== (builtIn ? 1 : 2)) throw Error(`Missing illuminated station for ${flag}`);
        const target = new Matrix4();
        on.getMatrixAt(0, target);
        const lit = masks(faceMaterial(room, target));
        const phases = [room.proof().phase];
        room.setSignals([signal], { nowMs: at + 140 }); // heartbeat must preserve the original phase clock
        for (const elapsed of [249, 250, 499, 500, 749, 750]) {
          room.tick(at + elapsed);
          phases.push(room.proof().phase);
        }
        const alternate = masks(faceMaterial(room, target));
        const shared = lit[colour].filter(pixel => alternate[colour].includes(pixel)).length;
        flash.push({ flag, colour, phases, colouredLit: lit[colour].length,
          colouredAlternate: alternate[colour].length, shared, whiteLit: lit.white.length, whiteAlternate: alternate.white.length,
          sameLetters: lit.white.length === alternate.white.length && lit.white.every((v, j) => v === alternate.white[j]),
          identityPreserved: room.proof().displayed[7].flag === flag &&
            (flag !== "blue" || room.proof().displayed[7].carNumber === "003") });
      }
      room.dispose();
      if (!railsHarness.pixels.visible) throw Error("Static lights not restored");
      outputs.push({ track, initial, focus, badFocus: room.focus(0), blue, flash,
        distinctTextures: distinct.size, cautionA: cautionA.phase, cautionB: cautionB.phase, cautionMoved: cautionMoved.phase,
        greenA: greenA.phase, greenB: greenB.phase, fullGreen: greenA.fullGreen, greenCalls,
        greenCount: greenA.displayed.filter(s => s.flag === "green").length, clear: clear.displayed.every(s => s.flag === "off"),
        disposed: room.group.children.length === 0 && !room.group.parent });
    }
    return outputs;
  }, layouts);
  for (const row of result) {
    const stations = embedded[row.track] ?? reference.layouts[row.track].stations;
    assert.equal(row.initial.displayed.length, stations.length);
    assert.deepEqual(row.initial.displayed.map(v => v.position), stations.map(v => v.slice(1, 4)));
    assert.deepEqual(row.initial.displayed.map(v => v.yaw), stations.map(v => v[4]));
    if (embedded[row.track]) {
      // The imported GLB supplies all fittings. Only the front face is dynamic.
      assert.equal(row.initial.hardwareMeshBatches, 0);
      assert.equal(row.initial.hardwareInstances, 0);
      assert.equal(row.initial.ledInstances, stations.length);
      const [,x,y,z,yaw] = stations[7];
      assert.deepEqual(row.focus.target, [x,y,z]);
      const expected = [x+3.5*Math.sin(yaw),y+.14,z+3.5*Math.cos(yaw)];
      assert(row.focus.position.every((value,i) => Math.abs(value-expected[i]) < 1e-6));
    } else {
      assert.equal(row.initial.hardwareMeshBatches, 3);
      assert.equal(row.initial.hardwareInstances, 12 * stations.length);
      assert.equal(row.initial.ledInstances, stations.length * 2);
      assert.deepEqual(row.focus.position, stations[7].slice(15, 18));
      assert.deepEqual(row.focus.target, stations[7].slice(18, 21));
    }
    assert.equal(row.badFocus, null);
    assert.deepEqual(row.blue, ["003", "03", "3"]);
    assert.equal(row.distinctTextures, 3);
    for (const f of row.flash) {
      assert.deepEqual(f.phases, [0, 0, 1, 1, 0, 0, 1], `${row.track} ${f.flag} must blink at 2 Hz, not restart on heartbeat`);
      assert(f.colouredLit > 0 && f.identityPreserved, `${f.flag}: an optical dark phase cannot clear the assigned signal`);
      assert.equal(f.shared, 0, `${f.flag}: illuminated cells must change at the half-cycle`);
      if (f.flag === "double") assert(f.colouredAlternate > 0, "Double yellow alternates between opposite diagonal areas");
      else assert.equal(f.colouredAlternate, 0, `${f.flag}: coloured LED off phase`);
      if (["sc", "vsc"].includes(f.flag)) assert(f.whiteLit > 3 && f.sameLetters, `${f.flag} lettering remains legible in both phases`);
      else if (["ss", "rs", "blue"].includes(f.flag)) assert(f.whiteLit > 3 && f.whiteAlternate === 0, `${f.flag} only displays its label during the lit phase`);
    }
    assert.deepEqual([row.cautionA, row.cautionB, row.cautionMoved, row.greenA, row.greenB], [0, 1, 1, 0, 1]);
    assert.equal(row.fullGreen, true);
    assert(row.greenCalls >= 1 && row.greenCalls <= 4, "Board state is batched by material even with every panel lit");
    assert.equal(row.greenCount, stations.length);
    assert(row.clear && row.disposed);
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  const reduced = await page.evaluate(() => {
    const room = railsHarness.createGuardrailPanels("sepang_practice");
    const checks = [];
    for (const [i, flag] of ["yellow", "double", "green", "red", "blue", "sc", "vsc", "ss", "rs"].entries()) {
      const nowMs = 1000 + i * 1000;
      room.setSignals([{ station: 1, flag, ...(flag === "blue" && { carNumber: "003" }) }], { nowMs });
      room.tick(nowMs + 250);
      const state = room.proof();
      checks.push({ flag: state.displayed[0].flag, reduced: state.reducedMotion, phase: state.phase });
    }
    room.dispose();
    return checks;
  });
  assert.deepEqual(reduced, ["yellow", "double", "green", "red", "blue", "sc", "vsc", "ss", "rs"].map(flag => ({ flag, reduced: true, phase: 0 })));
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, layouts: result.map(o => ({ track: o.track, stations: o.greenCount, boxInstances: o.initial.hardwareInstances,
    greenDrawCalls: o.greenCalls, flash2Hz: o.flash.map(f => f.flag) })), paddedRaceNumbers: true, reducedMotion: true }));
} finally { await browser.close(); }
