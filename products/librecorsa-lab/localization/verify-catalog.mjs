import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { simplifiedChinesePath } from "./port.mjs";

const upstream = path.resolve(process.argv[2]);
const english = path.join(upstream, "src/i18n/messages/en");
const { parse, TYPE } = createRequire(path.join(upstream, "package.json"))("@formatjs/icu-messageformat-parser");
const read = file => JSON.parse(readFileSync(file, "utf8"));
const chinese = read(simplifiedChinesePath);
const messageParts = new Set([TYPE.argument, TYPE.number, TYPE.date, TYPE.time, TYPE.select, TYPE.plural, TYPE.tag]);
function signature(nodes, found = new Set()) {
  for (const node of nodes) {
    if (messageParts.has(node.type)) found.add((node.type === TYPE.tag ? "tag:" : "arg:") + node.value);
    if (node.options) for (const option of Object.values(node.options)) signature(option.value, found);
    if (node.children) signature(node.children, found);
  }
  return [...found].sort();
}

let count = 0;
function check(original, localized, key) {
  assert(localized && typeof localized === "object", key);
  for (const [name, value] of Object.entries(original)) {
    const translated = localized[name];
    const item = key + "." + name;
    if (typeof value !== "string") {
      check(value, translated, item);
      continue;
    }
    assert(typeof translated === "string" && translated.trim(), item);
    assert.deepEqual(signature(parse(translated)), signature(parse(value)), item);
    count++;
  }
}
for (const file of readdirSync(english).filter(name => name.endsWith(".json"))) {
  const area = file.slice(0, -5);
  check(read(path.join(english, file)), chinese[area], area);
}
console.log(`已校验 ${count} 条简体中文消息的键、变量与标记。`);
