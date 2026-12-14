const phases = ["deployed", "collecting", "queued", "in-this-lap", "restart", "finish"] as const;
export type SafetyCarPhase = (typeof phases)[number];
export type SafetyCarPose = { x: number; y: number; z: number; yaw: number; s: number; speed: number; at?: number; yawRate?: number; verticalMs?: number };
export type PitwallSafetyCarPoseFrame = { t: "pitwall-sc-pose"; raceId: string; epoch: number; at: number; pose: SafetyCarPose | null };
export type SafetyCarDriver = {
  id: string; state: "catch-up" | "follow" | "wave-by" | "unlap-pass" | "unlap-return" | "hold" | "clear" | "pit" | "stale";
  ahead?: string | null; gapM?: number | null; targetKmh?: number | null; deltaS?: number | null; cleared?: boolean;
};
export type SafetyCarState = {
  phase: SafetyCarPhase; pose: SafetyCarPose | null; lights: "amber" | "off";
  leader?: string | null; queued: number; total: number; canCallIn?: boolean; canWaveBy?: boolean;
  canUnlap?: boolean; unlap?: string[]; unlapComplete?: string[];
  self?: SafetyCarDriver | null; drivers?: SafetyCarDriver[];
};

export function readSafetyCar(raw: unknown): SafetyCarState | null {
  if (!raw || typeof raw !== "object") return null;
  const sc = raw as SafetyCarState;
  const p = sc.pose;
  if (!phases.includes(sc.phase) || (sc.lights !== "amber" && sc.lights !== "off") ||
      (p != null && (![p.x, p.y, p.z, p.yaw, p.s, p.speed].every(Number.isFinite) || Math.abs(p.speed) > 300))) return null;
  return sc;
}

export function safetyCarTitle(sc: SafetyCarState) {
  switch (sc.phase) {
    case "in-this-lap": return "安全车本圈进站";
    case "restart": return "安全车重启";
    case "finish": return "安全车带队完赛";
    case "queued": return "安全车领航";
    case "collecting": return "安全车收拢车阵";
    default: return "安全车已出动";
  }
}

export function readSafetyCarPoseFrame(raw: unknown): PitwallSafetyCarPoseFrame | null {
  if (!raw || typeof raw !== "object") return null;
  const sample = raw as PitwallSafetyCarPoseFrame, p = sample.pose;
  if (sample.t !== "pitwall-sc-pose" || typeof sample.raceId !== "string" ||
      !Number.isSafeInteger(sample.epoch) || !Number.isFinite(sample.at) ||
      (p !== null && (!p || ![p.x, p.y, p.z, p.yaw, p.s, p.speed, p.at].every(Number.isFinite) ||
        p.speed < 0 || p.speed > 300 || p.s < 0 ||
        (p.yawRate !== undefined && (!Number.isFinite(p.yawRate) || Math.abs(p.yawRate) > 10)) ||
        (p.verticalMs !== undefined && (!Number.isFinite(p.verticalMs) || Math.abs(p.verticalMs) > 30))))) return null;
  return sample;
}

export function safetyCarOrder(sc: SafetyCarState) {
  return sc.phase === "finish" ? "保持顺序 · 方格旗结束" : sc.phase === "restart" ? "各车过控制线后恢复超车" :
    sc.phase === "in-this-lap" ? "领跑车接管节奏 · 禁止超车" : "减速跟队 · 禁止超车";
}
