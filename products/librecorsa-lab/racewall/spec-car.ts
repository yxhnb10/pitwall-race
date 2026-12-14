import { carById, carForVehicle } from "@/lib/cars/car-registry";
import type { VehicleModelId } from "@/types/f1";

export type RaceCarId = "lc26" | "lc25" | "amg-gt3" | "bmw-m4-gt3";
const names: Record<RaceCarId, string> = {
  lc26: "LC26 Prototype",
  lc25: "LC25 Prototype",
  "amg-gt3": "Mercedes-AMG GT3 Evo",
  "bmw-m4-gt3": "BMW M4 GT3 Evo",
};

export function normalizeRaceCar(value: unknown): RaceCarId {
  return typeof value === "string" && Object.hasOwn(names, value) ? value as RaceCarId : "lc26";
}
export const raceCarName = (value: unknown) => names[normalizeRaceCar(value)];

// One spec per official event. In particular BMW's original physics are shared
// with the Mercedes, so a network packet's physics id alone cannot name its rig.
let eventCar: RaceCarId | null = null;
export function setRaceCar(value: RaceCarId | null) { eventCar = value; }

export function displayedPeerCar(vehicle: VehicleModelId) {
  const fixed = eventCar ? carById(eventCar) : null;
  return fixed?.physics === vehicle ? fixed : carForVehicle(vehicle);
}

export function isBmwSpec(vehicle: VehicleModelId | undefined) {
  return vehicle === "amg-gt3" && eventCar === "bmw-m4-gt3";
}
