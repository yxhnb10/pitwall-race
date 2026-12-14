import { cases } from "../cases.mjs";

const axis = rows => rows.map(([t, throttle, brake, steer = 0]) => ({ t, throttle, brake, steer }));
const scripted = { startS: 90, offsetM: 0, steeringMode: "matched-rack", assistPreset: "pro", detail: true };

const aero = [
  { ...scripted, id: "straight-standard", speedMps: 70, durationS: 1.4, inputs: axis([[0, .85, 0]]) },
  { ...scripted, id: "straight-open", speedMps: 70, durationS: 1.4, straightAero: true, inputs: axis([[0, .85, 0]]) },
  { ...cases[2], assistPreset: "pro", detail: true },
];
const brake = axis([[0, 0, 0], [.15, 0, 0], [.25, 0, .29]]);
const power = [
  { ...scripted, id: "roll-on-25mps", speedMps: 25, durationS: 1.2, charge: .55, autoGearbox: false,
    inputs: axis([[0, .12, 0], [.16, .12, 0], [.50, .83, 0]]) },
  { ...scripted, id: "roll-on-32mps", speedMps: 32, durationS: 1.2, charge: .55, autoGearbox: false,
    inputs: axis([[0, .12, 0], [.16, .12, 0], [.50, .83, 0]]) },
  { ...scripted, id: "roll-on-46mps", speedMps: 46, durationS: 1.2, charge: .55, autoGearbox: false,
    inputs: axis([[0, .12, 0], [.16, .12, 0], [.50, .83, 0]]) },
  { ...scripted, id: "harvest-room", speedMps: 39, durationS: 2, charge: .7, autoGearbox: false, inputs: brake },
  { ...scripted, id: "harvest-near-full", speedMps: 39, durationS: 2, charge: .996, autoGearbox: false, inputs: brake },
  { ...scripted, id: "harvest-full", speedMps: 39, durationS: 2, charge: 1, autoGearbox: false, inputs: brake },
  { ...scripted, id: "crawl-stop", speedMps: 11, durationS: 4, charge: .7, autoGearbox: false,
    inputs: axis([[0, 0, 0], [.15, 0, 0], [.25, 0, .18]]) },
];
const long = ["soft", "medium", "hard"].map(compound => ({
  ...scripted, id: `stint-${compound}`, startS: 0, speedMps: 32, durationS: 410,
  aiPace: .75, sampleEvery: 25, compound, tyreStartC: 68, inputs: axis([[0, 0, 0]]),
}));
const shortTyres = ["soft", "medium", "hard"].flatMap(compound => [32, 108].map(tyreStartC => ({
  ...scripted, id: `brake-${compound}-${tyreStartC}c`, speedMps: 45, durationS: 1.5, charge: .8,
  compound, tyreStartC, inputs: axis([[0, 0, 0], [.14, 0, 0], [.24, 0, .67]]),
})));

const tagged = (group, rows, variants) => variants.flatMap(variant => rows.map(row => ({
  ...row, variant, id: `${group}/${row.id}/${variant}`,
})));
export const shortCases = [
  ...tagged("aero", aero, ["stock", "aero"]),
  ...tagged("power", power, ["stock", "power"]),
  ...tagged("tyres", shortTyres, ["stock", "tyres"]),
  ...tagged("combined", [...cases, ...aero.slice(0, 2), power[4]].map(row => ({ ...row, assistPreset: "pro", detail: true })), ["stock", "combined"]),
];
export const longCases = [
  ...tagged("tyres", long, ["stock", "tyres"]),
  ...tagged("combined", [long[0]], ["combined"]),
];
