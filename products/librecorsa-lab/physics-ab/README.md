# 本地赛车物理 A/B

在 RISE 短布局上比较当前赛车站用的 LC26 和 Skidpad 的真实 WASM 核心。测试代码与比赛服分离。两边从相同位置、方向和速度开始，接收相同输入。本目录不替换任何比赛物理或手柄设置。

## 复现

从仓库根目录运行。默认读取本机已经安装的 LibreCorsa 原版及其 RISE 短布局资产。不同环境可通过 `PITWALL_LC26_PORT` 指向本地原版目录。Skidpad 源码固定在 `.sites-runtime/skidpad-5ce7e30`。可以用 `PITWALL_PHYSICS_AB_WORK` 指定默认结果目录。

~~~powershell
node products/librecorsa-lab/physics-ab/run.mjs work/physics-ab/my-run
~~~

额外采集实际手柄并用于 A/B 重放。采集器只读取游戏手柄轴与方向键，不向手柄发送指令。采集期间可拨左摇杆、按两个扳机。

~~~powershell
& ./products/librecorsa-lab/physics-ab/gamepad-capture.ps1 -Seconds 8 -Output work/physics-ab/gamepad.json
node products/librecorsa-lab/physics-ab/run.mjs work/physics-ab/my-run work/physics-ab/gamepad.json
~~~

生成物为 `report.md` 和完整 `telemetry.json`。有 matplotlib 的 Python 环境可以额外出输入／响应曲线。

~~~powershell
py -3.13 products/librecorsa-lab/physics-ab/plot.py work/physics-ab/my-run/telemetry.json
~~~

这是一套工程筛选测试。初始质量、几何和可共享的地面数据对齐后，轮胎、动力传递、悬架和控制响应仍是不同模型。手柄实体信号和模拟震动指令的验证分开保存；验证报告不对实机震感或延迟作推断。

## LC26 原版与物理候选

三组改动可分别测试。赛车站默认构建使用三项组合，Toy 不受影响。测试台仍能用上游原版作对照。

- `aero` 使用前后车高图、侧倾与偏航响应，以及可磨耗的四点底板接触。
- `power` 调整低挡的开环发动机扭矩。电池或每圈额度接近回收上限时，回收逐步退出，后轴液压在轻中度刹车时接管。
- `tyres` 分开三种干胎的温度响应、长段衰减和抱死磨损，沿用原有湿胎。

~~~powershell
node products/librecorsa-lab/physics-ab/fidelity/run.mjs work/physics-ab/lc26-fidelity
node products/librecorsa-lab/physics-ab/fidelity/aero-probe.mjs
node products/librecorsa-lab/physics-ab/fidelity/power-verify.mjs
~~~

加 `--short` 可跳过三圈以上的 AI 长段。脚本对跑关闭牵引力控制与 ABS，AI 长段保留游戏原有的驾驶辅助。`comparison.json` 包含摘要，`telemetry.json.gz` 保存逐帧数据。模型参数用于本地试跑，没有用车队实测数据标定。

可将各个配置构建成独立本地游戏。在仓库根目录运行以下示例，将 `combined` 换为单项即可生成隔离样本，使用 `--physics-fidelity=stock` 可构建上游原版。

~~~powershell
$portPath = '.sites-runtime/librecorsa-study-20261127/port'
$localRelease = 'work/librecorsa-releases/librecorsa-lab-ab-combined-20261202'
node products/librecorsa-lab/build.mjs $portPath librecorsa-lab-ab-combined-20261202 --workspace-output --physics-fidelity=combined
node products/librecorsa-lab/physics-ab/fidelity/browser-verify.mjs $portPath $localRelease
node --input-type=module -e "import {createPreview} from './products/librecorsa-lab/preview.mjs';const preview=createPreview('$localRelease/web');preview.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:'+preview.address().port+'/drive/?lc26engine=rigid'))"
~~~

然后打开命令输出的本机地址。候选用于单人练习和离线 AI，线上联赛保持同一套已发布规则与物理。

## 公开实车数据对照、加长轮胎与尾流回归

下列测试从 OpenF1 归档提取 2026 美国站排位赛的可用速度、油门、挡位及刹车开关，以相同初始速度和挡位比较原版与组合版 LC26 的短段响应。只改变独立测试台状态，不参与比赛运行。尾流使用生产模型计算 10、20、40、160 米车距及三米横移下的阻力与下压力。三种干胎各在原生赛道跑 690 秒，本组测试可能耗时数分钟。

~~~powershell
node --test products/librecorsa-lab/physics-ab/fidelity/verify-reference-extract.mjs
node products/librecorsa-lab/physics-ab/fidelity/track-validation.mjs work/physics-ab/lc26-track-validation
node products/librecorsa-lab/physics-ab/fidelity/track-validation.mjs work/physics-ab/lc26-track-validation --offline
node products/librecorsa-lab/physics-ab/fidelity/wet-braking.mjs work/physics-ab/lc26-track-validation
~~~

`source.json.gz` 保存此次查询所用的本地快照，`validation.json` 保存实车窗口和可用仿真对照，`report.md` 汇总结果。实车数据没有踏板压力、驾驶员转向、主动气动状态及真实电池信息。试跑采用 RISE 直道，结果用于筛查当前标定，不足以独立决定物理系数。`wet-braking.json` 比较干、潮湿、积水及过水斑的原生湿地制动表现。实车湿地标定与方向盘实机需另行试验。
