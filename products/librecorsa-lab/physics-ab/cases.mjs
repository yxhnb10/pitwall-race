// Recorded virtual gamepad axes, after dead-zone processing. Right stick deflection is positive.
// Preserve neutral lead-in so launch transients do not count as steering response.
const keys = values => values.map(([t, steer, throttle, brake]) => ({ t, steer, throttle, brake }));

export const cases = [
  { id: "brake-turn", name: "T2 带刹入弯", startS: 790, offsetM: 0, speedMps: 32, durationS: 2.6, measureAfterS: .3,
    inputs: keys([[0,0,.16,0],[.25,0,.16,0],[.43,0,0,.38],[.62,.468,0,.38],
      [1.14,.576,0,.24],[1.53,.612,0,.04],[1.92,.576,.13,0],[2.6,.396,.21,0]]) },
  { id: "corner-exit", name: "T4 出弯给油", startS: 2390, offsetM: 0, speedMps: 19, durationS: 2.2, measureAfterS: .3,
    inputs: keys([[0,0,.15,0],[.23,-.4455,.15,0],[.42,-.4455,.25,0],[.72,-.4185,1,0],
      [1.02,-.351,1,0],[1.42,-.2295,1,0],[1.84,-.0675,1,0],[2.2,0,1,0]]) },
  { id: "kerb", name: "T9 左路肩", startS: 4085, offsetM: -5.07, speedMps: 27, durationS: 1.1, measureAfterS: .1,
    inputs: keys([[0,0,.22,0],[.15,-.04,.22,0],[.38,-.03,.22,0],[.65,0,.22,0],[1.1,0,.22,0]]) },
];
