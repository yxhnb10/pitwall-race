"""Render the benchmark's input and response traces with matplotlib."""
import json
from pathlib import Path
import sys

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib import font_manager


file = Path(sys.argv[1])
data = json.loads(file.read_text(encoding="utf-8"))
font = Path("C:/Windows/Fonts/msyh.ttc")
if font.exists():
    font_manager.fontManager.addfont(str(font))
    plt.rcParams["font.family"] = font_manager.FontProperties(fname=str(font)).get_name()
plt.rcParams.update({
    "axes.unicode_minus": False, "axes.edgecolor": "#c5ccd4", "axes.labelcolor": "#343940",
    "xtick.color": "#59636e", "ytick.color": "#59636e", "font.size": 10,
    "axes.spines.top": False, "axes.spines.right": False,
})
cases = [c for c in data["cases"] if c["id"] != "actual-gamepad"]
fig, ax = plt.subplots(len(cases), 2, figsize=(11, 7.8))
fig.patch.set_facecolor("#f7f9fb")
fig.text(.075, .95, "RISE 短布局 · 赛车物理 A/B", fontsize=20, weight="bold", color="#141b21")
fig.text(.075, .913, "每行左侧是手柄输入，右侧另用绿色虚线显示 Skidpad 对齐轮角后的结果", color="#47515f")
fig.subplots_adjust(left=.085, right=.97, bottom=.135, top=.852, hspace=.68, wspace=.30)
for n, case in enumerate(cases):
    controls, response = ax[n]
    inputs = case["inputs"]
    for key, label, color in (("steer", "摇杆", "#596579"), ("brake", "LT 制动", "#8864ad"), ("throttle", "RT 油门", "#25764c")):
        controls.plot([r["t"] for r in inputs], [r[key] for r in inputs], label=label, lw=1.9, color=color)
    controls.set_title(case["name"], loc="left", fontweight="bold")
    controls.set_ylim(-1.03, 1.03)
    if n == 0:
        controls.legend(loc="lower left", fontsize=8, frameon=False, ncol=3)
    if case["id"] == "kerb":
        field, scale, description = "upMps", 1, "车身垂向速度（m/s）"
    else:
        field, scale, description = "speedMps", 3.6, "行驶速度（km/h）"
    for engine, label, color, style in zip(data["engines"], ("LC26", "原映射", "对齐轮角"), ("#cb402b", "#1762ad", "#338163"), ("-", "-", "--")):
        frames = next(c["frames"] for c in engine["cases"] if c["id"] == case["id"])
        group = [(f["t"], f[field] * scale) for f in frames if isinstance(f.get(field), (int, float))]
        if group:
            response.plot(*zip(*group), label=label, lw=2, color=color, linestyle=style)
        if field == "upMps":
            contacts = [(f["t"], f[field] * scale) for f in frames if isinstance(f.get(field), (int, float))
                        and (f.get("onKerb") or f.get("kerb") or "kerb" in (f.get("wheelSurfaces") or f.get("wheelSurface") or []))]
            if contacts:
                response.scatter(*zip(*contacts), color=color, s=9, marker="o", zorder=3)
    response.set_title(description, loc="left")
    if n == 0:
        response.legend(loc="best", fontsize=9, frameon=False, ncol=3)
    for panel in (controls, response):
        panel.set_xlim(0, case["durationS"])
        panel.set_xlabel("时间（秒）", fontsize=9)
        panel.grid(axis="y", color="#e4e9ef", lw=.7)
        panel.set_axisbelow(True)
fig.text(.085, .036, "路肩图中的圆点标记轮胎接触路肩。不同轨迹会采到不同坡度，波形差异不能单独用来评判谁更真实。",
         color="#47515f", fontsize=9)
fig.savefig(file.with_name("rise-physics-ab.png"), dpi=170)
