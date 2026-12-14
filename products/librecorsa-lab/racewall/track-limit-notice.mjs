import { trackLimitPenaltySeconds, trackLimitPenaltyFromStrike } from "./track-discipline.mjs";

export function readTrackLimitNotice(raw) {
  if (!raw || typeof raw !== "object") return null;
  const { kind, seconds } = raw;
  if (kind === "strike" || kind === "lap-deleted") return { kind };
  if ((kind === "warning" || kind === "penalty") && Number.isInteger(seconds) && seconds > 0 && seconds <= 60) {
    return { kind, seconds };
  }
  return null;
}

// Keep the private steward decision separate from stock kerb/physics HUD feedback.
export function trackLimitDisplay(state) {
  if (!state) return null;
  const notice = readTrackLimitNotice(state.notice);
  const evidence = typeof state.last === "string" && state.last.match(/(越界获利 \d+ 毫秒|持续越界 6 秒|越界超车|越界后记录中断)$/u)?.[0];
  if (state.flag === "black") return {
    kind: "black", flag: "black", tone: "black", title: "黑旗 · 取消资格", message: "未在规定圈数内进站维修。",
  };
  if (state.flag === "black-orange") {
    const repair = state.repairStatus === "entered" ? "在指定车位停车并完成维修。"
      : state.remainingLaps === 0 ? "本圈进站维修。" : state.remainingLaps != null ? `请在 ${state.remainingLaps} 圈内进站维修。` : "尽快进站维修。";
    const verdict = notice ? trackLimitDisplay({ ...state, flag: notice.kind === "warning" ? "black-white" : null }) : null;
    return { kind: "repair", flag: "black-orange", tone: "black-orange", title: "黑橙旗 · 进站维修",
      message: verdict ? `${repair} ${verdict.title}。${verdict.message}` : repair };
  }
  if (notice?.kind === "penalty") return {
    kind: "penalty", tone: "red", title: `赛道限制 · 加罚 ${notice.seconds} 秒`, message: `第 ${state.strikes} 次${evidence || "四轮越过白线"}。`,
  };
  if (state.flag === "black-white") return {
    kind: "warning", flag: "black-white", tone: "black-white", title: "黑白旗 · 赛道限制",
    message: `${evidence ? evidence + " · " : ""}已累计 ${state.strikes} 次 · ${state.strikes + 1 >= trackLimitPenaltyFromStrike ? "再违规" : "第 " + trackLimitPenaltyFromStrike + " 次"}加罚 ${notice?.kind === "warning" ? notice.seconds : trackLimitPenaltySeconds} 秒。`,
  };
  if (notice?.kind === "lap-deleted" || (state.strikes === 0 && state.last)) return {
    kind: "lap-deleted", tone: "yellow", title: "赛道限制 · 本圈成绩作废", message: "四轮越过白线。",
  };
  if (notice?.kind === "strike" || (state.strikes > 0 && state.last)) return {
    kind: "strike", tone: "yellow", title: `赛道限制 · 已记 ${state.strikes} 次`,
    message: `${evidence || "四轮越过白线"} · 第 ${trackLimitPenaltyFromStrike} 次加罚 ${trackLimitPenaltySeconds} 秒。`,
  };
  return null;
}
