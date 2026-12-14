"""Align Sepang road, physical strips, corner metadata and timing gates before painting."""
import numpy as np
from scipy.ndimage import gaussian_filter1d
from scipy.interpolate import CubicSpline
from scipy.spatial import cKDTree

# Limits measured from the white-line side of the existing onboard reconstruction.
BANDS = [(390,449,-1,6.2),(457,512,-1,2.35),(572,785,1,1.97),(869,1038,-1,4.01),
         (1305,1507,-1,2.4),(1961,2080,-1,3.8),(2298,2367,-1,2.35),(2388,2570,-1,2.45),
         (2846,2898,-1,2.89),(3197,3267,1,2.21),(3660,3800,1,2.21),(3732,3974,-1,6.9),
         (3953,4175,-1,3.82)]

def ramp(t):
    t=np.clip(t,0.,1.)
    return t**3*(10+t*(-15+6*t))

def build(g):
    road,data,model,pts,prim,tools,verges=[g[k] for k in ('road','data','model','pts','prim','tools','verges')]
    s=road.dense
    rows=data['samples']
    def at(a,u):
        t=(u%road.L)*(len(a)/road.L)
        k=int(t)
        return a[k%len(a)] + (t-k)*(a[(k+1)%len(a)]-a[k%len(a)])
    def store(name,p):
        mesh=prim(name)
        attr=mesh['attributes']
        f=model.array(mesh['indices']).reshape(-1,3)
        a,b,c=p[f].transpose(1,0,2)
        cross=np.cross(b-a,c-a)
        n=model.array(attr['NORMAL']).astype(float)
        cross*=np.where((n[f[:,0]]*cross).sum(1)<0,-1,1)[:,None]
        norm=np.zeros_like(p)
        for col in f.T:np.add.at(norm,col,cross)
        size=np.linalg.norm(norm,axis=1)
        good=size>1.e-9
        n[good]=norm[good]/size[good,None]
        assert np.isfinite(p).all() and np.isfinite(n).all()
        model.overwrite(attr['POSITION'],p)
        model.overwrite(attr['NORMAL'],n)
    name='Track_Asphalt_Road'
    old=pts(name).astype(float).reshape(-1,5,3)
    src=np.loadtxt(tools.parent/'sepang_practice/sepang-profile.csv',delimiter=',')
    assert np.max(abs(src[:,0]-road.s))<.01
    # Already smoothed Copernicus profile. Preserve its datum and 22 m span.
    elev=gaussian_filter1d(src[:,5],1.25,mode='wrap')
    elev=(elev-elev.min())*(22/np.ptp(elev))-16.1
    z=CubicSpline(road.wrap,np.r_[elev,elev[0]],bc_type='periodic')(s)
    half=road.interp(road.width,s)*.5
    gradient=(old[:,4,1]-old[:,0,1])/(2*half)
    bank=np.clip(gaussian_filter1d(gradient,8,mode='wrap'),-.012,.012)
    # Right-positive offset. T5/6: adverse direction from team notes, magnitude estimated.
    for center,grade in [(1620,-.010),(1880,.010)]:
        bank+=(grade-bank)*ramp((110-abs(s-center))/85)
    influence=ramp((s-270)/110)*ramp((4790-s)/170)
    # T15 Dromo interview: 4% reverse camber. Retain the pit-side datum.
    hairpin=ramp((s-4860)/32)*ramp((4970-s)/68)
    lateral=half[:,None]*np.linspace(-1,1,5)
    new=old.copy()
    surface=new[:,:,1]
    surface+=influence[:,None]*(z[:,None]+bank[:,None]*lateral-surface)
    surface+=hairpin[:,None]*(old[:,4,1,None]+.04*(half[:,None]-lateral)-surface)
    store(name,new.reshape(-1,3))
    run=[]
    for j,(label,sign,ranges) in enumerate([('Left',-1,verges.LEFT),('Right',1,verges.RIGHT)]):
        outer=road.interp(road.outer[:,j],s)+2
        width=np.full_like(s,1.6)
        for a,b,side,w in BANDS:
            if sign==side:
                width=np.maximum(width,1.6+(w-1.6)*ramp((s-a+11)/18)*ramp((b+11-s)/18))
        for k,(a,b) in enumerate(ranges):
            width=np.maximum(width,1.6+influence*((.26,.69,.43)[k%3]-.12)*ramp((s-a+6)/10)*ramp((b+6-s)/10))
        width=np.minimum(width,outer-half-1)
        assert width.min()>=1.599
        run.append(width)
        # Exact row matching keeps duplicate vertices and shared collision accessors together.
        # Leave the clipped pit seam and outer terrain boundary untouched.
        edge=surface[:,j*4]
        for kind,factors in [('Apron',[half,half+.88,half+1.6]),('Grass',[half+1.6,(half+1.6+outer)/2,outer])]:
            key='Track_'+label+'_'+kind
            p=pts(key).astype(float)
            xz=np.vstack([road.offsets(s,sign*d) for d in factors])
            dist,idx=cKDTree(xz).query(p[:,[0,2]])
            col,i=np.divmod(idx,len(s))
            active=(dist<.002)&((influence[i]+hairpin[i])>0)
            # At pit entry the outer side intersects the clipped lane. Its datum is fixed.
            if sign==1:active &= hairpin[i]==0
            if kind=='Grass':
                active &= col!=2
                weight=np.where(col==1,.5,1.)
                dx=weight*(width[i]-1.6)
                dy=weight*(edge[i]-.009-p[:,1])
                mid=col==1
                dy[mid]=.5*(edge[i[mid]]-old[i[mid],j*4,1])
            else:
                dx=np.array([0,.55,1])[col]*(width[i]-1.6)
                dy=edge[i]-.004-p[:,1]
            # Blend the original cross section at the ends of the reconstruction.
            amp=(influence+hairpin)[i]
            dy+=(1-amp)*(p[:,1]-old[i,j*4,1]+(.009 if kind=='Grass' else .004))*(col==0 if kind=='Grass' else 1)
            p[active,1]+=dy[active]
            delta=road.offsets(s[i],sign*dx)-road.xz(s[i])
            p[active,0]+=delta[active,0]
            p[active,2]+=delta[active,1]
            store(key,p)
    y=surface[:,2]
    slope=(surface[:,4]-surface[:,0])/(2*half)
    def height(u,d):
        t=np.clip(2+2*d/at(half,u),0,4)
        return float(np.interp(t,np.arange(5),[at(v,u) for v in surface.T]))
    def tangent(u):
        v=road.xz(u,1)
        t=np.array([v[0],(at(y,u+2)-at(y,u-2))/4,v[1]])
        return (t/np.linalg.norm(t)).round(7).tolist()
    for row in rows:
        u=row['s']
        row['p'][1]=round(at(y,u),5)
        row['t']=tangent(u)
        row['r'][1]=round(height(u,row['ro']),5)
        row['b']=round(float(-np.arctan(at(slope,u))),7)
        row['yProf']=[round(height(u,d),5) for d in data['metadata']['latProfileOffsets']]
        for side,band,ranges in [('L',run[0],verges.LEFT),('R',run[1],verges.RIGHT)]:
            row['r'+side]=round(at(band,u),4)
            # The native reader tests kL/kR === 1. Actual tapered widths live in the mesh.
            row['k'+side]=int(any(a<=u<=b for a,b in ranges))
    for turn in data['turns']:
        u=turn['sApprox']
        turn.update(elevationM=round(at(y,u),3),bankingDeg=round(float(-np.degrees(np.arctan(at(slope,u)))),4))
    for gate in data['checkpoints']+[sec['gate'] for sec in data['sectors']]:
        u=gate['s']
        gate['normal']=tangent(u)
        for key,col in [('left',0),('right',4)]:gate[key][1]=round(at(surface[:,col],u),5)
    for key,col in [('left',0),('right',4)]:
        for k,p in enumerate(data['boundaries'][key]):
            p[1]=round(at(surface[:,col],k*data['boundaries']['spacingM']),5)
    data['metadata']['elevationRangeM']=[round(y.min(),3),round(y.max(),3)]
    print('Sepang section fit',data['metadata']['elevationRangeM'],np.ptp(y),np.max(abs(np.gradient(y,s))))

