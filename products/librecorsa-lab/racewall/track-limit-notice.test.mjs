import assert from "node:assert/strict";
import { test } from "node:test";
import { readTrackLimitNotice, trackLimitDisplay } from "./track-limit-notice.mjs";

test("each confirmed strike appears immediately with the existing threshold", () => {
  for (const strikes of [1, 2]) {
    const incident = trackLimitDisplay({ strikes, flag: null, notice: { kind: "strike" } });
    assert.equal(incident.kind, "strike");
    assert.match(incident.title, new RegExp(`已记 ${strikes} 次`));
    assert.match(incident.message, /第 5 次加罚 5 秒/);
  }
  assert.equal(trackLimitDisplay({ strikes: 2, flag: null }), null, "old minor strike does not linger centrally");
});

test("third strike is a warning and only the server's actual sanction reads as a penalty", () => {
  const flag = "black-white";
  const warning = trackLimitDisplay({ strikes: 3, flag, notice: { kind: "warning", seconds: 5 } });
  assert.equal(warning.kind, "warning");
  assert.match(warning.message, /第 5 次加罚 5 秒/);
  assert.match(trackLimitDisplay({ strikes: 4, flag, notice: { kind: "strike" } }).message, /再违规加罚 5 秒/);
  const penalty = trackLimitDisplay({ strikes: 5, flag, notice: { kind: "penalty", seconds: 5 } });
  assert.equal(penalty.kind, "penalty");
  assert.match(`${penalty.title} ${penalty.message}`, /加罚 5 秒.*第 5 次四轮越过白线/);
  assert.equal(trackLimitDisplay({ strikes: 4, flag }).kind, "warning", "past strikes alone do not invent a current penalty");
});

test("practice and qualifying retain lap deletion and no race strike", () => {
  const deletion = trackLimitDisplay({ strikes: 0, flag: null, notice: { kind: "lap-deleted" } });
  assert.equal(deletion.kind, "lap-deleted");
  assert.match(deletion.title, /本圈成绩作废/);
  assert.doesNotMatch(`${deletion.title} ${deletion.message}`, /罚|秒/);
});

test("repair notice stays visible alongside a new penalty", () => {
  const repair = trackLimitDisplay({ strikes: 4, flag: "black-orange", remainingLaps: 1, notice: { kind: "penalty", seconds: 5 } });
  assert.equal(repair.kind, "repair");
  assert.match(repair.message, /1 圈内进站维修.*加罚 5 秒/);
});

test("malformed notices fail closed and do not claim a penalty", () => {
  for (const value of [null, "penalty", { kind: "penalty" }, { kind: "penalty", seconds: 0 },
    { kind: "penalty", seconds: 100 }, { kind: "substitution", seconds: 5 }]) {
    assert.equal(readTrackLimitNotice(value), null);
    assert.equal(trackLimitDisplay({ strikes: 4, flag: "black-white", notice: value }).kind, "warning");
  }
});
