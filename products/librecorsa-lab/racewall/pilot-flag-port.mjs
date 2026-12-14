// The native HUD reads a view-only copy of the managed pilot's flag. Leave
// simulator telemetry, race-control authority and renderer state untouched.
export function pilotFlagHooks(once) {
  return {
    types: source => once(source, "export interface RaceStatus {", `export interface RaceStatus {
  pilotMarshal?: { label: string; tone: "caution" | "red" | "offline"; deltaS: number | null };`),
    telemetry: source => {
      let changed = once(source, 'import { virtualMirrorRect } from "@/lib/render/virtual-mirror";',
        'import { virtualMirrorRect } from "@/lib/render/virtual-mirror";\nimport { drill } from "@pitwall/drill";');
      changed = once(changed, '  const telemetry = props.pitwallTimedSession && publishedTelemetry.race',
        '  const sessionTelemetry = props.pitwallTimedSession && publishedTelemetry.race');
      changed = once(changed, '    ? { ...publishedTelemetry, race: undefined } : publishedTelemetry;', `    ? { ...publishedTelemetry, race: undefined } : publishedTelemetry;
  const activePilot = drill.room;
  const pilotRoom = activePilot?.managedSolo && activePilot.pilotId && (activePilot.phase === "racing" ||
    activePilot.phase === "grid" && activePilot.warmup?.stage === "lap") ? activePilot : null;
  const localYellow = pilotRoom && drill.pilotYellowAt(sessionTelemetry.trackDistanceM, track.totalLengthM);
  const pilotFlag = !pilotRoom ? null : !drill.connected ? { label: "信号暂缺", tone: "offline" as const }
    : pilotRoom.flag === "sc" ? { label: "安全车", tone: "caution" as const }
    : pilotRoom.flag === "vsc" ? { label: pilotRoom.vsc?.phase === "ending" ? "VSC 即将结束" : "虚拟安全车", tone: "caution" as const }
    : pilotRoom.flag === "red" ? { label: "红旗", tone: "red" as const }
    : pilotRoom.flag === "formation" ? { label: "重启编队", tone: "caution" as const }
    : localYellow ? { label: localYellow.flag === "double" ? "双黄旗" : "单黄旗", tone: "caution" as const } : null;
  const pilotMarshal = pilotFlag && pilotRoom?.pilotId ? { ...pilotFlag,
    deltaS: drill.paceFor(pilotRoom.pilotId)?.deltaS ?? null } : undefined;
  const telemetry = pilotRoom && sessionTelemetry.race ? { ...sessionTelemetry, race: {
    ...sessionTelemetry.race, yellow: undefined, doubleYellow: undefined,
    ...(pilotMarshal && { pilotMarshal, raceControl: undefined, vsc: undefined, blueFlag: undefined, blueFlagWarn: undefined }),
  }} : sessionTelemetry;`);
      return once(changed, '          aria-hidden\n          className={`fixed shadow-[0_0_0_3px_var(--color-lc-void)',
        '          aria-hidden\n          data-pilot-virtual-mirror={pilotRoom ? "" : undefined}\n          className={`fixed shadow-[0_0_0_3px_var(--color-lc-void)');
    },
    blade: source => {
      let changed = once(source, '  if (race.vsc) {', `  if (race.pilotMarshal) {
    const { label, tone, deltaS } = race.pilotMarshal;
    return { flag: tone === "red" ? "red" : "yellow", word: label,
      fill: tone === "red" ? "bg-lc-crimson" : tone === "offline" ? "bg-lc-chalk" : "bg-lc-amber",
      note: deltaS === null ? undefined : formatDeltaFit(deltaS, 1) };
  }
  if (race.vsc) {`);
      return once(changed, '          role="status"\n          className={`lc-mono flex shrink-0',
        '          role="status"\n          data-pilot-native-flag={race?.pilotMarshal?.tone}\n          className={`lc-mono flex shrink-0');
    },
    endurance: source => once(source, '  if (race.vsc) return block(', `  if (race.pilotMarshal) return block(race.pilotMarshal.label, race.pilotMarshal.tone === "red" ? "bg-lc-crimson text-lc-void" : "bg-lc-amber text-lc-void", "warning");
  if (race.vsc) return block(`),
    pitwall: source => once(source, '  if (race.vsc) return { word:', `  if (race.pilotMarshal) return { word: race.pilotMarshal.label, plate: race.pilotMarshal.tone === "red" ? "bg-lc-crimson text-lc-void" : FLAG_PLATE.caution };
  if (race.vsc) return { word:`),
    racingLine: source => once(source, '  if (race.vsc) return { word:', `  if (race.pilotMarshal) return { word: race.pilotMarshal.label, tone: race.pilotMarshal.tone === "red" ? "bg-lc-crimson text-lc-void" : "bg-lc-amber text-lc-void", icon: "warning" };
  if (race.vsc) return { word:`),
    f1Like: source => once(source, '  if (race.vsc) {', `  if (race.pilotMarshal) return <div className={\`flex h-8 items-center gap-2 px-3 text-lc-void \${race.pilotMarshal.tone === "red" ? "bg-lc-crimson" : "bg-lc-amber"}\`}><Icon name="warning" size="xs" className="size-4" /><span className="lc-disp text-[13px]">{race.pilotMarshal.label}</span></div>;
  if (race.vsc) {`),
    blocks: source => once(source, '      : race?.stewardsRed ?', `      : race?.pilotMarshal ? { text: race.pilotMarshal.label, cls: race.pilotMarshal.tone === "red" ? "bg-lc-crimson text-lc-void" : "bg-(--blk-flag-yellow) text-(--blk-ink-on)" }
      : race?.stewardsRed ?`),
    trackside: source => once(source, '    } else if (race.vsc) {', `    } else if (race.pilotMarshal) {
      flag = race.pilotMarshal.label;
      tone = race.pilotMarshal.tone === "red" ? "text-lc-crimson" : "text-lc-amber";
      rule = race.pilotMarshal.tone === "red" ? "bg-lc-crimson" : "bg-lc-amber";
    } else if (race.vsc) {`),
    phone: source => once(
      once(source, 'import { DeltaBadge } from "@/components/ui/badges/DeltaBadge";',
        'import { DeltaBadge } from "@/components/ui/badges/DeltaBadge";\nimport { FlagBadge } from "@/components/ui/badges/FlagBadge";'),
      '          {/* The best lap once there is one; an invalid lap says so either way */}',
      `          {race?.pilotMarshal && <div className="flex justify-end" role="status" data-pilot-native-flag={race.pilotMarshal.tone}>
            <FlagBadge flag={race.pilotMarshal.tone === "red" ? "red" : race.pilotMarshal.tone === "offline" ? "white" : "yellow"} variant="solid" size="sm">
              {race.pilotMarshal.label}
            </FlagBadge>
          </div>}
          {/* The best lap once there is one; an invalid lap says so either way */}`
    ),
  };
}
