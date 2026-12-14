// Loopback QA controller. All motion is the real player's stock analogue input;
// the guide never changes the vehicle state or transmits telemetry itself.
export async function installManagedPilotGuide(page, layout, options = {}) {
  const geometry = {
    length: layout.length, entry: layout.entryS, exit: layout.exitS, limit: layout.pitKmh,
    laneLength: layout.laneLength, merge: layout.merge, start: layout.start, end: layout.end,
    samples: layout.samples.map(({ s, p, t, v, w }) => ({ s, p, t, v, w })),
    lane: layout.lane, grid: layout.grid, boxes: layout.serviceBoxes,
  };
  await page.addInitScript(({ geo, config }) => {
    if (location.hostname !== "127.0.0.1" || !new URLSearchParams(location.search).has("proof")) return;
    const id = "PITWALL QA analogue device";
    const pad = { id, index: 0, mapping: "standard", connected: true, axes: [0, 0, 0, 0],
      buttons: Array.from({ length: 17 }, () => ({ value: 0, pressed: false, touched: false })) };
    const orig = navigator.getGamepads.bind(navigator);
    let enabled = false, connected = false, state = { mode: "disable" }, trace = null, travelled = 0, lastS = null, lastStamp = 0;
    const set = (axis, throttle, brake) => {
      pad.axes[0] = axis;
      for (const [ix, value] of [[6, brake], [7, throttle]]) Object.assign(pad.buttons[ix],
        { value, pressed: value > .15, touched: value > 0 });
    };
    // Keep the device connected while neutral so keyboard/clutch handoff does
    // not trip the stock wheel-unplug safety pause during the start sequence.
    Object.defineProperty(navigator, "getGamepads", { value: () => connected ? [pad] : orig() });
    try {
      const settings = JSON.parse(localStorage.getItem("bugesera.settings.v1") || "{}");
      settings.wheel = { ...settings.wheel, steer: { padId: id, axis: 0, center: 0, invert: false },
        rotationDeg: 360, steerDeadzone: 0, steerSmoothingS: 0, brakeGamma: 1,
        throttle: null, brake: null, clutch: null };
      settings.autoGearbox = true;
      localStorage.setItem("bugesera.settings.v1", JSON.stringify(settings));
    } catch { /* The default standard-controller reader remains available. */ }
    const limit = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
    const wrap = d => (d % geo.length + geo.length) % geo.length;
    const diff = (a, b) => wrap(a - b + geo.length * .5) - geo.length * .5;
    const mix = (a, b, f) => a + (b - a) * f;
    const smooth = v => { const f = limit(v, 0, 1); return f * f * (3 - 2 * f); };
    const nearest = (list, distance, prop) => {
      let left = 0, right = list.length - 1;
      while (left < right) {
        const mid = (left + right + 1) >>> 1;
        if (list[mid][prop] > distance) right = mid - 1; else left = mid;
      }
      return left;
    };
    const road = at => {
      const s = wrap(at), points = geo.samples, i = nearest(points, s, "s");
      const p = points[i], q = points[(i + 1) % points.length], ds = wrap(q.s - p.s);
      const f = ds ? wrap(s - p.s) / ds : 0, [tx, , tz] = p.t, norm = Math.hypot(tx, tz) || 1;
      return { x: mix(p.p[0], q.p[0], f), z: mix(p.p[2], q.p[2], f), rx: -tz / norm, rz: tx / norm,
        v: mix(p.v, q.v, f), w: mix(p.w, q.w, f) };
    };
    const withOffset = (p, offset) => ({ x: p.x + p.rx * offset, z: p.z + p.rz * offset });
    const lane = at => {
      const m = limit(at, 0, geo.laneLength), a = geo.lane[nearest(geo.lane, m, "at")];
      const f = limit((m - a.at) / a.length, 0, 1);
      return { x: a.a + a.dx * f, z: a.b + a.dz * f, rx: -a.dz / a.length, rz: a.dx / a.length };
    };
    const lanePosition = (x, z) => {
      let d = Infinity, m = 0;
      for (const a of geo.lane) {
        const f = limit(((x - a.a) * a.dx + (z - a.b) * a.dz) / (a.length ** 2), 0, 1);
        const squared = (x - a.a - f * a.dx) ** 2 + (z - a.b - f * a.dz) ** 2;
        if (squared < d) { d = squared; m = a.at + f * a.length; }
      }
      return { m, d: Math.sqrt(d) };
    };
    const setMode = (mode, opts = {}) => {
      if (!["track", "warmup", "pit", "offrun", "neutral", "sc-follow", "disable"].includes(mode)) return false;
      const s = window.__labDrivingState?.();
      enabled = mode !== "disable";
      connected ||= enabled;
      state = { mode, grid: opts.grid ?? s?.drillRoom?.drivers?.find(d => d.id === s.drillRoom.pilotId)?.grid ?? 1,
        ...opts, started: performance.now(), phase: "approach" };
      travelled = 0;
      lastS = null;
      set(0, 0, 0);
      return true;
    };
    Object.assign(window, { __pitwallQAGuide: setMode, __pitwallQAGuideRead: () => ({ ...state, ...trace, travelled }) });
    function update() {
      requestAnimationFrame(update);
      if (!enabled) return;
      const stamp = performance.now();
      // Keep reads bounded while feeding current controls on every stock input tick.
      if (stamp - lastStamp < 33) return;
      lastStamp = stamp;
      const f = window.__labDrivingState?.();
      if (f?.phase !== "driving" || !f.drillRoom?.pilotId || !f.position || !f.right) { set(0, 0, 0); return; }
      const [, , z] = f.position, x = f.position[0], s = wrap(f.s), speed = Math.max(0, f.speed);
      const step = lastS == null ? 0 : diff(s, lastS);
      if (Math.abs(step) < 25) travelled += Math.max(0, step);
      lastS = s;
      let local = road(s), look = limit(5.5 + speed * .28, 5.5, 20), aim = road(s + look);
      const cap = state.maxSpeed ?? config.maxSpeed ?? 43;
      const pace = limit(state.paceScale ?? config.paceScale ?? .66, .35, .85);
      let desired = Math.min(cap, (local.v || 140) * pace / 3.6);
      for (const gap of [10, 22, 38, 61]) {
        const ahead = road(s + gap);
        const turnCap = (ahead.v || 140) * pace / 3.6;
        desired = Math.min(desired, Math.sqrt(turnCap ** 2 + 2 * 4 * gap));
      }
      if (state.mode === "neutral") desired = Math.min(desired, state.maxSpeed ?? 24);
      if (state.mode === "sc-follow") {
        const room = f.drillRoom, sc = room.safetyCar;
        const self = sc?.self ?? sc?.drivers?.find(row => row.id === room.pilotId);
        if (room.flag === "sc" && sc && self?.cleared !== true) {
          const serviceRoute = sc.route === "exit" || sc.phase === "deployed";
          if (serviceRoute) desired = Math.min(desired, 28);
          else if (Number.isFinite(self?.targetKmh) && self.targetKmh > 0) desired = Math.min(desired, self.targetKmh / 3.6);
          const ahead = self?.ahead === "sc" && sc.route === "track" ? sc.pose
            : f.drill?.cars?.find(row => row.id === self?.ahead && !row.removed && !row.retired);
          const gap = Number.isFinite(ahead?.s) ? diff(ahead.s, s) : null;
          if (gap !== null && gap >= -3 && gap <= 100 && Number.isFinite(ahead?.speed)) {
            const speedAhead = ahead.speed / 3.6;
            desired = Math.min(desired, Math.max(2, speedAhead + (gap - 17) * .65));
          }
        }
      }
      if (state.mode === "warmup") {
        desired = Math.min(desired, state.maxSpeed ?? 34);
        const target = geo.grid[state.grid - 1], remain = diff(target.s, s);
        // Align to the real grid paint only on returning from the full lap.
        if (travelled > geo.length * .77 && remain < 100 && remain > -12) {
          state.phase = "parking";
          const mid = road(target.s);
          const lateral = (target.x - mid.x) * mid.rx + (target.z - mid.z) * mid.rz;
          const ahead = remain - look;
          if (ahead <= 0) {
            aim = { x: target.x - ahead * Math.sin(target.yawRad), z: target.z - ahead * Math.cos(target.yawRad) };
          } else aim = withOffset(aim, lateral * smooth((90 - ahead) / 67));
          desired = remain <= 1.25 ? 0 : Math.min(desired, Math.sqrt(2 * 3.6 * Math.max(0, remain - .7)));
          if (speed < .8 && Math.hypot(x - target.x, z - target.z) < 2.9) {
            state.phase = "parked"; desired = 0;
          }
        } else if (state.phase === "parked") desired = 0;
      }
      if (state.mode === "pit") {
        const remain = diff(geo.entry, s);
        const box = geo.boxes[state.grid - 1];
        // Blend into the surveyed pit road upstream of its gate. Once in,
        // track lane projection and the actual assigned pit-box coordinates.
        if (state.phase === "approach" && remain <= 105 && remain > -24) {
          const target = lane(0), mid = road(geo.entry);
          const offset = (target.x - mid.x) * mid.rx + (target.z - mid.z) * mid.rz;
          aim = remain > look ? withOffset(aim, offset * smooth((96 - (remain - look)) / 85)) : lane(look - remain);
          desired = Math.min(desired, 21.1);
          const proj = lanePosition(x, z);
          if (remain <= 2 && proj.d < 7) state.phase = "lane";
        }
        if (state.phase === "lane" || state.phase === "released") {
          const { m, d } = lanePosition(x, z);
          const pit = window.__labPitState?.()?.pit ?? f.race?.pit ?? null;
          if (pit?.phase === "servicing") {
            state.serviced = true;
            state.serviceAt ??= stamp;
          }
          const dwell = limit(state.dwellMs ?? config.dwellMs ?? 4800, 2200, 10_000);
          if (state.serviced && pit?.phase !== "servicing" && stamp - state.serviceAt >= dwell) state.phase = "released";
          look = limit(4.8 + speed * .28, 4.8, 12);
          aim = lane(m + look);
          desired = Math.min(geo.limit / 3.6 - 1.1, 22);
          if (state.phase === "released" && box && m - box.m < 26) {
            // Rejoin forward from beside the fast lane. A close target on
            // the lane centre can point a stationary test car at the wall.
            const at = lane(box.m), offset = (box.x - at.x) * at.rx + (box.z - at.z) * at.rz;
            const ahead = m + 19;
            aim = withOffset(lane(ahead), offset * (1 - smooth((ahead - box.m) / 30)));
            desired = Math.min(desired, 5.5);
          }
          if (state.phase !== "released" && box) {
            const left = box.m - m;
            const at = lane(box.m);
            const off = (box.x - at.x) * at.rx + (box.z - at.z) * at.rz;
            if (left - look < 43) aim = withOffset(aim, off * smooth((43 - (left - look)) / 30));
            if (left - look <= 0) aim = { x: box.x + box.sin * (look - left), z: box.z + box.cos * (look - left) };
            desired = left <= .85 || state.serviced ? 0 :
              Math.min(desired, Math.sqrt(2 * 3.6 * Math.max(0, left - .55)));
            if (!state.serviced && speed < .7 && left > 1.5 && left < 5) desired = 1.8;
          } else if (m + look >= geo.laneLength - 4 || m > geo.merge && d > 3.5) {
            state.phase = "merge"; state.mergeAt = s;
          } else if (box && m > box.m + 18) state.missedBox = true;
        }
        if (state.phase === "merge" || state.phase === "done") {
          const since = wrap(s - state.mergeAt), p = lane(geo.laneLength), mid = road(geo.exit);
          const offset = (p.x - mid.x) * mid.rx + (p.z - mid.z) * mid.rz;
          if (since < 80) {
            aim = withOffset(road(s + look), offset * (1 - smooth((since + look) / 72)));
            desired = Math.min(desired, 27);
          } else state.phase = "done";
        }
      }
      if (state.mode === "offrun") {
        const end = state.s ?? 1830, left = diff(end, s);
        const off = state.offsetM ?? 10.8;
        if (left < 120 && left > -30) {
          state.phase = "leaving";
          look = limit(6 + speed * .30, 6, 20);
          aim = withOffset(road(s + look), off * smooth((95 - (left - look)) / 75));
          desired = left <= 0.8 ? 0 : Math.min(27, Math.sqrt(2 * 4.0 * Math.max(0, left - .6)));
          if (left < 3.5 && speed < 1.1) { desired = 0; state.phase = "stopped"; }
        } else if (state.phase === "stopped") desired = 0;
      }
      const dx = aim.x - x, dz = aim.z - z;
      const [rx, , rz] = f.right;
      const angle = Math.atan2(dx * rx + dz * rz, dx * rz - dz * rx);
      const curvature = 2 * Math.sin(angle) / Math.max(3.2, Math.hypot(dx, dz));
      const steer = limit(Math.atan(3.6 * curvature) / .32, -1, 1);
      const e = desired - speed;
      const throttle = desired < .03 ? 0 : limit(.075 + e * .145, 0, 1);
      const brake = desired < .03 ? 1 : limit(-e * .105 - .03, 0, .76);
      set(desired < .03 && speed < .8 ? 0 : steer, throttle, brake);
      trace = { s, speed, desired, steer, throttle, brake, headingError: angle, aim, x, z,
        pit: f.pitBox?.pitLaneM ?? null, role: f.drillRoom.pilotId, elapsedMs: stamp - state.started };
    }
    requestAnimationFrame(update);
  }, { geo: geometry, config: options });
}

export function setManagedPilotGuide(page, mode, opts = {}) {
  return page.evaluate(([m, o]) => window.__pitwallQAGuide?.(m, o), [mode, opts]);
}
export function readManagedPilotGuide(page) {
  return page.evaluate(() => window.__pitwallQAGuideRead?.());
}
