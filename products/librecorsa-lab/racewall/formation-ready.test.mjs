import { test } from "node:test";
import assert from "node:assert/strict";
import { formationIssue, formationReady } from "./race-safety.mjs";

const room = { length: 5300, layout: { exitS: 160 } };
const atLine = room.length - room.layout.exitS;
const train = gap => Array.from({ length: 24 }, (_, i) => ({ order: i + 1, formed: true, progress: atLine - i * gap }));

test("a properly ordered 24-car rolling queue is eligible at its normal 13-metre following gap", () => {
  const rows = train(13);
  assert.equal(rows[0].progress - rows.at(-1).progress, 299);
  assert(formationReady(room, rows));
  assert.equal(formationIssue(rows), null);
  assert(!formationReady(room, rows.map(row => ({ ...row, progress: row.progress - 351 }))));
});

test("rolling green still waits for actual ordered, fresh formation without overlaps", () => {
  const loose = train(17), stale = train(13), reversed = train(13), overlap = train(13);
  stale[23].formed = false;
  [reversed[4].progress, reversed[5].progress] = [reversed[5].progress, reversed[4].progress];
  overlap[1].progress = overlap[0].progress - 2;
  for (const rows of [loose, stale, reversed, overlap]) assert(!formationReady(room, rows));
  assert.match(formationIssue(loose), /尚未收拢/);
  assert.match(formationIssue(stale), /缺少最新编队位置/);
  assert.match(formationIssue(reversed), /至少 3 米/);
});
