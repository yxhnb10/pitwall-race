export function gpuStatusHooks(once) {
  const edit = (source, replacements) => replacements.reduce((text, [before, after]) => once(text, before, after), source);
  return {
    "lib/render/gpu-health.ts": source => edit(source, [
      ["let lostThisPage = false;", `let lostThisPage = false;
let liveRendererName: string | null = null;
const liveRendererListeners = new Set<() => void>();

function setLiveRendererName(name: string | null): void {
  if (liveRendererName === name) return;
  liveRendererName = name;
  liveRendererListeners.forEach(listener => listener());
}

export function subscribeLiveSessionRenderer(listener: () => void): () => void {
  liveRendererListeners.add(listener);
  return () => { liveRendererListeners.delete(listener); };
}`],
      ["  if (!name) return;\n  pageRenderer = name;", "  setLiveRendererName(name);\n  if (!name) return;\n  pageRenderer = name;"],
      ["  return lostThisPage ? null : pageRenderer;", "  return liveRendererName;"],
      ["  lostThisPage = true;", "  lostThisPage = true;\n  setLiveRendererName(null);"],
      ["  pageRenderer = null;\n  lostThisPage = false;", "  pageRenderer = null;\n  lostThisPage = false;\n  setLiveRendererName(null);"],
    ]),
    "components/settings/panes/DisplayPane.tsx": source => edit(source, [
      ['import React, { useState } from "react";\nimport { useTranslations } from "use-intl/react";', `import React, { useState, useSyncExternalStore } from "react";
import { useLocale, useTranslations } from "use-intl/react";
import { classifyRenderer, liveSessionRenderer, subscribeLiveSessionRenderer } from "@/lib/render/gpu-health";`],
      ["export function GraphicsTab() {", `const recognizedGpu = /\\b(?:nvidia|geforce|quadro|amd|ati|radeon|intel|adreno|mali|powervr|vivante|videocore|broadcom|xclipse|apple [am]\\d+)\\b/i;
const softwareMarker = /\\b(?:software adapter|cpu rasteri[sz]er|swrast)\\b/i;
const getServerRenderer = () => null;

function GpuStatus() {
  const chinese = /^zh(?:-|$)/i.test(useLocale());
  const renderer = useSyncExternalStore(subscribeLiveSessionRenderer, liveSessionRenderer, getServerRenderer);
  const kind = classifyRenderer(renderer);
  const state = kind === "software" || (renderer && softwareMarker.test(renderer)) ? "software"
    : kind === "weak" || (kind === "ok" && renderer && recognizedGpu.test(renderer)) ? "hardware" : "unknown";
  const copy = chinese ? {
    title: "图形加速",
    hardware: "显卡加速",
    software: "软件渲染",
    unknown: "无法确认",
    masked: "浏览器未公开渲染设备。",
    unavailable: "当前页面暂未读到可用的渲染器。",
    help: "在浏览器设置中开启图形加速，重启浏览器后再检查。",
    physics: "显卡负责画面，车辆物理由 CPU 计算。",
  } : {
    title: "Graphics acceleration",
    hardware: "GPU accelerated",
    software: "Software rendering",
    unknown: "Not verified",
    masked: "The browser has not disclosed the graphics device.",
    unavailable: "The current page has not read an available renderer yet.",
    help: "Enable graphics acceleration in your browser settings, then relaunch the browser and check again.",
    physics: "The GPU draws the scene. Vehicle physics runs on the CPU.",
  };
  return (
    <section aria-label={copy.title} data-gpu-status={state} className="mb-4 min-w-0">
      <div className="flex flex-wrap items-center gap-2" role="status">
        <span className="lc-row-label">{copy.title}</span>
        <Badge tone={state === "hardware" ? "good" : state === "software" ? "warn" : "neutral"} size="sm">{copy[state]}</Badge>
      </div>
      {state !== "unknown" && renderer ? <p className="lc-hint m-0 break-words" data-gpu-renderer>{renderer}</p> : null}
      {state === "unknown" ? <p className="lc-hint m-0">{renderer ? copy.masked : copy.unavailable}</p> : null}
      {state === "software" ? <p className="lc-hint m-0">{copy.help}</p> : null}
      <p className="lc-hint m-0">{copy.physics}</p>
    </section>
  );
}

export function GraphicsTab() {`],
      ['rows={[quality, sharpLow, renderScale, sharpen, frameRate, autoQuality, autoQualityMinScale, driverBody]} first>',
       'rows={[quality, sharpLow, renderScale, sharpen, frameRate, autoQuality, autoQualityMinScale, driverBody]} first before={<GpuStatus />}>'],
    ]),
  };
}
