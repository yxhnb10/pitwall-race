"""Dense road contact, continuous painted kerbs and original roadside scenery for Sepang."""
import argparse
import hashlib
import importlib.util
import json
import math
from pathlib import Path

import numpy as np
from scipy.interpolate import CubicSpline
from scipy.ndimage import gaussian_filter1d
from scipy.spatial import cKDTree
from shapely import LineString, Point, Polygon, constrained_delaunay_triangles, get_parts, union_all
from shapely.prepared import prep

# Station ranges checked against the 2026 GTWorld onboard, openly mapped route and local references.
# All meshes, profile heights, paint and scenery are generated here.
# The second pass fills six verified gaps at the ends of these runs.
LEFT = [(120,325),(453,522),(870,1040),(1090,1272),(1306,1510),(1580,1775),(1956,2259),
        (2294,2370),(2387,2592),(2846,2900),(3022,3185),(3277,3375),(3534,3608),
        (3787,3900),(3948,4183),(4806,4920)]
RIGHT = [(304,437),(520,879),(1269,1316),(1773,1959),(2254,2294),(2377,2410),(2701,2850),
         (2903,3043),(3189,3276),(3425,3529),(3612,3970),(4700,4841),(4928,5075)]


def module(p):
    spec = importlib.util.spec_from_file_location("legacy_sepang",p)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


def wrap_distance(s, c, length):
    return np.abs((s-c+length*.5)%length-length*.5)


def quantized(p):
    return np.round(p,5).tolist()


def clip_outside(scene, name, vertices, mask, ready):
    """Cut a triangle in plan and recover heights on its original plane."""
    v=np.asarray(vertices)
    xz=v[:,[0,2]]
    tri=Polygon(xz)
    if tri.area<1e-8:
        return
    if not ready.intersects(tri):
        scene.geo(name,v,[[0,1,2]])
        return
    if ready.covers(tri):
        return
    plane=np.linalg.solve(np.c_[xz,np.ones(3)],v[:,1])
    for part in get_parts(constrained_delaunay_triangles(tri.difference(mask))):
        x=np.asarray(part.exterior.coords)[:3]
        if part.exterior.is_ccw!=tri.exterior.is_ccw:
            x=x[::-1]
        scene.geo(name,np.c_[x[:,0],np.c_[x,np.ones(3)]@plane,x[:,1]],[[0,1,2]])


class Road:
    def __init__(self,raw,reference):
        self.raw=raw
        self.s=np.array([x["s"] for x in raw["samples"]],float)
        self.p=np.array([x["p"] for x in raw["samples"]],float)
        self.L=raw["metadata"]["lengthMeters"]
        self.wrap=np.r_[self.s,self.L]
        self.xz=CubicSpline(self.wrap,np.vstack((self.p[:,[0,2]],self.p[:1,[0,2]])),axis=0,bc_type="periodic")
        self.tree=cKDTree(self.p[:,[0,2]])
        original=np.array([r["p"][1] for r in reference["samples"]],float)
        # Smooth survey-scale slopes. A shared spatial height field gives intersecting ribbon cells the same height,
        # even where tightly angled track frames overlap on the inside of an apex.
        self.filtered=gaussian_filter1d(original,10.0,mode="wrap")
        self.dense=np.linspace(0,self.L,math.ceil(self.L/1.6),endpoint=False)
        self.width=np.asarray([r["w"] for r in raw["samples"]])
        self.outer=np.asarray([[r["wL"],r["wR"]] for r in raw["samples"]])
        self.run=np.asarray([[r["rL"],r["rR"]] for r in raw["samples"]])
        self.ys=CubicSpline(self.wrap,np.r_[self.p[:,1],self.p[0,1]],bc_type="periodic")
        self.course_z=reference["metadata"].get("baseAltitudeM")
        # Keep the main straight and its pit merge at the verified existing elevation.
        self.pit=cKDTree(np.asarray(raw["pitLane"]["centerline"])[:,[0,2]])
        self.kerb_uv={"PaintRed":[],"PaintWhite":[]}

    def station_at(self,xz):
        pos=np.atleast_2d(xz)
        _,closest=self.tree.query(pos,k=3)
        matches=np.concatenate(((closest-1)%len(self.s),closest),axis=1)
        origin=self.p[matches][:,:,[0,2]]
        delta=self.p[(matches+1)%len(self.s)][:,:,[0,2]]-origin
        v=pos[:,None,:]-origin
        u=np.clip((delta*v).sum(2)/(delta*delta).sum(2),0,1)
        gap=np.linalg.norm(v-delta*u[:,:,None],axis=2)
        best=gap.argmin(1)
        rows=np.arange(len(pos))
        i=matches[rows,best]
        return (self.s[i]+u[rows,best]*((self.wrap[i+1]-self.s[i])%self.L))%self.L,gap[rows,best]

    def interp(self,a,s):
        return np.interp(np.asarray(s)%self.L,self.wrap,np.r_[a,a[0]])

    def offsets(self,s,d):
        s=np.asarray(s)%self.L
        t=self.xz(s,1); v=t[:,[1,0]]*[-1,1]
        v /= np.maximum(np.linalg.norm(v,axis=1,keepdims=True),1e-8)
        return self.xz(s)+np.asarray(d).reshape(-1,1)*v

    def height(self,xz,s,blend=True):
        xz=np.atleast_2d(xz)
        s=np.atleast_1d(s)%self.L
        distance,idx=self.tree.query(xz,k=40)
        # Compact weights vanish at the boundary, so switching nearest candidates cannot produce a step.
        # 74 m records only terrain-scale slopes from the 30 m source raster.
        w=np.maximum(0,1-(distance/74.)**2)**4
        value=(self.filtered[idx]*w).sum(1)/np.maximum(w.sum(1),1e-7)
        old=self.ys(s)
        near=self.pit.query(xz)[0]
        def ease(v):
            t=np.clip(v,0,1)
            return t*t*(3-2*t)
        mask=ease((near-8)/22) if blend else np.ones(len(s))
        mask*=ease((wrap_distance(s,0,self.L)-165)/108)
        return old*(1-mask)+value*mask

    def xyz(self,s,d,lift=0):
        s=np.atleast_1d(s)
        xz=self.offsets(s,d)
        return np.c_[xz[:,0],self.height(xz,s)+lift,xz[:,1]]

    def scene_road(self,scene):
        s=self.dense
        half=self.interp(self.width,s)*.5
        left, right=[self.interp(self.outer[:,j],s)+2. for j in range(2)]
        runL,runR=[self.interp(self.run[:,j],s) for j in range(2)]
        def strip(name,offset,dy):
            ds=np.column_stack(offset)
            p=self.xyz(np.broadcast_to(s[:,None],ds.shape).flatten(),ds.flatten(),dy)
            cnt=ds.shape[1]
            springs=np.arange(len(s)*cnt).reshape((len(s),cnt))
            a,b=springs[:,:-1],np.roll(springs,-1,axis=0)[:,:-1]
            f=np.stack([a,a+1,b,a+1,b+1,b],axis=-1).reshape((-1,3))
            if name.startswith(("Grass","Runoff","EdgeLine")):
                close=self.pit.query(p[f][:,:,[0,2]].mean(1))[0]<24.
                scene.geo(name,p,f[~close])
                ready=prep(self.pit_envelope)
                for tri in f[close]:
                    clip_outside(scene,name,p[tri],self.pit_envelope,ready)
            else:
                scene.geo(name,p,f)
        road=[half*k for k in (-1,-.5,0,.5,1)]
        strip("Asphalt",road,0.)
        for sign,run,out,side in ((-1,runL,left,"L"),(1,runR,right,"R")):
            ends=[half*sign, (half+run*.55)*sign,(half+run)*sign]
            patch=[(half+run)*sign,(half+run+out)*sign*.5,out*sign]
            strip("Runoff"+side,ends,-.004)
            strip("Grass"+side,patch,-.009)
            strip("EdgeLine"+side,[(half-.16)*sign,(half-.045)*sign],.013)

    def update_samples(self):
        offsets=np.asarray(self.raw["metadata"]["latProfileOffsets"])
        y=self.xyz(self.s,np.zeros(len(self.s)))[:,1]
        for i,row in enumerate(self.raw["samples"]):
            s=row["s"]
            sp=np.repeat(s,len(offsets))
            row["p"][1]=round(float(y[i]),5)
            row["yProf"]=quantized(self.xyz(sp,offsets)[:,1])
            row["r"][1]=round(float(self.xyz([s],[row["ro"]])[0,1]),5)
            row["kL"]=1.48 if any(a<=s<=b for a,b in LEFT) else 0
            row["kR"]=1.48 if any(a<=s<=b for a,b in RIGHT) else 0
        for i,row in enumerate(self.raw["samples"]):
            ds=(self.s[(i+1)%len(y)]-self.s[(i-1)%len(y)])%self.L
            dy=y[(i+1)%len(y)]-y[(i-1)%len(y)]
            row["t"][1]=round(float(math.atan2(dy,ds)),6)
        self.raw["metadata"].setdefault("surfaceTable",{})["kerb"]={
            "bumpHeightM":.006,"bumpLengthM":.65,"bumpRise":.24,"vibration":1.0,
            "maxRiseM":.046,"friction":.96,"wetFriction":.72,
        }

    def kerbs(self,scene):
        for sign,ranges in [(-1,LEFT),(1,RIGHT)]:
            for n,(a,b) in enumerate(ranges):
                s=np.linspace(a,b,math.ceil((b-a)/.84)+1)
                count=math.ceil((b-a)/2.65)
                # Place a white/red band boundary on the same vertices as the collision strips.
                s=np.unique(np.r_[s,np.linspace(a,b,count+1)])
                half=self.interp(self.width,s)*.5
                taper=np.minimum(1.,np.minimum(s-a,b-s)/4.)
                ramp=np.maximum(.24,taper)
                apron=(.26 if n%3==0 else .69 if n%3==1 else .43)
                cols=[(-.015,0.0),(.22,.021),(.61,.030),(1.10,.026),(1.48,.0),(1.48+apron,.001)]
                rows=[self.xyz(s,(half+w*ramp)*sign,h*taper+.005) for w,h in cols]
                for i in range(len(s)-1):
                    if self.pit.query(rows[2][i,[0,2]])[0] < 4.45:
                        continue
                    shade="PaintRed" if min(count-1,math.floor((.5*(s[i]+s[i+1])-a)/(b-a)*count))%2==0 else "PaintWhite"
                    for j in range(4):
                        box=[rows[j][i],rows[j+1][i],rows[j+1][i+1],rows[j][i+1]]
                        scene.quad(shade,box)
                        self.kerb_uv[shade].extend([(s[i],j*.25),(s[i],(j+1)*.25),
                                                    (s[i+1],(j+1)*.25),(s[i+1],j*.25)])
                    scene.quad("VergeGreen",[rows[4][i],rows[5][i],rows[5][i+1],rows[4][i+1]])

    def pit_road(self,scene):
        lane=self.raw["pitLane"]
        P=np.asarray(lane["centerline"])
        old_pit=cKDTree(P[:,[0,2]])
        arc=np.r_[0,np.linalg.norm(np.diff(P[:,[0,2]],axis=0),axis=1).cumsum()]
        m=np.linspace(0,arc[-1],int(arc[-1]/1.15)+1)
        spline=CubicSpline(arc,P[:,[0,2]],axis=0)
        xz=spline(m)
        vec=spline(m,1)
        right=vec[:,[1,0]]*[-1,1]
        right/=np.linalg.norm(right,axis=1,keepdims=True)
        sy=gaussian_filter1d(P[:,1],9.0,mode="nearest")
        y=CubicSpline(arc,sy)(m)
        center_s,_=self.station_at(xz)
        def ease(v):
            t=np.clip(v,0,1)
            return t*t*(3-2*t)
        fade=ease(np.minimum(m,arc[-1]-m)/23.)
        ys=self.height(xz,center_s)
        mix=ease(np.minimum(m,arc[-1]-m)/100.)
        ycenter=ys*(1-mix)+y*mix
        first_bay_x=max(box[0] for box in lane["boxes"])
        building=ease((first_bay_x+16-xz[:,0])/15.)*ease((xz[:,0]+333)/18.)*ease((m-lane["leaveM"]-35)/18.)
        a,b=-3.35*fade,(4.75+4.4*building)*fade
        ends=[a, .55*a, 0*a,.5*b,b]
        pts=[]
        for col in ends:
            pos=xz+col[:,None]*right
            at,dist=self.station_at(pos)
            base=self.height(pos,at)
            roadEdge=dist-self.interp(self.width,at)*.5
            sw=ease((roadEdge+.3)/2.2)
            # No triangle can inherit a different grade at the tip of the merge.
            h=(1-sw)*(base-.006)+sw*(ycenter+.017)
            pts.append(np.c_[pos[:,0],h,pos[:,1]])
        silhouette=np.vstack([pts[0][:,[0,2]],pts[-1][::-1][:,[0,2]]])
        self.pit_envelope=Polygon(silhouette).buffer(0)
        half=self.interp(self.width,self.dense)*.5
        edges=[self.offsets(self.dense,k*half) for k in (-1,1)]
        self.main_asphalt=union_all([Polygon([edges[0][i],edges[1][i],edges[1][(i+1)%len(half)],
            edges[0][(i+1)%len(half)]]).buffer(0) for i in range(len(half))])
        main_ready=prep(self.main_asphalt)
        def outside_main(name,quad):
            for f in ([0,1,2],[0,2,3]):
                clip_outside(scene,name,np.asarray(quad)[f],self.main_asphalt,main_ready)
        for i in range(len(m)-1):
            merging=m[i]<128. or m[i]>arc[-1]-128.
            pavement="PitMergeAsphalt" if merging else "PitAsphalt"
            for j in range(len(ends)-1):
                box=[pts[j][i],pts[j+1][i],pts[j+1][i+1],pts[j][i+1]]
                if merging:
                    outside_main(pavement,box)
                else:
                    scene.quad(pavement,box)
        lane["limitStartM"]=350.0
        lane["entryCaptureM"]=365.0
        def pit_point(i,d,h=0):
            v=xz[i]+right[i]*d
            y=np.interp(d,[e[i] for e in ends],[p[i,1] for p in pts])
            return np.array([v[0],y+h,v[1]])
        for i in range(len(m)-1):
            if m[i]<17 or m[i]>arc[-1]-14:
                continue
            j=i+1
            lo,hi=a[i]+.29, b[i]-.32
            for ai,aj in [(lo,a[j]+.29),(hi,b[j]-.32)]:
                if m[i]<62 or m[i]>arc[-1]-62:
                    if int(m[i]/2.6)%2:
                        continue
                stripe=[pit_point(i,ai,.012),pit_point(i,ai+.095,.012),
                        pit_point(j,aj+.095,.012),pit_point(j,aj,.012)]
                if m[i]<128. or m[i]>arc[-1]-128.:
                    outside_main("PitLimitLine",stripe)
                else:
                    scene.quad("PitLimitLine",stripe)
        def painted_line(i,material):
            j=min(len(m)-1,i+1)
            scene.quad(material,[pit_point(i,a[i]+.1,.012),pit_point(i,b[i]-.14,.012),
                                 pit_point(j,b[j]-.14,.012),pit_point(j,a[j]+.1,.012)])
        for station in (lane["limitStartM"],lane["limitEndM"]):
            i=int(np.argmin(abs(m-station)))
            painted_line(i,"PitLimitLine")
            # A matching speed-limit board on both sides of the gate, outside the paved silhouette.
            for offset in (a[i]-.48,b[i]+.48):
                side=1 if offset>0 else -1
                p=pit_point(i,offset)
                scene.beam("PitWallCap",p-[0,.1,0],p+[0,.81,0],.041)
                horiz=np.array([right[i,0],0,right[i,1]])
                fwd=np.array([vec[i,0],0,vec[i,1]])
                fwd/=np.linalg.norm(fwd)
                c=p+[0,.93,0]-fwd*.03
                for material,radius,y in [("PitLimitRed",.39,0),("PitLimitLine",.324,.002)]:
                    z=c-fwd*y
                    for th in np.linspace(0,np.pi*2,28,endpoint=False):
                        scene.geo(material,[z,z+horiz*(radius*np.cos(th))+[0,radius*np.sin(th),0],
                           z+horiz*(radius*np.cos(th+np.pi/14))+[0,radius*np.sin(th+np.pi/14),0]],[[0,1,2]])
                if station==lane["limitStartM"]:
                    glyphs=[["111","101","111","101","111"],["111","101","101","101","111"]]
                    for n,glyph in enumerate(glyphs):
                        for k,pattern in enumerate(glyph):
                            for j,ink in enumerate(pattern):
                                if ink=="1":
                                    z=c-fwd*.004+horiz*((n*4+j-3)*.068)+[0,(2-k)*.068,0]
                                    scene.quad("PitLimitInk",[z+horiz*a+[0,b,0] for a,b in [(-.034,-.034),(.034,-.034),(.034,.034),(-.034,.034)]])
        # Keep the same pit timing stations and garage x/z. Update only vertical contacts for the new ribbon.
        p=np.c_[P[:,0],np.interp(arc,m,pts[2][:,1]),P[:,2]]
        lane["centerline"]=quantized(p)
        qtree=cKDTree(xz)
        for box in lane["boxes"]:
            _,i=qtree.query([box[0],box[2]])
            box[1]=round(float(pts[2][i,1]+.006),5)
        return (qtree,pts[2][:,1],old_pit,P[:,1])

    def surveyed_barriers(self,scene,data):
        used=[]
        path_occupied=prep(union_all([self.main_asphalt.buffer(.28),self.pit_envelope.buffer(.35)]))
        self.barrier_pieces={"mapped":0,"fences":0,"infill":0,"metres":0.0}
        ends=[]
        def ribbon(a,b,thickness,kind):
            delta=b-a
            direction=np.cross(delta,[0,1,0])
            if np.linalg.norm(direction)<1e-7:
                direction=np.array([1.,0.,0.])
            breadth=np.cross(direction,delta)
            if abs(delta[1])>=np.linalg.norm(delta[[0,2]]):
                breadth=direction
            breadth*=thickness/max(1.e-7,np.linalg.norm(breadth))
            scene.quad(kind,[a-breadth,b-breadth,b+breadth,a+breadth])
        def emit(V,mat,half,tall,is_fence,count):
            if len(V)<2:return
            delta=np.diff(V,axis=0)
            unit=delta/np.maximum(np.linalg.norm(delta,axis=1,keepdims=True),1e-7)
            normal=unit[:,[1,0]]*[-1,1]
            both=np.vstack((normal[0],normal[1:]+normal[:-1],normal[-1]))
            both/=np.maximum(np.linalg.norm(both,axis=1,keepdims=True),1e-7)
            scale=1/np.maximum(.53,np.abs((both*np.vstack((normal[0],normal))).sum(1)))
            offsets=both*(half*scale[:,None])
            open_segments=[np.linalg.norm(v[1]-v[0])>=.06 and not path_occupied.intersects(LineString(v).buffer(half+.06))
                           for v in zip(V[:-1],V[1:])]
            for i in range(len(V)-1):
                v=V[i:i+2]
                if not open_segments[i]:continue
                if count is not None:self.barrier_pieces[count]+=1
                self.barrier_pieces["metres"]+=float(np.linalg.norm(v[1]-v[0]))
                left=v+offsets[i:i+2]
                right=v-offsets[i:i+2]
                middle_y=self.ground_at(v)
                top=middle_y+tall
                # Lower the skirt below both cross sections, keeping the rendered posts and physics seated.
                sides=np.stack((left,right))
                bottom=np.min(self.ground_at(sides.reshape(-1,2)).reshape(2,2),axis=0)-.32
                end_faces=[]
                for j,side in enumerate(sides):
                    def xyz(k,h):return [side[k,0],h[k],side[k,1]]
                    face=[xyz(0,bottom),xyz(1,bottom),xyz(1,top),xyz(0,top)]
                    if j:face.reverse()
                    scene.quad(mat,face)
                    scene.quad("PitWallCollider",face)
                    end_faces.append([xyz(0,top),xyz(1,top)])
                    if is_fence and not j:
                        # Mapped perimeter fence: coherent steel guard, upright posts and a continuous catch screen.
                        a,b=scene_at(v[0],middle_y[0]),scene_at(v[0],middle_y[0]+2.46)
                        scene.beam("FenceMetal",a,b,.057)
                        for level in (tall+.26,1.44,2.42):
                            a,b=scene_at(v[0],middle_y[0]+level),scene_at(v[1],middle_y[1]+level)
                            ribbon(a,b,.019 if level<2.4 else .039,"FenceMetal")
                        q0,q1=scene_at(v[0],top[0]),scene_at(v[1],top[1])
                        q2,q3=scene_at(v[1],middle_y[1]+2.42),scene_at(v[0],middle_y[0]+2.42)
                        for k in range(1,6):
                            f=k/6
                            a=q0*(1-f)+q1*f;b=q3*(1-f)+q2*f
                            unit_side=np.r_[unit[i,0],0,unit[i,1]]*.013
                            scene.quad("FenceWire",[a-unit_side,b-unit_side,b+unit_side,a+unit_side])
                        scene.quad("PitWallCollider",[q0,q1,q2,q3])
                scene.quad("PitWallCap" if mat=="PitWallConcrete" else "BarrierTop",
                           [end_faces[0][0],end_faces[0][1],end_faces[1][1],end_faces[1][0]])
                for e,k in [(0,i-1),(1,i+1)]:
                    if 0<=k<len(open_segments) and open_segments[k]:continue
                    cap=[scene_at(left[e],bottom[e]),scene_at(right[e],bottom[e]),
                         scene_at(right[e],top[e]),scene_at(left[e],top[e])]
                    scene.quad(mat,cap)
                    scene.quad("PitWallCollider",cap)
        def scene_at(p,y):return np.array([p[0],y,p[1]])
        for wall in data["barriers"]:
            wid=wall["osmWay"]
            is_pit=wid=="107367367"
            is_fence=wall["barrier"]=="fence"
            if wall["barrier"] not in ("wall","guard_rail","fence") or wall["lengthM"]<4:
                continue
            if not is_pit and abs(wall["nearestTrack"]["rightOffsetMedianM"])>110:
                continue
            xz=np.asarray(wall["geometryXZ"])
            length=np.r_[0,np.linalg.norm(np.diff(xz,axis=0),axis=1).cumsum()]
            u=np.unique(np.r_[length,np.linspace(0,length[-1],int(length[-1]/4)+2)])
            V=np.c_[np.interp(u,length,xz[:,0]),np.interp(u,length,xz[:,1])]
            mat="PitWallConcrete" if is_pit else "BarrierTyre" if wall["material"]=="tyres" else "BarrierSteel"
            half=.18 if is_pit or is_fence else .27
            tall=1.19 if is_pit else .80 if is_fence else .98
            emit(V,mat,half,tall,is_fence,"fences" if is_fence else "mapped")
            if not is_pit:ends.extend(((V[0],V[1],wid),(V[-1],V[-2],wid)))
            used.append(wid)
        # Join survey fragments at the same alignment; retain mapped access openings and pit mouths.
        paired=set()
        for i,(p,inner,wid) in enumerate(ends):
            if i in paired:continue
            for j in range(i+1,len(ends)):
                if j in paired:continue
                q,other,other_id=ends[j]
                dist=np.linalg.norm(q-p)
                if not .07<dist<=1.15 or wid==other_id:continue
                outward=p-inner
                inward=other-q
                if min(np.dot(outward,q-p)/(np.linalg.norm(outward)*dist),
                       np.dot(inward,q-p)/(np.linalg.norm(inward)*dist))<.45:continue
                emit(np.stack([p,q]),"BarrierSteel",.20,.91,False,"infill")
                paired.update([i,j]);break
        assert "107367367" in used
        return used


def landscape(scene,road,facility,landmark_path):
    rng=np.random.default_rng(594123)
    tree=road.tree
    keep_clear=prep(union_all([Polygon(item["geometryXZ"]).buffer(3.4) for item in
        json.loads(landmark_path.read_text(encoding="utf8"))["features"] if not item["kind"].startswith(("woods","pond"))]))
    def safe(xz,margin=0):
        k=tree.query(xz)[1]
        return (np.linalg.norm(xz-road.p[k,[0,2]])>road.outer[k].max()+4+margin and road.pit.query(xz)[0]>15+margin
                and not keep_clear.covers(Point(xz)))
    def land(s,d):
        p=road.xyz([s],[d])[0]
        p[1]=road.ground_at(p[[0,2]])[0]
        return p
    def palm(xz,y,scale):
        base=np.array([xz[0],y,xz[1]])
        t=base+np.array([rng.uniform(-.55,.55),rng.uniform(5.2,8.2)*scale,rng.uniform(-.55,.55)])
        scene.beam("PalmBark",base-[0,1.25,0],t,.14*scale)
        for j in range(7):
            ang=j*(math.tau/7)+rng.uniform(-.22,.22); f=np.array([math.cos(ang),0,math.sin(ang)])
            l=np.array([-f[2],0,f[0]])
            size=(2.5+rng.uniform(-.25,.55))*scale
            crown=t+f*size*.60+[0,.47*scale,0]
            tip=t+f*size+[0,-.72*scale,0]
            scene.quad("PalmLight" if j%3==0 else "PalmLeaf",[t,crown+l*.38*scale,tip,crown-l*.38*scale])
    # Loose, staggered planting on the outboard slopes; skip the pit route, both safety verges and adjacent corners.
    for s in np.arange(170,road.L-100,21.):
        for side in (-1,1):
            for depth in (26,42,63):
                offset=side*(depth+rng.uniform(-5,4))
                p=land(s+rng.uniform(-9,9),offset)
                if safe(p[[0,2]],4):
                    palm(p[[0,2]],p[1],rng.uniform(.73,1.13))
    # The map includes the two satellite stands. Their meshes are original and kept outside the guardrails.
    for key,station,side,distance,length in [("k1Grandstand",485,-1,67,82),("fGrandstand",2210,-1,43,73)]:
        obj=facility["footprints"][key]
        span=obj["againstMainStraight"]["sRangeM"] if key=="k1Grandstand" else obj["nearestTrack"]["sRangeM"]
        assert span and obj["osmWay"]
        for block in range(4):
            a=station-length/2+block*length/4
            b=a+length/4-1.05
            p=land((a+b)/2,distance*side)
            if not safe(p[[0,2]],10):continue
            for row in range(7):
                d=distance+row*1.16
                scene.box("SeatDeck",a,b,d*side,(d+1.15)*side,row*.46-.02,row*.46+.44)
                scene.box("SeatsBlue" if (block+row//2)%3 else "SeatsCream",a+.22,b-.28,
                          (d+.25)*side,(d+.68)*side,row*.46+.44,row*.46+.61)
            scene.box("StandRoof",a-.4,b+.27,(distance-1)*side,(distance+8.8)*side,5.1,5.38)
            for end in (a+.16,b-.2):
                scene.box("SeatDeck",end-.047,end+.047,(distance+7.8)*side,(distance+8.)*side,-.4,5.25)
    # Repeated rescue equipment and service carts read from the driver's seat around the long outside stretches.
    for i,(s,side) in enumerate([(276,-1),(789,-1),(1196,-1),(1470,1),(1680,-1),(1991,1),
                               (2329,-1),(2690,1),(2848,-1),(3204,-1),(3472,1),(3827,-1),
                               (4215,1),(4500,1),(4760,1),(5090,1)]):
        d=(road.interp(road.outer[:,0 if side<0 else 1],[s])[0]+7.5)*side
        p=land(s,d)
        if not safe(p[[0,2]],1):continue
        scene.box("ServicePaving",s-7,s+7,d-3.8,d+3.8,-.09,.016)
        scene.box("SafetyVehicle",s-2.15,s+2.9,d-.88,d+.88,.31,1.49)
        scene.box("SafetyVehicle",s-.22,s+2.08,d-.78,d+.78,1.49,2.09)
        scene.box("WindowGlass",s+1.99,s+2.095,d-.72,d+.72,1.57,2.05)
        for off in (-.91,.91):
            for a in (s-1.43,s+1.64):
                scene.box("TyreRubber",a-.31,a+.31,d+off-.13,d+off+.13,.04,.62)
        for j in range(7):
            a=s-4.6+j*.58
            scene.box("TyreRubber",a-.25,a+.25,d+2.46,d+2.94,.03,1.05)


COLORS={
    "Asphalt":(.081,.086,.088),"ColliderRoad":(.081,.086,.088),"SurfaceRoad":(.081,.086,.088),
    "PaintRed":(.76,.054,.035),"PaintWhite":(.89,.90,.88),"SurfaceKerb":(.76,.75,.70),"VergeGreen":(.023,.44,.37),
    "PalmBark":(.24,.129,.061),"PalmLeaf":(.084,.21,.039),"PalmLight":(.129,.331,.048),
    "SeatDeck":(.29,.30,.29),"StandRoof":(.64,.67,.64),"SeatsBlue":(.035,.18,.32),"SeatsCream":(.77,.698,.46),
    "ServicePaving":(.146,.155,.144),"SafetyVehicle":(.76,.62,.25),"WindowGlass":(.072,.13,.15),"TyreRubber":(.044,.046,.045),
    "PitAsphalt":(.094,.102,.104),"PitMergeAsphalt":(.081,.086,.088),"SurfacePit":(.094,.102,.104),"PitWallConcrete":(.49,.50,.477),
    "PitWallCap":(.67,.69,.665),"PitWallCollider":(.50,.52,.49),"PitLimitLine":(.89,.91,.88),
    "PitLimitInk":(.014,.016,.018),"PitLimitRed":(.76,.025,.022),
    "BarrierTyre":(.063,.067,.068),"BarrierSteel":(.52,.56,.56),"BarrierTop":(.26,.29,.286)
}
COLORS["SharedTerrain"]=(.068,.111,.042)
COLORS.update({"FenceMetal":(.31,.36,.33),"FenceWire":(.15,.19,.16),"FacilityCollider":(.4,.4,.4)})
MAP={"Asphalt":("Track_Asphalt_Road",None),"ColliderRoad":("Track_Collider_Road",{"hidden":True,"collider":"road"}),
     "SurfaceKerb":("Track_Surface_Kerb",{"hidden":True,"surface":"kerb"}),
     "PitAsphalt":("Sepang_PitLane_Road",None),"SurfacePit":("Track_Surface_Pitlane",{"hidden":True,"surface":"pitlane"}),
     "SurfaceRoad":("Track_Surface_Road",{"hidden":True,"surface":"road"}),
     "PitWallCollider":("Track_Collider_Wall_Pit",{"hidden":True,"collider":"wall"}),
     "FacilityCollider":("Track_Collider_Wall_Facility",{"hidden":True,"collider":"wall"})}
for name,key in [("L","Left"),("R","Right")]:
    for style,old,color,tag in [
        ("Runoff","Track_"+key+"_Apron",(.171,.167,.145),None),
        ("Grass","Track_"+key+"_Grass",(.074,.116,.04),None),
        ("EdgeLine","Track_"+key+"_White_Line",(.69,.72,.70),None),
        ("SurfaceRunoff","Track_Surface_Runoff"+("_Right" if name=="R" else ""),(.17,.16,.14),"runoff"),
        ("SurfaceGrass","Track_Surface_Grass"+("_Right" if name=="R" else ""),(.074,.116,.04),"grass"),
    ]:
        COLORS[style+name]=color
        MAP[style+name]=(old,{"hidden":True,"surface":tag} if tag else None)


def main():
    args=argparse.ArgumentParser()
    for p in ("base","reference","facilities","scenery-module","out"):
        args.add_argument("--"+p,type=Path,required=True)
    a=args.parse_args()
    tool=module(a.scenery_module.resolve())
    landmarks=module(Path(__file__).with_name("sepang-landscape.py"))
    ground_tool=module(Path(__file__).with_name("sepang-ground.py"))
    dressing=module(Path(__file__).with_name("sepang-dressing.py"))
    lights=module(Path(__file__).with_name("build-spa-race-facilities.py"))
    raw=json.loads((a.base/"track_data.json").read_bytes())
    road=Road(raw,json.loads(a.reference.read_bytes()))
    scene=tool.Scene(raw)
    before=scene.at
    def smooth_at(s,d,h):
        # Fit new scenery to the same ground as the driveline while leaving existing features alone.
        p=before(s,d,0)
        p[1]=road.height(p[[0,2]][None,:],[s])[0]+h
        return p
    scene.at=smooth_at
    new_pit,y_new,old_pit,y_old=road.pit_road(scene)
    road.scene_road(scene)
    road.kerbs(scene)
    mesh=a.base/"sepang_practice.glb"
    j, blob=tool.unpack(mesh)
    terrain=ground_tool.shared_ground(scene,road,landmarks.read_terrain(j,blob))
    road.terrain_at=terrain[0]
    road.ground_at=ground_tool.ground_sampler(scene,terrain)
    def scenery_at(s,d,h):
        p=before(s,d,0)
        p[1]=road.ground_at(p[[0,2]])[0]+h
        return p
    scene.at=scenery_at
    facilities=json.loads(a.facilities.read_bytes())
    mapped=road.surveyed_barriers(scene,facilities)
    landmark_path=Path(__file__).with_name("sepang-osm-landscape.json")
    landscape(scene,road,facilities,landmark_path)
    mapped_landmarks=landmarks.build(scene,road,terrain,landmark_path)
    venue_details=dressing.build(scene,road,landmark_path)
    road.update_samples()
    blob=bytearray(blob)
    original_len=len(j["nodes"])
    root=next(n for n in j["nodes"] if n["name"]=="Track_Model")
    replaced={old for old,_ in MAP.values()}|{"Sepang_KerbRed","Sepang_KerbPaintApron","Sepang_KerbWhite","Sepang_Terrain",
        "Track_Surface_Grass_Shoulder_Base","Sepang_PalmTrunk","Sepang_PalmCrown",
        "Track_Collider_Wall_Left","Track_Collider_Wall_Right", "Left_Barrier_Panels","Right_Barrier_Panels",
        "Left_Barrier_Caps","Right_Barrier_Caps","Sepang_Barrier_Body","Sepang_Barrier_Side",
        "Sepang_Barrier_Top","Sepang_Barrier_Joint","Sepang_Barrier_Rail","Sepang_Mesh_Rail"}
    hidden={i for i,n in enumerate(j["nodes"]) if n["name"] in replaced}
    root["children"]=[i for i in root["children"] if i not in hidden]
    roots=j["scenes"][0]["nodes"]
    roots[:]=[i for i in roots if i not in hidden]
    for i in hidden:
        j["nodes"][i]["name"]="_Superseded_"+j["nodes"][i]["name"]
        j["nodes"][i].pop("mesh",None)
    # The original paint stays aligned with the published box coordinates.
    for n in j["nodes"]:
        if n["name"]!="Sepang_PitWhite":
            continue
        prim=j["meshes"][n["mesh"]]["primitives"][0]
        acc=j["accessors"][prim["attributes"]["POSITION"]]
        view=j["bufferViews"][acc["bufferView"]]
        off=view["byteOffset"]+acc.get("byteOffset",0)
        pts=np.frombuffer(blob,dtype="<f4",count=acc["count"]*3,offset=off).copy().reshape(-1,3)
        _,ni=new_pit.query(pts[:,[0,2]]); _,oi=old_pit.query(pts[:,[0,2]])
        bidx=j["accessors"][prim["indices"]]; bv=j["bufferViews"][bidx["bufferView"]]
        bpos=bv["byteOffset"]+bidx.get("byteOffset",0)
        dtype="<u2" if bidx["componentType"]==5123 else "<u4"
        inds=np.frombuffer(blob,dtype=dtype,count=bidx["count"],offset=bpos).copy().reshape(-1,3)
        # Preserve the individual garage-box markings only. Replace the old taper and limit stripes.
        # Pit white geometry is two edge lines, 33 boxes, then two legacy transverse bands.
        old_count = len(old_pit.data)
        start_boxes = min(len(inds), (old_count-1)*4)
        stop_boxes = min(len(inds), start_boxes+33*6)
        remove=np.ones(len(inds),bool); remove[start_boxes:stop_boxes]=False
        inds[remove]=inds[remove,:1]
        blob[bpos:bpos+inds.nbytes]=inds.tobytes()
        pts[:,1]+=y_new[ni]-y_old[oi]+.016
        blob[off:off+pts.nbytes]=pts.tobytes()
        acc.update(min=pts.min(0).tolist(),max=pts.max(0).tolist())
    raw["metadata"]["mesh"]["roadMaterials"]=["Sepang_Asphalt","Sepang_PitMergeAsphalt"]
    tool.BITS.update(COLORS)
    tool.BITS.update(landmarks.COLORS)
    tool.BITS.update(dressing.COLORS)
    added=tool.model(j,blob,scene)
    for i,node in enumerate(j["nodes"][original_len:],original_len):
        key=node["name"].removeprefix("Sepang_")
        if key in MAP:
            node["name"],extras=MAP[key]
            if extras:
                node["extras"]=extras
                root["children"].remove(i); roots.append(i)
    def hidden_clone(src,target,extras):
        mesh=next(n["mesh"] for n in j["nodes"] if n["name"]==src)
        roots.append(len(j["nodes"]))
        j["nodes"].append({"name":target,"mesh":mesh,"extras":{"hidden":True,**extras}})
    hidden_clone("Track_Asphalt_Road","Track_Collider_Road",{"collider":"road"})
    hidden_clone("Sepang_PitLane_Road","Track_Surface_Pitlane",{"surface":"pitlane"})
    hidden_clone("Sepang_PitMergeAsphalt","Track_Surface_Pitlane_Merge",{"surface":"pitlane"})
    hidden_clone("Sepang_PaintRed","Track_Surface_Kerb",{"surface":"kerb"})
    hidden_clone("Sepang_PaintWhite","Track_Surface_Kerb_White",{"surface":"kerb"})
    hidden_clone("Sepang_SharedTerrain","Terrain",{"surface":"grass"})
    def fit_kerb_uv(label):
        n=next(n for n in j["nodes"] if n["name"]=="Sepang_"+label)
        prim=j["meshes"][n["mesh"]]["primitives"][0]
        coords=np.asarray(road.kerb_uv[label],dtype="<f4")
        assert len(coords)==j["accessors"][prim["attributes"]["POSITION"]]["count"]
        view=len(j["bufferViews"])
        blob.extend(b"\0"*((-len(blob))%4))
        j["bufferViews"].append(dict(buffer=0,byteOffset=len(blob),byteLength=coords.nbytes,target=34962))
        blob.extend(coords.tobytes())
        prim["attributes"]["TEXCOORD_0"]=len(j["accessors"])
        j["accessors"].append(dict(bufferView=view,componentType=5126,type="VEC2",count=len(coords)))
    fit_kerb_uv("PaintRed");fit_kerb_uv("PaintWhite")
    for n in j["nodes"]:
        if n["name"].startswith("Track_Surface_Kerb"):
            n["extras"]["uvScaleM"]=1
    for side,key in [("Left",""),("Right","_Right")]:
        hidden_clone("Track_"+side+"_Apron","Track_Surface_Runoff"+key,{"surface":"runoff"})
        hidden_clone("Track_"+side+"_Grass","Track_Surface_Grass"+key,{"surface":"grass"})
    raw["metadata"]["mesh"]["colliders"]=["Track_Collider_Road","Track_Collider_Wall_Pit","Track_Collider_Wall_Facility"]
    j,blob=compact(j,blob)
    lights.attach_lenses(j,blob)
    lights.pit_signals(j,blob,raw["pitLane"])
    dressing.textures(j,blob)
    a.out.mkdir(parents=True,exist_ok=True)
    tool.write(a.out/mesh.name,j,blob)
    (a.out/"track_data.json").write_text(json.dumps(raw,separators=(",",":"),ensure_ascii=False),encoding="utf8")
    print(json.dumps({"kerb_sections":len(LEFT)+len(RIGHT),"kerb_m":sum(b-a for a,b in LEFT+RIGHT),"groups":list(added),
                      "road_step_m":road.L/len(road.dense),"wallWays":mapped,"wallCoverage":road.barrier_pieces,"landmarks":mapped_landmarks,"venueDetails":venue_details,
                      "sha":hashlib.sha256((a.out/mesh.name).read_bytes()).hexdigest()}))


def compact(j,b):
    """Drop former surface buffers while keeping all active geometry unmodified."""
    assert not any(j.get(key) for key in ("animations","images","skins"))
    aliases={a:i for i,a in enumerate(sorted({n["mesh"] for n in j["nodes"] if "mesh" in n}))}
    j["meshes"]=[j["meshes"][i] for i in aliases]
    for n in j["nodes"]:
        if "mesh" in n: n["mesh"]=aliases[n["mesh"]]
    prims=[p for mesh in j["meshes"] for p in mesh["primitives"]]
    accs={a:i for i,a in enumerate(sorted({a for p in prims for a in [p["indices"],*p["attributes"].values()]}))}
    j["accessors"]=[j["accessors"][i] for i in accs]
    for p in prims:
        p["indices"]=accs[p["indices"]]
        p["attributes"]={k:accs[a] for k,a in p["attributes"].items()}
    views={a:i for i,a in enumerate(sorted({a["bufferView"] for a in j["accessors"]}))}
    j["bufferViews"]=[j["bufferViews"][i] for i in views]
    for a in j["accessors"]:
        a["bufferView"]=views[a["bufferView"]]
    out=bytearray()
    for view in j["bufferViews"]:
        start=view.get("byteOffset",0)
        out.extend(b"\0"*((-len(out))%4))
        view["byteOffset"]=len(out)
        out.extend(b[start:start+view["byteLength"]])
    j["buffers"]=[{"byteLength":len(out)}]
    return j,out


if __name__=="__main__":
    main()
