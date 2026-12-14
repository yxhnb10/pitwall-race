import type { CarSimProfile } from "@/lib/sim/f12026-car/F12026CarSim";
import { withAeroFidelity } from "./aero";
import { withPowerFidelity } from "./power";
import { withTyreFidelity } from "./tyres";

export const variants = ["stock", "aero", "power", "tyres", "combined"] as const;
export type Fidelity = typeof variants[number];

/** The default returns the exact original profile. Candidates are composed, not applied globally. */
export function fidelityProfile(base: CarSimProfile, variant: Fidelity = "stock"): CarSimProfile {
  if (variant === "stock") return base;
  if (variant === "aero") return withAeroFidelity(base);
  if (variant === "power") return withPowerFidelity(base);
  if (variant === "tyres") return withTyreFidelity(base);
  if (variant === "combined") return withTyreFidelity(withPowerFidelity(withAeroFidelity(base)));
  throw new Error(`Unknown LC26 profile: ${variant}`);
}
