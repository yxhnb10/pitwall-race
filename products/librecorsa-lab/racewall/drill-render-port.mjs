// Keep the native renderer's plans and the user's resolution floor. The
// driving and TV views feed their own actual draw cadence into the same policy.
export function drillRenderPort(once) {
  return source => [
    ['  QualityGovernor,\n', ''],
    ['  type GovernorEvent,\n', ''],
    ['} from "@/lib/render/adaptive-quality";',
      '} from "@/lib/render/adaptive-quality";\nimport { RaceQualityGovernor as QualityGovernor, localDrawProbe } from "@pitwall/race-quality";\ntype GovernorEvent = NonNullable<ReturnType<QualityGovernor["frame"]>>;'],
    ['    const displayRate = new DisplayRate();', '    const displayRate = new DisplayRate();\n    const drawProbe = localDrawProbe();'],
    ['      displayRate.add(nowMs - lastTimeMs);', '      const probeStarted = drawProbe ? performance.now() : 0;\n      displayRate.add(nowMs - lastTimeMs);'],
    ['          startupMonitor?.end("render");', '          startupMonitor?.end("render");\n          drawProbe?.(nowMs, probeStarted, governor.level, renderer.getPixelRatio(), renderer.info.render.calls);'],
    ['      if (driving && settingsNow.graphics.autoQuality && !inVr) {',
      '      if ((driving || raceView.enabled || (drill.connected && drill.room?.raceId)) && settingsNow.graphics.autoQuality && !inVr && !gpuLost && !document.hidden && !this.snapshot.paused) {'],
    ['      const lowered = loweredSummary(g.quality, g.renderScale, event.level, opts);',
      '      if (event.kind === "restore") {\n        sessionPerf?.note(nowMs, "Restored graphics one level, " + why);\n        return;\n      }\n      const lowered = loweredSummary(g.quality, g.renderScale, event.level, opts);'],
  ].reduce((text, [from, to]) => once(text, from, to), source);
}
