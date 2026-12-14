const dry = new Set(["supersoft", "soft", "medium", "hard"]);
const wet = new Set(["intermediate", "wet"]);
const minDistanceM = 24, minActiveMs = 700;

export function tyreUseSample(driver, compound, motion, road) {
  if (!road || !(dry.has(compound) || wet.has(compound))) {
    driver.tyreUseRun = null;
    return;
  }
  if (driver.tyresUsed?.has(compound)) return;
  let run = driver.tyreUseRun;
  const dt = run ? motion.t - run.t : 0;
  if (!run || run.compound !== compound || dt <= 0 || dt > 1700) {
    driver.tyreUseRun = { compound, t: motion.t, pos: motion.pos, ms: 0, metres: 0 };
    return;
  }
  const metres = Math.hypot(motion.pos[0] - run.pos[0], motion.pos[2] - run.pos[2]);
  if (metres > 7 + .123 * dt) {
    driver.tyreUseRun = null;
    return;
  }
  run.pos = motion.pos;
  run.t = motion.t;
  run.ms += dt;
  run.metres += metres;
  if (run.ms >= minActiveMs && run.metres >= minDistanceM) (driver.tyresUsed ??= new Set()).add(compound);
}

export function tyreUseStatus(driver, rule, final = false) {
  if (!rule) return undefined;
  const compounds = [...driver.tyresUsed ?? []];
  const slicks = compounds.filter(compound => dry.has(compound)), rain = compounds.filter(compound => wet.has(compound));
  const compliant = rain.length > 0 || slicks.length >= 2 && slicks.includes(rule.mandatoryCompound);
  return { dry: slicks, wet: rain, mandatoryCompound: rule.mandatoryCompound,
    status: compliant ? "compliant" : final ? compounds.length ? "insufficient" : "unverified" : "pending" };
}
