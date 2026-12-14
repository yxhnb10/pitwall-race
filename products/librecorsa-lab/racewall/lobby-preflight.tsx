import React, { useState } from "react";
import { keyLabel, padButtonLabel, pedalSourceText, type KeyAction, type PadPedalSource } from "@/lib/input/bindings";
import type { LobbyDevice, RaceLobbySetup } from "./room-protocol";
import { InputCheck, launchKeys } from "./input-check";

const devices = [
  { id: "keyboard", label: "键盘", action: "调整键位" },
  { id: "controller", label: "手柄", action: "设置手柄" },
  { id: "wheel", label: "方向盘", action: "校准方向盘" },
  { id: "touch", label: "触屏", action: "设置触屏" },
] as const;

const keyboardRows: ReadonlyArray<readonly [KeyAction, string]> = [
  ["throttle", "油门"], ["brake", "刹车"], ["steerLeft", "左转"], ["steerRight", "右转"],
  ["shiftUp", "升挡"], ["shiftDown", "降挡"], ["clutch", "离合"],
  ["pitLimiter", "维修区限速"], ["camera", "切换视角"],
  ["overtake", "超车模式"], ["aero", "直道模式"],
];
const pedal = (value: PadPedalSource | null) => value?.kind === "button" ? padButtonLabel(value.button) : value
  ? pedalSourceText(value) : "未绑定";

function KeyCaps({ keys }: { keys: readonly string[] }) {
  const labels = keys.map(keyLabel).filter(Boolean);
  return labels.length ? <span className="race-key-caps">{labels.map((label, i) => <kbd key={i}>{label}</kbd>)}</span> : <span>未绑定</span>;
}

export function LobbyPreflight({ setup, ready }: { setup: RaceLobbySetup; ready: boolean }) {
  const { settings, openSettings } = setup;
  const [selected, setSelected] = useState<LobbyDevice | null>(null);
  const touchEnabled = settings.touch.mode === "on" ||
    (settings.touch.mode === "auto" && window.matchMedia("(pointer: coarse)").matches);
  const selectedDevice = selected ?? (touchEnabled && settings.device === "keyboard" ? "touch" : settings.device);
  const device = devices.find(item => item.id === selectedDevice) ?? devices[0];
  const { autoGearbox, padButtons, padTuning: { pedalSources }, wheel, touch } = settings;
  const mapped = (binding: unknown) => binding == null ? "待校准" : "已校准";
  const desc: Record<LobbyDevice, Array<[string, string]>> = {
    keyboard: [],
    controller: [
      ["转向", "左摇杆（手柄陀螺仪开启时可倾斜转向）"],
      ["油门", pedal(pedalSources.throttle)], ["刹车", pedal(pedalSources.brake)],
      ["升挡", padButtonLabel(padButtons.shiftUp)], ["降挡", padButtonLabel(padButtons.shiftDown)],
      ["维修区限速", padButtonLabel(padButtons.pitLimiter)], ["切换视角", padButtonLabel(padButtons.camera)],
      ["暂停菜单", padButtonLabel(padButtons.pause)],
    ],
    wheel: [
      ["方向盘", mapped(wheel.steer)], ["油门踏板", mapped(wheel.throttle)], ["刹车踏板", mapped(wheel.brake)],
      ["离合踏板", wheel.clutch ? "已校准" : "未设置"], ["力反馈", wheel.ffbEnabled ? "已启用" : "关闭"],
    ],
    touch: [
      ["触屏控件", touchEnabled ? "开启" : "关闭"], ["布局", touch.layout === "buttons" ? "按键" : "滑条"],
      ["转向", touch.tiltSteer ? "倾斜手机（需要传感器权限）" : touch.layout === "buttons" ? "按住左右键" : "拖动方向滑条"],
      ["油门和刹车", touch.layout === "buttons" ? "按住对应踏板键" : "上下拖动踏板滑条"],
      ["视角和暂停", "驾驶画面的视角与暂停按钮"],
    ],
  };
  return (
    <section className="race-preflight" data-race-preflight="" aria-labelledby="race-preflight-title">
      <div className="race-preflight-head">
        <h3 id="race-preflight-title">赛前准备</h3>
        <span>{autoGearbox ? "自动换挡" : "手动换挡"}</span>
      </div>
      <div className="race-preflight-controls">
        <select aria-label="查看设备操作" value={device.id} onChange={e => setSelected(e.target.value as LobbyDevice)}>
          {devices.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
        <button type="button" disabled={!ready} onClick={() => openSettings(device.id)}>{device.action}</button>
        <button type="button" disabled={!ready} onClick={() => openSettings("assists")}>驾驶辅助</button>
      </div>
      {device.id === "keyboard" ? <div className="race-preflight-quick" data-race-quick-bindings="">
        <span>油门 <KeyCaps keys={settings.keys.throttle} /></span>
        <span>刹车 <KeyCaps keys={settings.keys.brake} /></span>
        <span>发车离合 <KeyCaps keys={launchKeys(settings)} /></span>
      </div> : device.id === "controller" ? <div className="race-preflight-quick" data-race-quick-bindings="">
        <span>油门 <strong>{pedal(pedalSources.throttle)}</strong></span>
        <span>刹车 <strong>{pedal(pedalSources.brake)}</strong></span>
        <span>发车离合 <strong>{pedalSources.clutch ? pedal(pedalSources.clutch) : padButtonLabel(padButtons.shiftUp)}</strong></span>
      </div> : <p className="race-preflight-note" data-race-quick-bindings="">
        {device.id === "wheel" ? "赛前请校准方向、油门和刹车，检查踏板回位。" : "触屏布局和倾斜转向可在设置中调整。"}
      </p>}
      <InputCheck device={device.id} settings={settings} />
      <details>
        <summary>操作速查</summary>
        {device.id === "keyboard" ? <dl className="race-preflight-bindings">
          {keyboardRows.map(([id, label]) => <div key={id}><dt>{label}</dt><dd><KeyCaps keys={settings.keys[id]} /></dd></div>)}
          <div><dt>暂停菜单</dt><dd><kbd>Esc</kbd></dd></div>
        </dl> : <dl className="race-preflight-bindings">
          {desc[device.id].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>}
        {device.id === "wheel" && <p className="race-preflight-note">拨片和其他按键在方向盘设置中绑定。先确认设备有输入，再点准备。</p>}
      </details>
      <details>
        <summary>比赛流程与旗号</summary>
        <ol className="race-preflight-procedure">
          <li>设置好操作后点「准备发车」。看到绿灯再驶出，完成一圈暖胎并停回指定发车格。暖胎圈禁用直道模式。</li>
          <li>就位后挂一挡，按住离合并给油。五盏红灯全灭后松开离合。没有单独绑定离合时，按住升挡键或拨片。</li>
          <li>区段黄旗时减速、禁止超车。虚拟安全车（VSC）期间保持正 Delta，出现负值就减速。保持队位直至绿旗。</li>
          <li>红旗时按提示返回维修区排队，等待裁判放行。</li>
        </ol>
      </details>
    </section>
  );
}
