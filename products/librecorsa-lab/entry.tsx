import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { preferLandscape } from "./racewall/mobile-landscape";
import { I18nProvider } from "@/i18n/I18nProvider";
import { LibreCorsaSimulator } from "@/components/LibreCorsaSimulator";
import { activateTrack, DEFAULT_TRACK_ID, loadStoredTrackId } from "@/lib/track-registry";
import { Toast } from "@/components/ui";
import { initSafeArea } from "./safe-area.mjs";
import { DriverWall } from "./racewall/driver";
import { RaceRoom } from "./racewall/room";
import { AIDrill } from "./racewall/drill";
import { RaceBroadcast } from "./racewall/broadcast";
import { raceView } from "./racewall/broadcast-bridge";
import { normalizeRaceCar, setRaceCar, raceCarName } from "./racewall/spec-car";

function LocalDrive() {
  const [mounted, setMounted] = useState(0);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [raceEvent, setRaceEvent] = useState<any>(null);
  const active = useRef<string | null>(null);
  const request = useRef(0);

  const select = useCallback(async (id: string, opts?: { remember?: boolean }) => {
    const token = ++request.current;
    setError("");
    const apply = (loadedId: string) => {
      if (token !== request.current) return;
      active.current = loadedId;
      setActiveId(loadedId);
    };
    try {
      // The upstream loader rejects any earlier activation superseded by this one.
      apply((await activateTrack(id, opts)).id);
    } catch (cause) {
      if (token !== request.current) return;
      console.warn("Unable to load circuit", id, cause);
      if (active.current) {
        setError("所选布局载入失败，已保留当前赛道。");
        return;
      }
      if (id !== DEFAULT_TRACK_ID) {
        try {
          const fallback = await activateTrack(DEFAULT_TRACK_ID);
          if (token !== request.current) return;
          apply(fallback.id);
          setError("上次选择的布局载入失败，已恢复大奖赛布局。");
          return;
        } catch (fallbackError) {
          if (token !== request.current) return;
          console.warn("Unable to restore the default circuit", fallbackError);
        }
      }
      setError("赛道载入失败");
    }
  }, []);

  useEffect(() => {
    const eventCode = new URLSearchParams(location.search).get("event");
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 4000);
    if (!eventCode) { clearTimeout(timer); void select(loadStoredTrackId()); }
    else void (async () => {
      try {
        if (!/^[\w-]{16}$/.test(eventCode)) throw Error("invalid event code");
        const url = new URL("/api/race-event", location.origin);
        url.searchParams.set("code", eventCode);
        const response = await fetch(url, { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw Error("event unavailable");
        const preset = await response.json();
        if (controller.signal.aborted) return;
        preset.vehicle = normalizeRaceCar(preset.vehicle);
        setRaceCar(preset.vehicle);
        setRaceEvent(preset);
        await select(preset.trackId, { remember: false });
      } catch {
        setRaceCar(null);
        setRaceEvent(null);
        await select(loadStoredTrackId());
        setError("赛事配置暂不可用，已回到自由练习。");
      } finally { clearTimeout(timer); }
    })();
    return () => { request.current++; clearTimeout(timer); controller.abort(); };
  }, [select]);

  useEffect(() => {
    if (!activeId || !error) return;
    const timer = window.setTimeout(() => setError(""), 6000);
    return () => window.clearTimeout(timer);
  }, [activeId, error]);

  const restart = useCallback(() => setMounted(value => value + 1), []);
  const exitHref = (() => { const url = new URL(location.href); url.searchParams.delete("event"); return url.pathname + url.search; })();
  const changeCircuit = useCallback((id: string, opts?: { remember?: boolean }) => {
    if (raceEvent && id !== raceEvent.trackId) {
      setError("赛事配置已指定赛道。退出赛事后可以自由切换。");
      return;
    }
    return select(id, raceEvent ? { remember: false } : opts);
  }, [raceEvent, select]);

  if (!activeId) return (
    <div className="lab-boot">
      <strong>PITWALL RACE</strong>
      <span role="status">{error || "正在准备赛道"}</span>
      {error && <button type="button" onClick={() => void select(loadStoredTrackId())}>重试</button>}
    </div>
  );

  return (
    <main data-track-id={activeId} className="h-dvh w-full overflow-hidden bg-lc-void">
      <h1 className="sr-only">PITWALL RACE · 车手座舱</h1>
      <LibreCorsaSimulator
        key={`${activeId}:${mounted}`}
        trackId={activeId}
        onSelectTrack={changeCircuit}
        onRestart={restart}
        raceEvent={raceEvent?.trackId === activeId ? raceEvent : null}
        pitwallLobby={raceEvent?.trackId === activeId && raceEvent.mode === "multiplayer"
          ? setup => <RaceRoom key={raceEvent.code} event={raceEvent} exitHref={exitHref} setup={setup} />
          : undefined}
      />
      {raceEvent?.trackId === activeId && raceEvent.mode !== "multiplayer" &&
        (raceEvent.mode === "drill" || (raceEvent.mode === "solo" && raceEvent.managedSolo === true)
          ? <AIDrill key={raceEvent.code} event={raceEvent} exitHref={exitHref} />
        : <aside className="racewall-event" aria-label="裁判台赛事">
            <div><small>AI 测试赛 · {raceCarName(raceEvent.vehicle)}</small><strong>{raceEvent.name}</strong></div>
            <a href={exitHref}>退出赛事</a>
          </aside>)}
      <DriverWall circuitId={activeId} />
      <div role="alert" className="lc-ui-zoom pointer-events-none fixed right-[max(1rem,env(safe-area-inset-right))] bottom-[calc(env(safe-area-inset-bottom,0px)+1rem)] left-[max(1rem,env(safe-area-inset-left))] z-(--z-lc-notice) mx-auto flex w-fit max-w-[calc(100%-2rem)] justify-center">
        {error && <Toast tone="bad">{error}</Toast>}
      </div>
    </main>
  );
}

import { DreDrive } from "./racewall/dre-native";
const driveElectric = document.documentElement.hasAttribute('data-dre26') &&
  !new URLSearchParams(location.search).has('event') && location.pathname.startsWith('/drive/dre26/');
preferLandscape();
initSafeArea();
if (document.fonts?.load) {
  // Select the broadcast face only on devices that already have both cuts.
  // The declarations have local() sources only and never make a network request.
  void Promise.all([400, 700].map(weight => document.fonts.load(`${weight} 16px "PITWALL Local Broadcast"`, "AB12")))
    .then(faces => {
      if (faces.every(face => face.length > 0)) document.documentElement.dataset.pitwallLocalBroadcastFont = "";
    }, () => {});
}
createRoot(document.getElementById("root")!).render(<I18nProvider>{raceView.enabled ? <RaceBroadcast /> : driveElectric ? <DreDrive /> : <LocalDrive />}</I18nProvider>);
