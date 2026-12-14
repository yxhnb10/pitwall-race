// Installed clients also have a landscape manifest. Tabs need a user gesture
// for fullscreen; iOS Safari can still require a physical turn of the phone.
export function preferLandscape() {
  if (!matchMedia("(pointer: coarse)").matches && navigator.maxTouchPoints === 0) return;
  const portrait = matchMedia("(orientation: portrait)");
  const phone = matchMedia("(max-width: 600px)");
  const installed = matchMedia("(display-mode: standalone), (display-mode: fullscreen)").matches;
  const orientation = screen.orientation as ScreenOrientation & { lock?(mode:"landscape"):Promise<void> };
  let dismissed = false;
  let pending = false;
  let attempted = false;
  const cue = document.createElement("button");
  cue.type = "button";
  cue.className = "pitwall-turn-phone";
  cue.textContent = "请将手机横过来驾驶　×";
  cue.setAttribute("aria-label","横屏驾驶，关闭提示");
  document.body.append(cue);
  const update = () => { cue.hidden = dismissed || !phone.matches || !portrait.matches; };
  cue.addEventListener("click", () => { dismissed = true; update(); });
  window.addEventListener("resize", update);
  update();
  const lock = async () => {
    if (pending) return;
    pending = true;
    try {
      if (!installed && document.fullscreenEnabled && !document.fullscreenElement) {
        await document.documentElement.requestFullscreen({ navigationUI: "hide" });
      }
      await orientation?.lock?.("landscape");
    } catch { /* The user can still rotate the device or dismiss the cue. */ }
    finally { pending = false; update(); }
  };
  if (installed) void lock();
  window.addEventListener("pointerup", event => {
    if (event.pointerType !== "touch" || event.target === cue || attempted) return;
    attempted = true;
    void lock();
  }, {capture:true});
}
