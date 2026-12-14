const edges = ["top", "right", "bottom", "left"];

export function initSafeArea(sdk = window.toy) {
  // The package runs with browser safe areas when it has no Toy host.
  if (typeof sdk?.isSupport !== "function") return;
  let stop, revision = 0;
  const root = document.documentElement;
  const apply = state => {
    if (!state?.safeArea) return;
    for (const edge of edges) {
      const value = state.safeArea[edge];
      if (Number.isFinite(value) && value >= 0 && value <= 1024) {
        root.style.setProperty("--host-" + edge, value + "px");
      }
    }
  };
  const supports = async name => {
    try { return typeof sdk[name] === "function" && await sdk.isSupport(name); }
    catch { return false; }
  };
  async function listen() {
    const started = ++revision;
    const [canGet, canListen] = await Promise.all([
      supports("getContainerState"),
      supports("onContainerChange")
    ]);
    if (started !== revision) return;
    let pushed = false;
    if (canListen) {
      try {
        stop = sdk.onContainerChange(state => {
          if (started !== revision) return;
          pushed = true;
          apply(state);
        });
      } catch {}
    }
    if (canGet) {
      try {
        const state = await sdk.getContainerState();
        if (started === revision && !pushed) apply(state);
      } catch {}
    }
  }
  window.addEventListener("pagehide", () => {
    revision++;
    if (typeof stop === "function") stop();
    stop = undefined;
  });
  window.addEventListener("pageshow", event => { if (event.persisted) void listen(); });
  void listen();
}
