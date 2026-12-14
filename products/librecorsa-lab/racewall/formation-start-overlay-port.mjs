// The authoritative room owns formation and standing cues. Keep the stock
// HUD's reaction/finish banners, but never paint a second red gantry.
export function formationStartOverlayHooks(once) {
  return {
    hud: source => {
      let changed = once(source, 'import { StartLights } from "./hud/StartLights";',
        'import { StartLights } from "./hud/StartLights";\nimport { getMultiplayerManager } from "@/lib/sim/multiplayer-sync";');
      changed = once(changed, '  const lightsPhase = race?.phase === "lights";', `  const pilotStartRoom = drill.room?.managedSolo && drill.room.pilotId ? drill.room : null;
  const authoritativeStart = pilotStartRoom ?? getMultiplayerManager().pitwallRoom;
  const warmupStage = authoritativeStart?.warmup?.stage;
  const formationWarmup = warmupStage === "hold" || warmupStage === "lap";
  const standingRestartLights = authoritativeStart?.restart?.method === "standing" && authoritativeStart.restart.stage === "lights";
  const dedicatedGantry = warmupStage === "lights" || standingRestartLights || (pilotStartRoom?.phase === "grid" && !pilotStartRoom.warmup);
  const lightsPhase = race?.phase === "lights" && !formationWarmup;`);
      changed = once(changed, '<StartLights race={race} speedKmh={telemetry.speedKmh} reactionMs={telemetry.startReactionMs} />',
        '<StartLights race={formationWarmup ? undefined : race} hideRedGantry={dedicatedGantry} speedKmh={telemetry.speedKmh} reactionMs={telemetry.startReactionMs} />');
      return once(changed, '<LaunchCue telemetry={telemetry} hudHidden={hudHidden} />',
        '{!formationWarmup && <LaunchCue telemetry={telemetry} hudHidden={hudHidden} />}');
    },
    lamps: source => once(once(source, '}> = ({ race, speedKmh = 0, reactionMs }) => {',
      '  /** Specialised room overlay already owns the five-red gantry. */\n  hideRedGantry?: boolean;\n}> = ({ race, speedKmh = 0, reactionMs, hideRedGantry = false }) => {'),
      '  if (race?.phase === "lights") {\n    const countdown =', '  if (race?.phase === "lights") {\n    if (hideRedGantry) return null;\n    const countdown ='),
  };
}
