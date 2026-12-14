import React, { useEffect, useRef, useState } from "react";
import { withBasePath } from "@/lib/base-path";

const pausePreference = "pitwall.race.lobby-audio.paused";
const volumePreference = "pitwall.race.lobby-audio.volume";
const read = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const save = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* This session still works. */ } };
const initialVolume = () => {
  const raw = read(volumePreference);
  const value = raw == null ? .45 : Number(raw);
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : .45;
};

export function LobbyAudio() {
  const panel = useRef<HTMLElement | null>(null);
  const player = useRef<HTMLAudioElement | null>(null);
  const pausedByDriver = useRef(read(pausePreference) === "1");
  const [volume, setVolume] = useState(initialVolume);
  const [volumeAdjustable, setVolumeAdjustable] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);

  function play(audio: HTMLAudioElement) {
    // Browsers can require a gesture to start sound. Treat that as the normal
    // waiting state and retry during the first eligible interaction.
    void audio.play().catch(reason => {
      if (reason?.name === "NotSupportedError") setFailed(true);
    });
  }

  useEffect(() => {
    const audio = player.current;
    const lobby = panel.current?.closest(".league-lobby--preflight");
    if (!audio || !lobby) return;
    audio.volume = .72;
    setVolumeAdjustable(Math.abs(audio.volume - .72) < .01);
    audio.volume = initialVolume();
    const unlock = (event: Event) => {
      if (pausedByDriver.current || audio.error || !audio.paused ||
          (event.target as Element | null)?.closest?.("[data-lobby-audio-toggle]")) return;
      play(audio);
    };
    if (!pausedByDriver.current) play(audio);
    lobby.addEventListener("click", unlock, true);
    return () => {
      lobby.removeEventListener("click", unlock, true);
      audio.pause();
    };
  }, []);

  return (
    <section ref={panel} className="race-lobby-audio" aria-labelledby="race-lobby-audio-title">
      <h3 id="race-lobby-audio-title">候场音频</h3>
      <p>候场期间循环播放。发车流程开始时停止。</p>
      <audio ref={player} src={withBasePath("/media/lobby-audio-check.m4a")} loop preload="none"
        onPlay={() => { setPlaying(true); setFailed(false); }}
        onPause={() => setPlaying(false)} onError={() => setFailed(true)} />
      <div className="race-lobby-audio-controls">
        <button type="button" data-lobby-audio-toggle="" onClick={() => {
          const audio = player.current;
          if (!audio) return;
          if (!audio.paused) {
            pausedByDriver.current = true;
            save(pausePreference, "1");
            audio.pause();
          } else {
            pausedByDriver.current = false;
            save(pausePreference, "0");
            if (audio.error) audio.load();
            setFailed(false);
            play(audio);
          }
        }}>{playing ? "暂停候场音频" : "播放候场音频"}</button>
        {volumeAdjustable ? <><label htmlFor="lobby-audio-volume">音量 <span>{Math.round(volume * 100)}%</span></label>
        <input id="lobby-audio-volume" type="range" min="0" max="100" value={Math.round(volume * 100)}
          onChange={e => {
            const next = Number(e.target.value) / 100;
            setVolume(next);
            if (player.current) player.current.volume = next;
            save(volumePreference, String(next));
          }} /></> : <span className="race-lobby-device-volume">用设备音量键调整</span>}
      </div>
      {failed && <p role="status">音频暂未载入，点播放重试。</p>}
    </section>
  );
}
