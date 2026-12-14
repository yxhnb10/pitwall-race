// Map between RISE world axes (x/Y-up/z) and Skidpad ISO axes (x/y-left/Z-up).
export const toIso = ([x,y,z]) => [x,-z,y];
export const toRise = ([x,y,z]) => [x,z,-y];
export const add = (a,b) => a.map((v,i)=>v+b[i]);
export const mul = (a,s) => a.map(v=>v*s);
export const dot = (a,b) => a.reduce((n,v,i)=>n+v*b[i],0);
export const cross = ([x,y,z],[a,b,c]) => [y*c-z*b,z*a-x*c,x*b-y*a];
export const unit = a => mul(a, 1/Math.hypot(...a));
export const rotate = (q,v) => {
  const t=mul(cross(q,v),2);
  return add(add(v,mul(t,q[3])),cross(q,t));
};
export const lerp = (a,b,t) => a+(b-a)*t;
const clamp = (v,a,b)=>Math.min(b,Math.max(a,v));
const mod = (n,k)=>((n%k)+k)%k;

export function roadFrame(track,startS) {
  const {samples,metadata}=track;
  const n=samples.length, length=metadata.lengthMeters, spacing=metadata.sampleSpacingM||5;
  const idx=mod(Math.floor(startS/spacing),n);
  const a=samples[idx],b=samples[(idx+1)%n], f=clamp((startS-a.s)/spacing,0,1);
  const pathPoint=a.p.map((v,i)=>lerp(v,b.p[i],f));
  const forward = unit([lerp(a.t[0],b.t[0],f),0,lerp(a.t[2],b.t[2],f)]);
  const left = [forward[2],0,-forward[0]];
  const lat = metadata.latProfileOffsets ?? [-12,-8,-5,-2.5,0,2.5,5,8,12];
  let lastIdx=idx;
  function project(x,z,hint=lastIdx) {
    let best={dist2:Infinity, idx:hint};
    for(let delta=-23;delta<=23;delta++) {
      const j=mod(hint+delta,n), p=samples[j],q=samples[(j+1)%n];
      const dx=q.p[0]-p.p[0],dz=q.p[2]-p.p[2], dd=dx*dx+dz*dz;
      if(dd<1e-6) continue;
      const k=clamp(((x-p.p[0])*dx+(z-p.p[2])*dz)/dd,0,1);
      const rx=x-p.p[0]-dx*k,rz=z-p.p[2]-dz*k, dist2=rx*rx+rz*rz;
      if(dist2<best.dist2) best={dist2,idx:j,f:k,s:mod(p.s+k*(q.s>p.s?q.s-p.s:length-p.s),length), offsetM:(rz*dx-rx*dz)/Math.sqrt(dd)};
    }
    return best;
  }
  function yAt(p,off) {
    if(!Array.isArray(p.yProf)||p.yProf.length!==lat.length) return p.p[1];
    let j=1;
    while(j<lat.length-1&&off>lat[j]) j++;
    return lerp(p.yProf[j-1],p.yProf[j],clamp((off-lat[j-1])/(lat[j]-lat[j-1]),0,1));
  }
  function profile(x,z) {
    const q=project(x,z);
    const a=samples[q.idx],b=samples[(q.idx+1)%n], off=q.offsetM;
    const y=lerp(yAt(a,off),yAt(b,off),q.f);
    const roadWidth=lerp(a.w ?? 13,b.w ?? 13,q.f)/2;
    const beyond=Math.abs(off)-roadWidth;
    // Fallback does not inject synthetic ridges on top of the sampled road.
    const side=off<0?'kL':'kR';
    const kerb=lerp(a[side] || 0,b[side] || 0,q.f);
    const surface=beyond<=0?'road':beyond<=kerb?'kerb':beyond<=1.2?'runoff':'grass';
    return {y,surface};
  }
  function query(x,yProbe,z) {
    const hit=profile(x,z),eps=.06;
    if(hit.y>yProbe) return null;
    return { ...hit, normal:unit([
      (profile(x-eps,z).y-profile(x+eps,z).y)/(2*eps),1,
      (profile(x,z-eps).y-profile(x,z+eps).y)/(2*eps)
    ]) };
  }
  return {point:pathPoint,forward,left,query,advance(x,z){const p=project(x,z);lastIdx=p.idx;return p;}};
}
