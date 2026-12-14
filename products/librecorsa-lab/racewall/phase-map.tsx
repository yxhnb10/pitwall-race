import React from "react";

export type PhasePoint = { x: number; z: number };
export type PhaseDot = PhasePoint & { id: string; color?: string };
export type PhaseMapSnapshot = {
  phase: "warmup" | "red" | "formation";
  own: PhasePoint;
  inPit: boolean;
  target: (PhasePoint & { label: string; ready: boolean }) | null;
  cars: PhaseDot[];
};
type MapGeometry = {
  w: number; h: number; path: string; points: [number, number][];
  worldPoint?: (x: number, z: number) => [number, number];
  phasePit?: { path: string; entry: [number, number]; exit: [number, number] };
};

export function PitwallPhaseMap({ map, state, className, width, height }: {
  map: MapGeometry; state: PhaseMapSnapshot; className?: string; width?: number; height?: number;
}) {
  const point = map.worldPoint;
  if (!point) return null;
  const pad = 75, w = map.w + pad * 2, h = map.h + pad * 2;
  const [x, y] = point(state.own.x, state.own.z);
  const target = state.target ? point(state.target.x, state.target.z) : null;
  const pit = state.phase === "red" ? map.phasePit : null;
  const color = pit ? "#ffd26c" : "#72e5df";
  const label = state.phase === "red" ? "红旗回站小地图" : state.phase === "warmup" ? "暖胎圈小地图" : "重启编队小地图";
  const [sx, sy] = map.points[0];
  const targetDock = target && target[0] > map.w * .78 ? -1 : 1;
  return <svg role="img" aria-label={label} data-pitwall-phase-map={state.phase} data-in-pit={state.inPit}
    className={className} width={width} height={height} viewBox={`${-pad} ${-pad} ${w} ${h}`}>
    <path d={map.path} fill="none" stroke="#080a0e" strokeOpacity={.76} strokeWidth={42} strokeLinejoin="round" />
    <path d={map.path} fill="none" stroke={pit ? "#b8bfc8" : color} strokeWidth={20} strokeLinejoin="round" />
    {pit ? <g data-pitwall-pit-route>
      <path d={pit.path} fill="none" stroke="#13100b" strokeWidth={34} strokeLinejoin="round" />
      <path d={pit.path} fill="none" stroke={color} strokeWidth={16} strokeLinejoin="round" />
      <circle data-pitwall-pit-entry cx={pit.entry[0]} cy={pit.entry[1]} r={22} fill={color} stroke="#17120a" strokeWidth={7}>
        <title>维修区入口</title>
      </circle>
    </g> : <rect x={sx - 9} y={sy - 28} width={18} height={56} fill="#f4f5f4" stroke="#11141a" strokeWidth={5} />}
    {state.cars.map(car => {
      const [px, py] = point(car.x, car.z);
      return <circle data-pitwall-map-peer={car.id} key={car.id} cx={px} cy={py} r={16}
        fill={car.color || "#d4d9df"} stroke="#11141a" strokeWidth={6} />;
    })}
    {target && state.target ? <g data-pitwall-map-target={state.target.label} data-ready={state.target.ready}>
      <circle cx={target[0]} cy={target[1]} r={36} fill="none" stroke={state.target.ready ? "#9fe691" : color} strokeWidth={10} />
      <text x={target[0] + 35 * targetDock} y={target[1] - 25} textAnchor={targetDock < 0 ? "end" : "start"} fill="#f6f7f8" stroke="#11141a" strokeWidth={10}
        paintOrder="stroke" fontSize={52} fontWeight={700}>{state.target.label}</text>
    </g> : null}
    <circle data-pitwall-map-self cx={x} cy={y} r={24} fill="#cfff24" stroke="#11141a" strokeWidth={9} />
  </svg>;
}
