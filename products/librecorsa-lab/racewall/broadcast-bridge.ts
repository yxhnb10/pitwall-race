import type { CameraMode } from "@/types/f1";
import type { SafetyCarState } from "./safety-car-state";
import { MarshalPanelInbox, readMarshalPanelFeed } from "./marshal-panel-feed";
export { SpectatorPlayout, spectatorRoadContact } from "./spectator-motion";

const enabled = typeof window !== "undefined" && location.pathname.startsWith("/watch/");
const marshal = new MarshalPanelInbox();

export const raceView = {
  enabled,
  probe: enabled && location.hostname === "127.0.0.1" && new URLSearchParams(location.search).has("proof"),
  camera: "tv_side" as CameraMode,
  target: null as string | null,
  targetGrid: null as number | null,
  showPitBox: false,
  startBoard: null as { state: unknown; offset: number; receivedAt: number } | null,
  safetyCar: null as SafetyCarState | null,
  readMarshal(raw: unknown, trackId: string, receivedAt = performance.now()) {
    marshal.accept(readMarshalPanelFeed(raw, receivedAt), trackId);
  },
  clearMarshal() { marshal.clear(); },
  marshalFeed(trackId: string, nowMs = performance.now()) { return enabled ? marshal.current(trackId, nowMs) : null; },
  rendered: null as string | null,
  cameraPosition: [] as number[],
  motion: null as { id: string; position: number[]; forward: number[]; velocity: number[]; speedKmh: number; model: boolean;
    groundClearanceM: number | null } | null,
};
