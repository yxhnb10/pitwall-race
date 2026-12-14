import React, { useEffect, useState } from "react";
import { connectedPads, DeviceInputReader, findPad } from "@/lib/input/device-input";
import { keyLabel } from "@/lib/input/bindings";
import { loadPlayerSettings, type PlayerSettings } from "@/lib/settings/player-settings";
import type { LobbyDevice } from "./room-protocol";

const controls = ["steerLeft", "steerRight", "throttle", "brake", "clutch"] as const;
const titles = ["左转", "右转", "油门", "刹车", "离合"];
const idle = [0, 0, 0, 0, 0];
export const launchKeys = (settings: PlayerSettings) => settings.keys.clutch.length ? settings.keys.clutch : settings.keys.shiftUp;
const percent = (n: number) => Math.max(0, Math.min(100, Math.round(100 * n))) || 0;

// Read a separate input frame. No driving commands, HID requests or changes to the bindings.
function Signals({ device, settings }: { device: LobbyDevice; settings: PlayerSettings }) {
  const [levels, setLevels] = useState(idle);
  const [note, setNote] = useState("");
  useEffect(() => {
    if (device === "touch") return;
    if (device === "keyboard") {
      const held = new Set<string>();
      const bindings = controls.map(k => k === "clutch" ? launchKeys(settings) : settings.keys[k]);
      const bound = new Set(bindings.flat());
      const update = (e: KeyboardEvent) => {
        if (!bound.has(e.code)) return;
        if (e.type === "keydown") {
          if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.defaultPrevented ||
              (e.target instanceof HTMLElement && (e.target.isContentEditable ||
                e.target.closest("input,textarea,select,[role=dialog]")))) return;
          // The title menu uses E for its next tab. While measuring a bound control,
          // claim that key before menu navigation handles it, including repeats.
          if (e.target === document.body || (e.target instanceof Element && e.target.closest(".race-input-check"))) {
            e.preventDefault();
          }
          if (e.repeat) return;
          held.add(e.code);
        } else held.delete(e.code);
        setLevels(bindings.map(keys => keys.some(key => held.has(key)) ? 100 : 0));
      };
      const clear = () => { held.clear(); setLevels(idle); };
      window.addEventListener("keydown", update, true);
      window.addEventListener("keyup", update);
      window.addEventListener("blur", clear);
      return () => {
        window.removeEventListener("keydown", update, true);
        window.removeEventListener("keyup", update);
        window.removeEventListener("blur", clear);
      };
    }
    const reader = new DeviceInputReader();
    const wheel = settings.wheel;
    const sample = () => {
      if (document.hidden) return;
      let pads;
      try { pads = connectedPads(); }
      catch { setNote("浏览器限制了设备读取，请检查权限。"); setLevels(idle); return; }
      if (device === "controller") pads = pads.filter(p => p.mapping === "standard");
      if (device === "wheel" && !wheel.steer) {
        setNote("请先校准转向及踏板。"); setLevels(idle); return;
      }
      const frame = reader.read(pads, device === "controller" ? { ...settings, wheel: { ...wheel, steer: null } } : settings, 0.05);
      if (frame.source !== device) {
        setNote(device === "wheel" ? "方向盘未连接，请转动后重试。" : "请按一下手柄按键，等待浏览器识别。");
        setLevels(idle); return;
      }
      const missing = device === "wheel" && [wheel.steer, wheel.throttle, wheel.brake, ...(wheel.clutch ? [wheel.clutch] : [])]
        .some(b => !b || findPad(pads, b.padId)?.axes[b.axis] == null);
      setNote(missing ? "请检查转向和踏板的连接及校准。" : device === "wheel" ? "转动方向盘，踩下踏板再松开。" : "拨动左摇杆，按下踏板键再松开。");
      const x = frame.padSteer ?? frame.analogSteer ?? 0;
      const bound = device === "wheel" ? frame.wheelClutchConnected : settings.padTuning.pedalSources.clutch;
      const values = [-x, x, frame.throttle, frame.brake, !bound && frame.held?.has("shiftUp") ? 1 : frame.clutch].map(percent);
      setLevels(old => values.every((v, i) => old[i] === v) ? old : values);
    };
    sample();
    const id = window.setInterval(sample, 50);
    return () => window.clearInterval(id);
  }, [device, settings]);

  const press = (i: number, v: number) => setLevels(old => old.map((p,j) => i === j ? v : p));
  return <div data-device-signals={device}>
    <p role="status" className="race-preflight-note">{device === "keyboard" ? (launchKeys(settings).length
      ? `手动发车时按住 ${launchKeys(settings).map(keyLabel).join(" / ")} 并给油，灯灭松开离合。松开后读数应回到 0。`
      : "请先绑定离合或升挡键。") :
      device === "touch" ? "按住下方按键，试试同时转向和加速。" : note}</p>
    <div className="race-input-levels">
      {controls.map((key, i) => <div key={key}>
        {device === "touch" ? <button type="button"
          onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); press(i, 100); }}
          onLostPointerCapture={() => press(i, 0)} onPointerCancel={() => press(i, 0)} onPointerUp={() => press(i, 0)}
          onKeyDown={e => { if (e.key === " " || e.key === "Enter") press(i, 100); }}
          onKeyUp={() => press(i, 0)} onBlur={() => press(i, 0)}
          onContextMenu={e => e.preventDefault()}>{titles[i]}</button> : <span>{titles[i]}</span>}
        <meter aria-label={titles[i]} min={0} max={100} value={levels[i]} />
        <strong>{levels[i]}%</strong>
      </div>)}
    </div>
  </div>;
}

export function InputCheck({ device, settings }: { device?: LobbyDevice; settings?: PlayerSettings }) {
  const [open, setOpen] = useState(false);
  const [saved] = useState(() => settings ?? loadPlayerSettings());
  const prefs = settings ?? saved;
  const touch = prefs.touch.mode === "on" || (prefs.touch.mode === "auto" && matchMedia("(pointer: coarse)").matches);
  const active = device ?? (touch && prefs.device === "keyboard" ? "touch" : prefs.device);
  return <details className="race-input-check" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>试一下转向和踏板</summary>
    {open && <Signals key={active} settings={prefs} device={active} />}
  </details>;
}
