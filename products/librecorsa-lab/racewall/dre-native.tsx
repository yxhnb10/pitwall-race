import React, {useEffect, useRef, useState} from 'react';
import {BladeHud} from '@/components/hud/styles/BladeHud';
import {PhoneHud, usePhoneLayout} from '@/components/hud/styles/PhoneHud';
import {PauseMenu} from '@/components/hud/PauseMenu';
import {TouchControls} from '@/components/hud/TouchControls';
import {Button, Toast} from '@/components/ui';
import {start} from './dre26';

const tracks = {
  sepang_practice:'雪邦国际赛车场',
  spa_francorchamps_practice:'斯帕赛道',
  luogang:'骆岗公园 · 2023 高速避障'
};
const garage=()=>location.assign('/drive/?car=dre26');

export function DreDrive(){
  const canvas=useRef<HTMLCanvasElement>(null);
  const [state,set]=useState<any>(null);
  const [failed,fail]=useState(false);
  const phone=usePhoneLayout();
  const touch=matchMedia('(pointer:coarse)').matches;
  useEffect(()=>{
    start(canvas.current!,set).catch(error=>{console.error(error);fail(true)});
  },[]);
  const Hud=phone ? PhoneHud : BladeHud;
  return <main className="relative h-dvh w-full overflow-hidden bg-lc-void text-lc-chalk">
    <canvas id="road" ref={canvas} className="absolute inset-0 size-full"/>
    {!state && <div className="lab-boot"><strong>DRe26</strong>
      {failed?<Button onClick={garage}>加载失败 · 返回车库</Button>:<span role="status">载入赛车场…</span>}
    </div>}
    {state && !state.paused && <>
      <div className="pointer-events-none absolute inset-0" data-dre-kw={state.t.mgukPowerKw} data-dre-limit={state.t.limitKw} data-dre-speed={state.t.speedKmh} data-dre-brake={state.t.brake} data-dre-steer={state.t.steerInput}>
        <Hud t={state.t} deltaS={null} map={state.map} revRange={[1250,2130]} scale={1}
          lapInvalid={!state.valid} touch={touch} showTrace/>
      </div>
      {touch && <TouchControls car={{hasErs:false,hasAero:false,gear:1,speedKmh:state.t.speedKmh,
        runId:0,lights:true,overtake:null,boostLocked:true,boostOn:false,aeroOpen:false,aeroArmed:false}}
        layout={state.touch.layout} tiltSteer={state.touch.tiltSteer} tiltRangeDeg={state.touch.tiltRangeDeg} autoGearbox onPause={state.pause} onCycleCamera={state.cycle}/>}
      {!touch && <div className="absolute top-3 left-1/2 -translate-x-1/2">
        <Button size="sm" onClick={state.pause}>暂停 · Esc</Button>
      </div>}
      {state.message && <div className="pointer-events-none absolute left-1/2 -translate-x-1/2" style={{top:'20%'}}>
        <Toast>{state.message}</Toast>
      </div>}
    </>}
    {state?.paused && <PauseMenu telemetry={state.t} onTogglePause={state.pause} onResetCar={state.reset}
      onExitToTitle={garage} dreTitle={tracks[state.circuit]} dreSession={
        <div className="flex flex-col items-start gap-4 p-4">
          <h3 className="lc-h3">单人计时</h3>
          <div role="group" aria-label="整车功率上限" className="flex flex-wrap items-center gap-2">
            <span className="lc-body">整车功率上限</span>
            {[60,70,80].map(kw=><Button key={kw} size="sm" aria-pressed={kw===state.t.limitKw}
              variant={kw===state.t.limitKw?'primary':'secondary'} onClick={()=>state.setLimit(kw)}>{kw} kW</Button>)}
          </div>
          <div className="flex flex-wrap gap-2">{Object.entries(tracks).map(([id,title])=>
            <Button key={id} disabled={state.circuit===id} onClick={()=>location.assign('/drive/dre26/?track='+id)}>{title}</Button>)}</div>
          <p className="lc-body">{state.circuit==='luogang'?'碰桩或越界将取消本圈成绩。':''}通过起点开始计时。</p>
          {!touch && <p className="lc-body">键盘 W / S 加速与制动　A / D 转向　C 切换视角　R 重新发车　[ / ] 调节功率<br/>手柄 左摇杆转向　RT / R2 加速　LT / L2 制动　Menu 暂停</p>}
          <Button onClick={()=>{state.cycle();state.pause()}}>切换视角</Button>
        </div>
      }/>}
  </main>
}
