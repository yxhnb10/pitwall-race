import React, { useId, useState, type CSSProperties } from "react";
import type { CockpitTelemetry, HaloHybridTelemetry as NativeHaloHybrid } from "./broadcast-cockpit-feed";

export { BroadcastCockpitFeed, readCockpitTelemetry } from "./broadcast-cockpit-feed";
export type { CockpitTelemetry } from "./broadcast-cockpit-feed";

const rpmFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const revPath = "M1007 258 C1115 284 1222 341 1319 424";
const haloBack = "M18 407 C110 312 232 232 336 163 C427 103 534 74 612 64 C701 53 790 79 873 112 C1022 173 1196 267 1324 381 Q1342 400 1326 425 L1308 451 C1193 360 1054 294 967 273 C881 251 824 258 758 280 C719 297 681 315 638 315 C590 315 549 295 511 279 C460 259 421 271 379 299 C261 364 151 431 63 463 Q43 472 33 452 L19 433 Q9 419 18 407Z";
const haloBrow = "M23 408 C123 307 240 228 339 164 C433 103 535 75 612 66 C702 55 791 81 873 114 C1020 173 1194 265 1322 382";
const hub = { x: 638, y: 178, rx: 128, ry: 121 };
const gears = [
  [1027, 236, 18], [1064, 248, 21], [1100, 261, 24],
  [1136, 277, 27], [1172, 295, 30], [1208, 316, 32],
  [1242, 338, 35], [1275, 362, 37], [1308, 386, 40],
] as const;
type HaloDriver = { id?: string; name: string; position?: number | null; color?: string; teamColorHex?: string };
type MeterSide = -1 | 1;
export type HaloHybridTelemetry = Omit<NativeHaloHybrid, "overtake"> & { overtake?: NativeHaloHybrid["overtake"] | boolean };

function boundedNumber(value: number | undefined, min: number, max: number) {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : undefined;
}

function booleanValue(value: boolean | undefined) {
  return typeof value === "boolean" ? value : undefined;
}

function turnGlyph(sweepDegrees: number) {
  const angle = (34 + sweepDegrees * .77) * Math.PI / 180;
  const radius = 31;
  const point = (theta: number, offset: number): [number, number] => [
    radius - (radius - offset) * Math.cos(theta), -(radius - offset) * Math.sin(theta),
  ];
  const samples = Array.from({ length: 13 }, (_, i) => (i / 12) * angle);
  const [x, y] = point(angle, 0);
  const points: [number, number][] = [
    ...samples.map((theta, i) => point(theta, -(3 + i * .43))),
    point(angle, -15), [x + Math.sin(angle) * 20, y - Math.cos(angle) * 20], point(angle, 15),
    ...samples.slice().reverse().map((theta, i) => point(theta, 8.16 - i * .43)),
  ];
  const xs = points.map(([x]) => x), ys = points.map(([, y]) => y);
  const centerX = (Math.max(...xs) + Math.min(...xs)) / 2;
  const centerY = (Math.max(...ys) + Math.min(...ys)) / 2;
  return points.map(([x, y], i) => `${i ? "L" : "M"}${(x - centerX).toFixed(1)} ${(y - centerY).toFixed(1)}`).join("") + "Z";
}

const turnGlyphs = Array.from({ length: 37 }, (_, i) => turnGlyph(i * 5));
const slashMarks = [562, 571, 580, 589, 691, 700, 709, 718].map(x => `M${x} 177l4-17`).join(" ");

function HaloTurnCue({ turn, direction, sweep }: { turn?: number; direction?: -1 | 1; sweep?: number }) {
  const [last, setLast] = useState({ turn, direction, sweep });
  const current = turn !== undefined;
  if (current && (last.turn !== turn || last.direction !== direction || last.sweep !== sweep)) {
    setLast({ turn, direction, sweep });
  }
  // On clear, only the paint fades. The last bend is no longer a current value.
  const paint = current ? { turn, direction, sweep } : last;
  return <g className="broadcast-halo-turn-cue" data-shown={current}>
    {paint.direction && <g transform="translate(341 218)"><path d={turnGlyphs[Math.round((paint.sweep ?? 75) / 5)]}
      className="broadcast-halo-turn-mark" transform={`rotate(-13) scale(${paint.direction},1)`} /></g>}
    {paint.turn !== undefined && <text className="broadcast-halo-turn" x="341" y="286" transform="rotate(-19 341 286)"
      data-halo-value={current ? "turn" : undefined}>{paint.turn}</text>}
  </g>;
}

// A single ribbon for both instruments on each side. t runs down the curve; offset runs away from the dial.
// Stops 44 and 50 create a constant gap even at the tightest point of the arc.
function meterPoint(side: MeterSide, t: number, offset: number): [number, number] {
  return [hub.x + side * (112 + 104 * t * (1 - t) + offset), 110 + 132 * t + .16 * offset];
}

function meterRibbon(side: MeterSide, top: number, bottom: number, inside: number, outside: number) {
  const point = (t: number, offset: number) => meterPoint(side, t, offset).join(" ");
  const rail = (from: number, to: number, offset: number) => {
    const [x, y] = meterPoint(side, from, offset);
    const half = (to - from) / 2;
    return `Q${x + side * 104 * (1 - 2 * from) * half} ${y + 132 * half} ${point(to, offset)}`;
  };
  return `M${point(top, inside)}${rail(top, bottom, inside)}L${point(bottom, outside)}${rail(bottom, top, outside)}Z`;
}

function meterGeometry(side: MeterSide) {
  const [x, y] = meterPoint(side, 1, 64);
  const labels = Array.from(side === -1 ? "RECHARGE" : "DEPLOY");
  return {
    energyTrack: meterRibbon(side, 0, 1, 0, 44),
    pedalTrack: meterRibbon(side, 0, 1, 50, 100),
    pedalSegments: Array.from({ length: 10 }, (_, i) => meterRibbon(side, .045 + .091 * i, .118 + .091 * i, 54, 96)),
    energyLabels: labels.map((letter, i) => {
      const [x, y] = meterPoint(side, .125 + .75 * i / (labels.length - 1), 22);
      return { letter, x, y: y + 4 };
    }),
    pedalLabel: { x, y: y + 15, angle: side * 10, text: side === -1 ? "BRAKE" : "THROTTLE" },
  };
}

const leftMeters = meterGeometry(-1);
const rightMeters = meterGeometry(1);

function HaloPedal({ side, value, clipId }: { side: MeterSide; value: number | null; clipId: string }) {
  const left = side === -1;
  const { pedalTrack, pedalSegments, pedalLabel: { x, y, angle, text } } = left ? leftMeters : rightMeters;
  const kind = left ? "brake" : "throttle";
  const color = left ? "#ff4357" : "#42e7ac";
  const active = (value ?? 0) * pedalSegments.length;
  return <g data-halo-piece={kind} data-percent={value === null ? undefined : Math.round(value * 100)}>
    <clipPath id={clipId}><path d={pedalTrack} /></clipPath>
    <path className="broadcast-halo-wing broadcast-halo-pedal-track" d={pedalTrack} />
    <g clipPath={`url(#${clipId})`}>
      {pedalSegments.map((d, i) => {
        const level = Math.min(1, Math.max(0, active - (pedalSegments.length - 1 - i)));
        return <path key={i} className="broadcast-halo-pedal-segment" data-filled={level > 0 || undefined} fill={level > 0 ? color : "#6c97a5"}
          fillOpacity={.17 + level * .8} d={d} />;
      })}
    </g>
    <text className="broadcast-halo-label broadcast-halo-pedal-label" x={x} y={y} transform={`rotate(${angle} ${x} ${y})`}>{text}</text>
  </g>;
}

function HaloEnergy({ side, powerKw, clipId }: { side: MeterSide; powerKw?: number; clipId: string }) {
  const isRecharge = side === -1;
  const kind = isRecharge ? "recharge" : "deploy";
  const active = powerKw === undefined ? undefined : isRecharge ? powerKw < 0 : powerKw > 0;
  const { energyTrack, energyLabels } = isRecharge ? leftMeters : rightMeters;
  const magnitude = powerKw === undefined ? undefined : Math.max(0, isRecharge ? -powerKw : powerKw);
  const fraction = Math.min(1, (magnitude ?? 0) / 350);
  return <g data-halo-piece={kind} data-telemetry={powerKw === undefined ? "unavailable" : undefined}
    data-power-kw={powerKw} data-energy-percent={magnitude === undefined ? undefined : Math.round(fraction * 100)} data-active={active}>
    <clipPath id={clipId}><path d={energyTrack} /></clipPath>
    <path className="broadcast-halo-energy broadcast-halo-energy-track" d={energyTrack} />
    {powerKw !== undefined && <path className={`broadcast-halo-energy-motion${active ? " broadcast-halo-energy-fill" : ""}`} clipPath={`url(#${clipId})`}
      d={meterRibbon(side, .012 + .976 * (1 - fraction), .988, 1.2, 42.8)} />}
    {energyLabels.map(({ letter, x, y }, i) =>
      <text className="broadcast-halo-energy-letter" key={i} textAnchor="middle" x={x} y={y}>{letter}</text>)}
  </g>;
}

function haloRank(position: HaloDriver["position"]) {
  return typeof position === "number" && Number.isInteger(position) && position > 0 ? position : undefined;
}

function HaloDriverLine({ driver, focused = false }: { driver?: HaloDriver; focused?: boolean }) {
  if (!driver?.name) return null;
  const label = Array.from(driver.name.toLocaleUpperCase()).slice(0, 14);
  const rank = haloRank(driver.position);
  return <g transform={`translate(${focused ? "50 438" : "36 407"}) rotate(-36)`}
    data-halo-driver={focused ? "focused" : "ahead"} className="broadcast-halo-driver-row">
    <path className="broadcast-halo-driver-tab" d="M6 -25Q117 -37 242 -27Q248 -26 248 -20L245 4Q244 10 238 9Q143 0 7 11Q0 11 0 5L0 -18Q0 -23 6 -25Z" />
    {rank !== undefined && <text className="broadcast-halo-driver-rank" textAnchor="middle" x="19" data-halo-value={focused ? "position" : "ahead-position"}>{rank}</text>}
    <text className="broadcast-halo-driver-name" x="42" {...(label.length > 11 ? { textLength: 190, lengthAdjust: "spacingAndGlyphs" as const } : {})}>{label.join("")}</text>
  </g>;
}

export function BroadcastCockpit({ telemetry, focused, ahead, hybrid, className = "" }: {
  telemetry?: CockpitTelemetry | null; focused?: HaloDriver; ahead?: HaloDriver; hybrid?: HaloHybridTelemetry | null; className?: string;
}) {
  const uid = useId().replaceAll(":", "");
  if (!telemetry) return null;
  const kmh = Math.round(telemetry.speedKmh);
  const mph = Math.round(telemetry.speedKmh / 1.609344);
  const gear = telemetry.gear === -1 ? "R" : telemetry.gear === 0 ? "N" : telemetry.gear;
  const rpm = telemetry.rpm === null ? null : rpmFormat.format(telemetry.rpm);
  const native = hybrid ?? telemetry.hybrid;
  const battery = boundedNumber(native?.batteryPercent, 0, 100);
  const power = boundedNumber(native?.powerKw, -1000, 1000);
  const boost = booleanValue(native?.boost);
  const ot = native?.overtake;
  const overtake = ot === true ? "active" : ot === false ? "off" : ot;
  const overtakeGreen = overtake === "available" || overtake === "active";
  const aeroOpen = booleanValue(native?.aeroOpen);
  const shownDirection = native?.turnDirection;
  const turnValue = boundedNumber(native?.turn, 1, 99);
  const turn = Number.isInteger(turnValue) ? turnValue : undefined;
  const direction = turn !== undefined && (shownDirection === -1 || shownDirection === 1) ? shownDirection : undefined;
  const turnSweep = boundedNumber(native?.turnShape, 0, 180);
  // A new camera target has its own current reading, never a blend of two cars.
  const motionSource = focused?.id ?? focused?.name ?? "";
  const carColor = focused?.color ?? focused?.teamColorHex;
  const accent = typeof carColor === "string" && /^#[a-f\d]{6}$/i.test(carColor) ? carColor : undefined;
  const meterIds = {
    glass: `${uid}-glass`, lines: `${uid}-lines`,
    haloBack: `${uid}-back`, base: `${uid}-base`, sheen: `${uid}-sheen`, rim: `${uid}-rim`,
  };
  const rightGlass = "M932 148 Q950 144 985 157 Q1182 228 1317 370 Q1341 394 1320 424 L1303 441 Q1101 299 922 267 Q893 260 896 232 L903 177 Q907 155 932 148Z";
  return <section className={`broadcast-cockpit ${className}`} aria-label="车载仪表" aria-live="off"
    style={accent ? { "--halo-team-color": accent } as CSSProperties : undefined}>
    <svg className="broadcast-halo" aria-hidden="true" viewBox="0 0 1340 476">
      <defs>
        <path id={meterIds.haloBack} d={haloBack} />
        <linearGradient id={meterIds.base} x1="0" y1="0" x2=".31" y2="1">
          <stop stopColor="#195979" stopOpacity=".74" />
          <stop offset=".47" stopColor="#123c60" stopOpacity=".72" />
          <stop offset=".84" stopColor="#102d4a" stopOpacity=".62" />
          <stop offset="1" stopColor="#10354c" stopOpacity=".37" />
        </linearGradient>
        <radialGradient id={meterIds.sheen} cx=".51" cy=".24" r=".64">
          <stop stopColor="#86dfff" stopOpacity=".28" />
          <stop offset=".65" stopColor="#3988b2" stopOpacity=".17" />
          <stop offset="1" stopColor="#286b9a" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={meterIds.rim} x1="0" y1="0" x2="1" y2="0">
          <stop stopColor="#77bfda" stopOpacity=".06" />
          <stop offset=".34" stopColor="#8fe0f4" stopOpacity=".73" />
          <stop offset=".47" stopColor="#d6f5fe" stopOpacity=".9" />
          <stop offset=".78" stopColor="#84cadf" stopOpacity=".53" />
          <stop offset="1" stopColor="#6dafc9" stopOpacity=".08" />
        </linearGradient>
        <radialGradient id={meterIds.glass} cx=".48" cy=".43" r=".68">
          <stop stopColor="#23607d" stopOpacity=".47" />
          <stop offset=".61" stopColor="#22506b" stopOpacity=".58" />
          <stop offset=".83" stopColor="#163749" stopOpacity=".76" />
          <stop offset="1" stopColor="#102939" stopOpacity=".81" />
        </radialGradient>
        <pattern id={meterIds.lines} width="4.7" height="4.7" patternUnits="userSpaceOnUse">
          <path d="M1 0V4.7" stroke="#8bd1e6" strokeOpacity=".46" strokeWidth=".95" />
          <path d="M2.5 0V4.7" stroke="#102c45" strokeOpacity=".52" strokeWidth=".7" />
        </pattern>
      </defs>
      <g data-halo-piece="blue-glass" className="broadcast-halo-glass-backing">
        <use href={`#${meterIds.haloBack}`} fill={`url(#${meterIds.base})`} />
        <use href={`#${meterIds.haloBack}`} fill={`url(#${meterIds.sheen})`} />
        <use href={`#${meterIds.haloBack}`} fill={`url(#${meterIds.lines})`} className="broadcast-halo-grain" />
        <path d={haloBrow} fill="none" stroke={`url(#${meterIds.rim})`} className="broadcast-halo-brow" />
        <path d="M58 437 C158 348 301 254 428 188 M845 153 C997 196 1145 272 1258 366" className="broadcast-halo-glass-seams" />
      </g>
      <path className="broadcast-halo-arch" d="M293 121 C430 77 535 14 638 15 C751 15 862 79 1016 137" />
      <path className="broadcast-halo-underarch" d="M-2 355 C185 294 378 136 507 104 M772 104 C930 119 1179 265 1340 402" />
      <g className="broadcast-halo-hub-shell">
        <ellipse cx={hub.x} cy={hub.y} rx={hub.rx} ry={hub.ry} fill={`url(#${meterIds.glass})`} className="broadcast-halo-hub" />
        <ellipse cx={hub.x} cy={hub.y} rx={hub.rx - 6} ry={hub.ry - 7} fill={`url(#${meterIds.lines})`} className="broadcast-halo-hub-inset" />
        <ellipse cx={hub.x} cy={hub.y} rx={hub.rx - 10} ry={hub.ry - 11} pathLength="360"
          strokeDasharray="1 7" className="broadcast-halo-hub-ticks" />
        <path className="broadcast-halo-hub-reflection" d="M527 154 C542 105 594 66 645 67 C682 66 721 84 741 116" />
      </g>
      <g className="broadcast-halo-meters">
        <g key={`left:${motionSource}`} data-halo-seam="left">
          <HaloPedal side={-1} value={telemetry.brake} clipId={`${uid}-brake-clip`} />
          <HaloEnergy side={-1} powerKw={power} clipId={`${uid}-recharge-clip`} />
        </g>
        <g key={`right:${motionSource}`} data-halo-seam="right">
          <HaloEnergy side={1} powerKw={power} clipId={`${uid}-deploy-clip`} />
          <HaloPedal side={1} value={telemetry.throttle} clipId={`${uid}-throttle-clip`} />
        </g>
      </g>
      <g data-halo-piece="speed" className="broadcast-halo-speed-readings">
        <text className="broadcast-halo-label broadcast-halo-unit" x={hub.x} y="100">KM/H</text>
        <text className="broadcast-halo-kmh" x={hub.x} y="143" data-halo-value="kmh">{kmh}</text>
        <g key={`boost:${motionSource}`} data-halo-piece="boost" data-active={boost}>
          <path className="broadcast-halo-boost" d="M600 157 L676 155 L692 177 L587 180Z"
            data-telemetry={boost === undefined ? "unavailable" : undefined} />
          <path className="broadcast-halo-boost-marks" d={slashMarks} />
          <text className="broadcast-halo-mode-text" x={hub.x} y="173">BOOST</text>
        </g>
        <g key={`ot:${motionSource}`} data-halo-piece="overtake" data-mode={overtake} data-active={overtake === undefined ? undefined : overtakeGreen}>
          <path className="broadcast-halo-overtake" d="M550 183 L727 178 L724 199 L553 202Z"
            data-telemetry={overtake === undefined ? "unavailable" : undefined} />
          <text className="broadcast-halo-mode-text broadcast-halo-mode-green" x={hub.x} y="194">OVERTAKE</text>
        </g>
        <text className="broadcast-halo-mph" x={hub.x} y="233" data-halo-value="mph">{mph}</text>
        <text className="broadcast-halo-label broadcast-halo-unit" x={hub.x} y="253">MPH</text>
      </g>
      <g data-halo-piece="battery" data-telemetry={battery === undefined ? "unavailable" : undefined} data-battery-percent={battery}>
        <rect className="broadcast-halo-battery" x="592" y="273" width="92" height="24" rx="5" />
        {battery !== undefined && <rect key={motionSource} className="broadcast-halo-battery-fill" x="595" y="276" width={86 * battery / 100} height="18" rx="2" />}
        <rect className="broadcast-halo-battery-bezel" x="595" y="276" width="86" height="18" rx="2" fill={`url(#${meterIds.lines})`} />
        <path className="broadcast-halo-battery-cap" d="M685 280h4v10h-4" />
        <path className="broadcast-halo-lightning" d="m641 277-10 10h7l-2 7 11-13h-7Z" />
      </g>
      <g data-halo-piece="drivers" className="broadcast-halo-drivers">
        <HaloDriverLine driver={ahead} />
        <HaloDriverLine driver={focused} focused />
      </g>
      <g data-halo-piece="turn" data-turn-direction={direction} data-turn-shape={turnSweep}>
        <path className="broadcast-halo-wing" d="M299 165 L365 150 Q384 147 390 169 Q395 204 395 251 Q394 273 375 283 L312 308 Q297 313 290 297 L283 203 Q282 179 299 165Z" />
        <text className="broadcast-halo-label broadcast-halo-turn-label" x="341" y="260" transform="rotate(-19 341 260)">TURN</text>
        <HaloTurnCue key={motionSource} turn={turn} direction={direction} sweep={turnSweep} />
      </g>
      <g className="broadcast-halo-right-glass">
        <path className="broadcast-halo-wing" d={rightGlass} />
        <path d={rightGlass} fill={`url(#${meterIds.lines})`} className="broadcast-halo-gear-grain" />
      </g>
      <g data-halo-piece="aero" transform="translate(922 179) rotate(13)"
        data-telemetry={aeroOpen === undefined ? "unavailable" : undefined} data-active={aeroOpen}>
        <text className="broadcast-halo-label">ACTIVE<tspan x="5" dy="19">AERO</tspan></text>
        {aeroOpen !== undefined && <path key={motionSource} d={aeroOpen ? "M14 49L46 49M14 61L46 61" : "M16 69L27 43M33 72L44 45"} className="broadcast-halo-aero-mark" />}
      </g>
      <g data-halo-piece="gears">
        <text className="broadcast-halo-label" x="1157" y="244" transform="rotate(29 1157 244)">GEARS</text>
        {gears.map(([x, y, angle], i) => {
          const value = i === 0 ? telemetry.gear === -1 ? "R" : "N" : i;
          const active = gear === value;
          return <g key={`${motionSource}:${i}`} transform={`translate(${x} ${y}) rotate(${angle})`} data-gear-active={active || undefined}>
            <text className="broadcast-halo-gear" data-halo-value={active ? "gear" : undefined}>{value}</text>
          </g>;
        })}
      </g>
      <g data-halo-piece="rpm" data-halo-value="rpm" data-rpm={telemetry.rpm ?? undefined}>
        <path className="broadcast-halo-rpm-base" d={revPath} />
        {telemetry.rpm !== null && <path key={motionSource} className="broadcast-halo-rpm-progress" d={revPath} pathLength="100"
          strokeDasharray="100 100" strokeDashoffset={100 - Math.min(100, telemetry.rpm / 150)} />}
        <path className="broadcast-halo-rpm-scale" d={revPath} pathLength="100"
          strokeDasharray=".3 6.366667" transform="translate(-2 6)" />
        <text className="broadcast-halo-rpm-tick" x="997" y="282">0</text>
        <text className="broadcast-halo-rpm-tick" x="1303" y="438" transform="rotate(34 1303 438)">15</text>
        <text className="broadcast-halo-label" x="1098" y="316" transform="rotate(29 1098 316)">RPM X1000</text>
      </g>
    </svg>
    <dl className="broadcast-halo-a11y">
      {focused && <div><dt>跟拍</dt><dd>{focused.name}{haloRank(focused.position) !== undefined && `，第 ${focused.position} 名`}</dd></div>}
      {ahead && <div><dt>前车</dt><dd>{ahead.name}{haloRank(ahead.position) !== undefined && `，第 ${ahead.position} 名`}</dd></div>}
      <div><dt>速度</dt><dd className="broadcast-cockpit-speed"><strong>{kmh}</strong> km/h</dd><dd>{mph} mph</dd></div>
      <div data-pedal="brake"><dt>刹车</dt><dd>{telemetry.brake === null ? "—" : `${Math.round(telemetry.brake * 100)}%`}</dd></div>
      <div data-pedal="throttle"><dt>油门</dt><dd>{telemetry.throttle === null ? "—" : `${Math.round(telemetry.throttle * 100)}%`}</dd></div>
      {(gear !== null || rpm !== null) && <div className="broadcast-cockpit-engine"><dt>引擎</dt>
        {gear !== null && <dd>挡 {gear}</dd>}{rpm !== null && <dd>{rpm} rpm</dd>}
      </div>}
      {battery !== undefined && <div><dt>电池电量</dt><dd data-halo-value="battery">{Math.round(battery)}%</dd></div>}
      {power !== undefined && <div><dt>电机功率</dt><dd>{power < 0 ? "回充 " : power > 0 ? "输出 " : ""}{Math.round(Math.abs(power))} kW</dd></div>}
      {boost !== undefined && <div><dt>能量助推</dt><dd>{boost ? "启用" : "关闭"}</dd></div>}
      {overtake !== undefined && <div><dt>超车模式</dt><dd>{overtake === "active" ? "使用中" : overtake === "available" ? "可用" : "关闭"}</dd></div>}
      {aeroOpen !== undefined && <div><dt>主动空气动力</dt><dd>{aeroOpen ? "开启" : "关闭"}</dd></div>}
      {turn !== undefined && <div><dt>弯道</dt><dd>{turn} 号弯</dd></div>}
    </dl>
  </section>;
}
