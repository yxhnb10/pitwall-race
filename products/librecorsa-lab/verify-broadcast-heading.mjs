import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { raceHooks } from "./racewall/port-hooks.mjs";

const [upstream, web] = process.argv.slice(2).map(p => path.resolve(p));
const { build } = createRequire(path.join(upstream, "package.json"))("esbuild");
const hook = raceHooks((source, from, to) => {
  assert.equal(source.split(from).length, 2, from.slice(0, 100));
  return source.replace(from, to);
});
const bundle = await build({
  entryPoints: [path.join(import.meta.dirname, "racewall/verify-broadcast-heading-fixture.ts")],
  absWorkingDir: upstream, tsconfig: path.join(upstream, "tsconfig.json"), nodePaths: [path.join(upstream, "node_modules")],
  bundle: true, platform: "node", format: "esm", target: ["node22"], write: false,
  plugins: [{ name: "pinned-broadcast-test", setup(builder) {
    builder.onResolve({ filter: /^@pitwall\/(?:broadcast|race-room)$/ }, ({ path: alias }) => ({
      path: path.join(import.meta.dirname, "racewall", alias.endsWith("broadcast") ? "broadcast-bridge.ts" : "room-protocol.ts"),
    }));
    builder.onLoad({ filter: /[\\/](ai-opponents|multiplayer-sync)\.ts$/ }, ({ path: file }) => ({
      contents: (file.endsWith("ai-opponents.ts") ? hook.ai : hook.manager)(readFileSync(file, "utf8").replaceAll("\r\n", "\n")),
      loader: "ts", resolveDir: path.dirname(file),
    }));
  } }],
});
const { verify } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
console.log(JSON.stringify(verify(web)));
