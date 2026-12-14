// The same codec and classification rules used by the browser, bundled for the standalone server.
export { WebSocket, WebSocketServer } from "ws";
export { decodeState, encodeState, stateInfoJson, StateInfoMemory, PROTOCOL_VERSION, MAX_STATE_BYTES,
  sanitizePacket, sanitizeControl, dedupeDriverCodes } from "@/lib/net/wire";
export { newResultBook, addFinish, finishProblem, resultMessage, RESULT_CLOSE_MS } from "@/lib/net/official-result";
export { advanceVscDelta, vscReferenceSpeedMs, VSC_INITIAL_DELTA_S, VSC_GRACE_S,
  VSC_ENDING_MIN_S, VSC_ENDING_MAX_S } from "@/lib/sim/vsc";
export { resolveCarToCarObbCollision } from "@/lib/sim/track-evolution";
import { contactBoxOfConfig } from "@/lib/sim/f12026-car/body-outline";
import { compoundData } from "@/lib/sim/f12026-car/F12026CarConfig";
import { LC26_TUNED_CONFIG } from "@/lib/sim/f12026-car/Lc26Tune";
import { LC25_CAR_CONFIG } from "@/lib/sim/f12025-car/Lc25Config";
import { AMG_GT3_CONFIG } from "@/lib/sim/gt3/AmgGt3Config";
import { carPhysicsVersion } from "@/lib/sim/lap-types";
export const SIM_VERSION = carPhysicsVersion("lc26");

function carConfig(vehicle: string) {
  // The relay passes the assigned physics car, so the BMW skin uses the same body as it does in the simulation.
  return vehicle === "lc26" ? LC26_TUNED_CONFIG : vehicle === "lc25" ? LC25_CAR_CONFIG
    : vehicle === "amg-gt3" ? AMG_GT3_CONFIG : null;
}

export function raceContactSpec(vehicle: string) {
  const config = carConfig(vehicle);
  return config ? { ...contactBoxOfConfig(config), massKg: config.chassis.totalMassKg,
    yawInertiaKgM2: config.chassis.inertia.yaw } : null;
}

export function raceTyreSpec(vehicle: string, compound?: string) {
  const config = carConfig(vehicle);
  if (!config) return null;
  const slots = config.compoundSlots;
  const key = compound && Object.hasOwn(slots, compound) ? compound as keyof typeof slots : "soft";
  const tyres = compoundData(config, slots[key] ?? slots.soft), c = config.chassis;
  const a = c.wheelbase * (1 - c.frontWeightFraction), b = -c.wheelbase * c.frontWeightFraction;
  return { cgHeight: c.cgHeight, wheels: [-1, 1].flatMap(side => [
    [side * c.trackWidthFront / 2, a, tyres.front.width, .11, true],
    [side * c.trackWidthRear / 2, b, tyres.rear.width, .11, false],
  ]) };
}
