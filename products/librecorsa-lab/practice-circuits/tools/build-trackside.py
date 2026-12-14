"""Sepang practice props and wheel-contact repair, applied to the v19 asset."""
import argparse
import hashlib
import importlib.util
import json
import math
from pathlib import Path

import numpy as np
from scipy.interpolate import PchipInterpolator
from scipy.ndimage import gaussian_filter1d
from scipy.spatial import cKDTree

ROOT = Path(__file__).resolve().parent


def glue(path):
    spec = importlib.util.spec_from_file_location("scenery", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def arc(xz):
    return np.r_[0., np.linalg.norm(np.diff(xz, axis=0), axis=1).cumsum()]


def smooth01(x):
    t = np.clip(x, 0, 1)
    return t*t*t*(t*(6*t-15)+10)


class Course:
    def __init__(self, raw):
        self.raw = raw
        self.S = np.array([r["s"] for r in raw["samples"]], float)
        self.P = np.array([r["p"] for r in raw["samples"]], float)
        self.L = raw["metadata"]["lengthMeters"]
        self.T = cKDTree(self.P[:, [0, 2]])
        self.closed = np.r_[self.S, self.L]
        self.grade = PchipInterpolator(self.closed, np.r_[self.P[:, 1], self.P[0, 1]])
        self.patches = []
        for s, inner, outer in [(400, 18, 43), (497, 24, 70), (1296, 25, 78)]:
            ix = abs(self.S - s).argmin()
            c = self.P[ix, [0, 2]]
            select = np.linalg.norm(self.P[:, [0, 2]] - c, axis=1) <= outer
            e = self.P[select]
            # In a hairpin different ribbon stations can cover the same point.
            # Fit one gentle spatial height field there, not a steep plane fitted
            # to long and unequal entrance/exit legs from the terrain raster.
            A = np.c_[e[:, 0] - c[0], e[:, 2] - c[1], np.ones(len(e))]
            plane = np.linalg.lstsq(A, e[:, 1], rcond=None)[0]
            norm=np.linalg.norm(plane[:2])
            plane[:2]*=min(1., .028/max(norm,1e-9))
            plane[2] = self.P[ix,1]
            self.patches.append((c, inner, outer, plane))

    def profile(self, p, origin_y=None):
        p = np.asarray(p, float)
        height = p[:, 1].copy() if origin_y is None else np.asarray(origin_y, float).copy()
        for c, inner, outer, plane in self.patches:
            d = p[:, [0, 2]] - c
            w = 1. - smooth01((np.linalg.norm(d, axis=1) - inner)/(outer-inner))
            value = d @ plane[:2] + plane[2]
            height = (1-w)*height + w*value
        return height

    def delta(self, p):
        p = np.asarray(p, float)
        _, ix = self.T.query(p[:, [0, 2]], k=4)
        dx = self.P[ix][:, :, [0, 2]] - p[:, None, [0, 2]]
        weight = 1. / np.maximum(.20, (dx**2).sum(axis=-1))**2
        y = (weight*self.P[ix, 1]).sum(axis=1)/weight.sum(axis=1)
        return self.profile(p, y)-y

    def refit(self):
        y = self.profile(self.P)
        for i, row in enumerate(self.raw["samples"]):
            dh = y[i] - self.P[i, 1]
            row["p"][1] = round(float(y[i]), 4)
            row["r"][1] = row["p"][1]
            row["yProf"] = [round(v + float(dh), 4) for v in row["yProf"]]
        return float(np.max(abs(y - self.P[:, 1])))

    def near_track(self, xz, hint=None):
        p = self.P[:, [0, 2]]
        q = np.roll(p, -1, axis=0)
        v=q-p
        e=np.asarray(xz)[:, None]-p
        u=np.clip(np.einsum("nsi,si->ns", e, v)/(v*v).sum(1), 0, 1)
        d=e - v * u[:, :, None]
        ds=(d*d).sum(2)
        if hint is not None:
            s0, spread = hint
            ds[:, abs((self.S-s0+self.L/2)%self.L-self.L/2)>spread] = np.inf
        i=np.argmin(ds,axis=1)
        front = v[i]/np.linalg.norm(v[i], axis=1)[:,None]
        lateral = (d[np.arange(len(i)), i]*front[:, [1,0]]*[-1,1]).sum(axis=1)
        s=self.S[i]+u[np.arange(len(i)), i]*(np.r_[self.S[1:],self.L]-self.S)[i]
        return s,lateral,np.sqrt(ds[np.arange(len(i)),i])


def glb_array(doc, blob, index):
    a=doc["accessors"][index]
    view=doc["bufferViews"][a["bufferView"]]
    dtype={5126:"<f4",5123:"<u2",5125:"<u4"}[a["componentType"]]
    width={"VEC3":3,"SCALAR":1}[a["type"]]
    pos=view.get("byteOffset",0)+a.get("byteOffset",0)
    return np.frombuffer(blob,dtype,count=width*a["count"],offset=pos).reshape((-1,width)).copy(),pos


def glb_write(doc,blob,index,values):
    _, start=glb_array(doc,blob,index)
    data=values.tobytes()
    blob[start:start+len(data)]=data
    if doc["accessors"][index]["type"]=="VEC3":
        doc["accessors"][index].update(min=values.min(0).tolist(),max=values.max(0).tolist())


def revise_surfaces(doc, blob, course, pit=None):
    for n in doc["nodes"]:
        name=n["name"]
        if "mesh" not in n or not name.startswith(("Track_", "Left_Barrier_", "Right_Barrier_", "Sepang_Barrier_", "Sepang_Mesh_Rail")):
            continue
        mesh = doc["meshes"][n["mesh"]]["primitives"][0]
        p, _ = glb_array(doc,blob,mesh["attributes"]["POSITION"])
        ix, _ = glb_array(doc,blob,mesh["indices"])
        f = ix.reshape(-1,3)
        flat_offset = {
            "Track_Asphalt_Road":0., "Track_Left_Apron":-.006, "Track_Right_Apron":-.006,
            "Track_Left_Grass":-.012, "Track_Right_Grass":-.012, "Track_Collider_Road":0.,
            "Track_Surface_Road":.003, "Track_Surface_Runoff":.002, "Track_Surface_Runoff_Right":.002,
            "Track_Surface_Grass":.001, "Track_Surface_Grass_Right":.001,
            "Track_Left_White_Line":.012, "Track_Right_White_Line":.012,
        }.get(name)
        if flat_offset is None:
            p[:,1] += course.delta(p)
        else:
            p[:,1] = course.profile(p,p[:,1]-flat_offset)+flat_offset
        if pit is not None and name.startswith(("Right_Barrier_", "Track_Collider_Wall_Right", "Sepang_Barrier_", "Sepang_Mesh_Rail")):
            world = p[f][:,:,[0,2]].mean(1)
            ds,i=pit["tree"].query(world)
            inside=(ds<3.8) & (pit["s"][i]>pit["leave"]-10.) & (pit["s"][i]<pit["rejoin"]+10.)
            f[inside]=f[inside,:1]
            glb_write(doc,blob,mesh["indices"],f.reshape(-1,1).astype(ix.dtype))
        norm=np.zeros_like(p)
        edges=np.cross(p[f[:,1]]-p[f[:,0]],p[f[:,2]]-p[f[:,0]])
        for k in range(3): np.add.at(norm,f[:,k],edges)
        norm /= np.maximum(1e-8,np.linalg.norm(norm,axis=1,keepdims=True))
        glb_write(doc,blob,mesh["attributes"]["POSITION"],p)
        glb_write(doc,blob,mesh["attributes"]["NORMAL"],norm)


def pit_geometry(scene,course,ref):
    roads=ref["footprints"]
    ac=np.r_[roads["pitWaysA"]["footprintXZ"],roads["pitWaysC"]["footprintXZ"][1:]]
    dist=arc(ac)
    sx,_,_=course.near_track(ac[[0,-1]], hint=(0,720))
    p=course.P[:,[0,2]]
    def xy(s):
        return np.array([np.interp(s%course.L,course.closed,np.r_[p[:,i],p[:1,i]]) for i in range(2)])
    start=float(sx[0]); end=float(sx[1])
    s=np.arange(0,dist[-1],1.5)
    xz=PchipInterpolator(dist,ac,axis=0)(np.r_[s,dist[-1]])
    # The last OSM node is near a road edge. Complete the native merge with a tangent blend.
    xz=np.vstack([xy(start - 25.),xy(start - 14.),xz,xy(end + 14.),xy(end + 26.)])
    d=arc(xz); s=np.linspace(0,d[-1],round(d[-1]/2)+1)
    xz=PchipInterpolator(d,xz,axis=0)(s)
    tangent=np.gradient(xz,axis=0); tangent/=np.linalg.norm(tangent,axis=1,keepdims=True)
    right=tangent[:,[1,0]]*[-1,1]
    station,off,_=course.near_track(xz, hint=(0,950))
    station=np.unwrap(station/course.L*2*np.pi)/(2*np.pi)*course.L
    # Reconstructed heights match the merge points and transition gently across the separate access road.
    y=course.grade(station%course.L)
    sy=gaussian_filter1d(y,7,mode="nearest")
    w=smooth01(np.minimum(s,s[-1]-s)/45.)
    y=y*(1-w)+sy*w
    y=np.array(y,float)
    gap_candidates=np.flatnonzero((abs(off)>np.interp(station%course.L,course.closed,np.r_[[r["w"] for r in course.raw["samples"]],course.raw["samples"][0]["w"]])*.5+1.4) & (s>8) & (s<s[-1]-8))
    if len(gap_candidates)<100:
        raise ValueError("pit route never separates from the circuit")
    chunks=np.split(gap_candidates,np.flatnonzero(np.diff(gap_candidates)>1)+1)
    span=max(chunks,key=len)
    leave,rejoin=s[span[0]],s[span[-1]]
    assert rejoin-leave>420
    sign=((xz[:, 0]<15)&(xz[:, 0]>-330)&(s>leave+20)&(s<rejoin-20))
    edge=np.c_[np.full(len(s),-3.3), np.where(sign,9.0,4.8)]
    fade=smooth01(np.minimum(s,s[-1]-s)/18.)
    p3=lambda xy,h: np.c_[xy[:,0], h, xy[:,1]]
    def strip(name,a,b,dy,lim=None):
        a=np.broadcast_to(a,(len(s),)); b=np.broadcast_to(b,(len(s),))
        left=p3(xz+a[:,None]*right,y+dy); rp=p3(xz+b[:,None]*right,y+dy)
        pairs=list(zip(left,rp))
        scene.strip(name, pairs if lim is None else pairs[lim])
    strip("PitLane_Road", edge[:,0]*fade, edge[:,1]*fade, .034)
    # Native racing asphalt retains its own road classification at both merges.
    # The broad existing verge supports the few metres between the merge and the lane ribbon.
    start_physical=int(np.searchsorted(s,leave+.25))
    end_physical=int(np.searchsorted(s,rejoin-.25))
    strip("PitLane_Physics", edge[:,0]*fade, edge[:,1]*fade, .034,slice(start_physical,end_physical+1))
    strip("PitWhite", -2.85*fade, -2.74*fade, .043)
    strip("PitWhite", .1*fade, .19*fade, .043)
    # Approximate location of the timed lines and functional stalls at the real pit building face.
    start_box=np.flatnonzero(sign)[0]
    end_box=np.flatnonzero(sign)[-1]
    boxes=[]
    for k in np.linspace(start_box+1,end_box-1,33):
        i=int(round(k))
        c=xz[i]+right[i]*5.3
        angle=math.atan2(tangent[i,0],tangent[i,1])
        boxes.append([round(float(c[0]),3),round(float(y[i]+.041),3),round(float(c[1]),3),round(angle,5)])
        def at(u,v):
            p=c+tangent[i]*u+right[i]*v
            return [p[0],y[i]+.049,p[1]]
        for side in (-1,1):
            scene.quad("PitWhite",[at(-2.7,side*1.30),at(2.7,side*1.30),at(2.7,side*1.21),at(-2.7,side*1.21)])
        scene.quad("PitWhite",[at(2.7,-1.30),at(2.7,1.30),at(2.58,1.30),at(2.58,-1.30)])
    startlim=leave+24
    endlim=rejoin-30
    for band in (startlim,endlim):
        i=abs(s-band).argmin()
        strip("PitWhite",-2.85,2.8,.045,slice(i,i+2))
    course.raw["pitLane"]={"entryS":round(start, 2),"exitS": round(end, 2),"widthM":10.6,
        "centerline":np.round(p3(xz,y+.035),4).tolist(),"v":2,"leaveM":round(leave,3),"rejoinM":round(rejoin,3),
        "limitStartM":round(startlim,3),"limitEndM":round(endlim,3),"boxes":boxes,"limitKmh":80}
    course.raw["metadata"]["pitboxes"]=len(boxes)
    return {"xz":xz,"s":s,"tree":cKDTree(xz),"leave":leave,"rejoin":rejoin,"start":start,"end":end}


# Locally digitised landmark positions from the 2026 FIA map (V4), matched by corner and direction.
# A map sketch gives station and side estimates, not survey-grade x/z positions.
LIGHTS = [(35,1),(208,1),(343,1),(518,1),(860,-1),(1220,1),(1385,1),(1701,-1),
    (2120,-1),(2460,-1),(2698,-1),(3010,1),(3240,-1),(3638,-1),(3790,-1),(3938,-1),
    (4161,-1),(4675,-1),(5061,-1)]
SPA_LIGHTS = [(68,1),(196,1),(488,-1),(811,-1),(1073,-1),(1593,-1),(2245,-1),(2581,-1),
    (2849,-1),(3152,1),(3485,-1),(3808,-1),(4215,-1),(4633,1),(4925,-1),
    (5141,1),(5535,1),(5700,1),(6065,1),(6379,1),(6906,1)]
KERBS = [(396,35,34,1),(493,28,34,-1),(799,35,50,1),(1296,30,33,1),(1700,48,42,1),
    (1923,39,45,-1),(2257,26,37,1),(2368,24,39,1),(2882,27,45,-1),(3005,24,45,1),
    (3230,36,45,1),(3587,34,33,-1),(3755,40,44,1),(3929,40,51,1),(4874,47,50,-1)]
DIGITS = {
    '0': ["111","101","101","101","111"], '1': ["010","110","010","010","111"],
    '2': ["111","001","111","100","111"], '3': ["111","001","111","001","111"],
    '4': ["101","101","111","001","001"], '5': ["111","100","111","001","111"],
    '6': ["111","100","111","101","111"], '7': ["111","001","010","010","010"],
    '8': ["111","101","111","101","111"], '9': ["111","101","111","001","111"],
}


def edge_props(scene, course, spa=False):
    def width(s,key):
        vals=np.array([v[key] for v in course.raw["samples"]],float)
        return np.interp(s%course.L,course.closed,np.r_[vals,vals[0]])

    def ink(label,digits,origin,right,up,step):
        origin=np.asarray(origin); right=np.asarray(right); up=np.asarray(up)
        for m, digit in enumerate(digits):
            for i, row in enumerate(DIGITS[digit]):
                for j, on in enumerate(row):
                    if on=='0': continue
                    x=(m*4+j+.5-len(digits)*2+.5)*step
                    y=(2.5-i-.5)*step
                    scene.quad(label,[origin+(x+a*step)*right+(y+b*step)*up for a,b in [(-.50,-.50),(.50,-.50),(.50,.50),(-.50,.50)]])

    for s,lead,end,side in ([] if spa else KERBS):
        start=s-lead; length=lead+end
        bands=round(length/2.4)
        for i in range(bands):
            a=start+i*length/bands; b=start+(i+1)*length/bands
            def row(x,d,height):
                return scene.at(x, side*(.5*width(x,"w")+d),height)
            shape=[(.025,.016),(.27,.036),(1.00,.036),(1.18,.012)]
            for (d,h),(e,j) in zip(shape,shape[1:]):
                scene.quad("KerbRed" if i%2==0 else "KerbWhite",
                    [row(a,d,h),row(a,e,j),row(b,e,j),row(b,d,h)])
            scene.quad("KerbPaintApron",[row(a,1.18,.012),row(a,1.54,.010),row(b,1.54,.010),row(b,1.18,.012)])

    brake_approaches = ([(241,-1,3),(2299,-1,4),(2858,-1,3),(3752,1,3),(4349,-1,3),(6642,-1,4)]
                       if spa else [(357,-1,4),(1274,-1,3),(2234,-1,3),(2853,-1,3),(3197,-1,3),(3884,-1,3),(4834,1,4)])
    for center,side,count in brake_approaches:
        for dist in [50,100,150,200][:count]:
            s=center-dist; edge=.5*width(s,"w")+2.0
            d=edge*side
            scene.box("TracksidePost", s-.064, s+.062, d-.049, d+.049, -.08, 1.37)
            scene.box("BrakeBoard", s-.096,s+.035,d-.66,d+.66,.83,1.51)
            _,r=scene.sample(s)
            # The number sits on the approach side of the board.
            ink("BrakeNumbers",str(dist),scene.at(s-.101,d,1.17),r,[0,1,0],.115)

    for n,(s,side) in enumerate(SPA_LIGHTS if spa else LIGHTS,1):
        d=width(s,"wR" if side>0 else "wL")*side + side*.13
        if not spa and course.raw["pitLane"]["centerline"]:
            # Keep the pole, auxiliary posts and cabin beyond the complete pit apron.
            pit=np.asarray(course.raw["pitLane"]["centerline"])[:,[0,2]]
            for _ in range(25):
                feet=np.asarray([scene.at(s+r,d+side*q,0)[[0,2]]
                    for r,q in [(0,0),(-2.6,1.8),(2.6,2.5),(0,3.7)]])
                dist=np.linalg.norm(feet[:,None]-pit[None],axis=-1).min()
                if dist>13.0:
                    break
                d+=1.55*side
        scene.box("TracksidePost",s-.105,s+.105,d-.104,d+.104,.06,2.57)
        scene.box("LightFrame",s-.153,s+.105,d-.67,d+.67,1.83,2.79)
        scene.box("LightFace",s-.174,s-.145,d-.60,d+.60,1.90,2.72)
        for i in range(10):
            for j in range(14):
                a=d+(j-6.5)*.077
                h=1.986+i*.070
                scene.quad("LightPixels",[scene.at(s-.176,x,y) for x,y in
                    [(a-.018,h-.018),(a+.018,h-.018),(a+.018,h+.018),(a-.018,h+.018)]])
        for typ in (-1,1):
            rng=s+typ*2.6
            rear=d+side*(2.1+typ*.20)
            scene.box("TracksidePost",rng-.04,rng+.04,rear-.047,rear+.047,.06,.96)
        if not spa and (n%2==1 or n in (4,8,19)):
            c=d+side*3.7
            scene.box("MarshallCabin",s-1.6,s+1.6,c-1.1,c+1.1,.05,2.03)
            scene.box("MarshalGlass",s-1.3,s+1.3,c-side*1.105,c-side*1.12,1.18,1.81)
            scene.box("GantryMetal",s-1.72,s+1.71,c-1.25,c+1.25,2.03,2.16)

    # Add painted boxes to the existing calibrated spawn grid, with no start-position changes.
    for cell in course.raw["spawnGrid"]:
        s,d=cell["s"],cell["lateral"]
        for side in (-1,1):
            scene.quad("GridPaint",[scene.at(x,d+side*v,.027) for x,v in
                [(s-2.7,1.18),(s+2.95,1.18),(s+2.95,1.29),(s-2.7,1.29)]])
        scene.quad("GridPaint",[scene.at(x,d+v,.027) for x,v in
            [(s+2.95,-1.29),(s+2.95,1.29),(s+3.11,1.29),(s+3.11,-1.29)]])
        if cell["slot"]<=4:
            v=d+(1.72 if d>0 else -1.72)
            scene.quad("GridPoleYellow",[scene.at(x,v+b,.03) for x,b in
                [(s+2.58,-.047),(s+3.6,-.047),(s+3.6,.047),(s+2.58,.047)]])
    for row in range(0 if spa else 2):
        w=width(0,"w"); count=26
        for j in range(count):
            scene.quad("GridPaint" if (row+j)%2==0 else "GantryBlack",
                       [scene.at(x,-w*.493+(w*.986)*(j+k)/count,.035)
                         for x,k in [(-.44+row*.44,0),(-.44+row*.44,1),(row*.44,1),(row*.44,0)]])

    gs=1.0 if spa else -1.3
    span=width(gs,"w")*.5+2.8
    if spa:
        # Native bridge (Scenery_065/066/067_pylon) already spans the road and pit.
        # Hang the electrical assembly beneath its fascia without new supports on either route.
        for d in (-2.45,2.45):
            scene.box("GantryMetal",gs-.34,gs-.16,d-.065,d+.065,5.46,6.35)
        scene.box("GantryBlack",gs-.57,gs-.08,-3.65,3.65,4.71,5.61)
    else:
        for side in (-1,1):
            d=span*side
            scene.box("GantryMetal",gs-.45,gs+.45,d-.29,d+.29,-.03,7.62)
            scene.box("GantryBlack",gs-.74,gs+.74,d-.44,d+.44,6.96,7.71)
        for h in (7.26,7.99):
            scene.box("GantryMetal",gs-.38,gs+.38,-span-.14,span+.14,h,h+.105)
        for i in range(16):
            d=(2*span)*(i/16)-span
            e=d+2*span/16
            scene.beam("GantryMetal",scene.at(gs-.36,d,7.33),scene.at(gs-.36,e,8.04),.039)
            scene.beam("GantryMetal",scene.at(gs+.36,d,8.04),scene.at(gs+.36,e,7.33),.039)
        scene.box("GantryBlack",gs-.52,gs+.22,-3.73,3.73,6.02,7.44)
    for j in range(5):
        for h in ((4.96,5.37) if spa else (6.42,6.91)):
            d=(j-2)*1.31
            a = .16 if spa else .20
            scene.box("LightFrame",gs-.63,gs-.51,d-.46,d+.46,h-a,h+a)
            for a in np.arange(0,math.pi*2,math.pi/8):
                scene.geo("StartRedGlass",[scene.at(gs-.638,d,h),
                    scene.at(gs-.638,d+.135*math.cos(a),h+.135*math.sin(a)),
                    scene.at(gs-.638,d+.135*math.cos(a+math.pi/8),h+.135*math.sin(a+math.pi/8))],[[0,1,2]])
    if not spa:
        # Sepang's perimeter planting is visual only, outside the drivable rail envelope.
        for station,side in [(925,-1),(1170,1),(1440,-1),(1850,-1),(2060,1),(2550,1),(2700,1),(3090,-1),
                             (3400,-1),(3725,-1),(4070,1),(4390,1),(4550,1),(4730,1),(4985,1)]:
            for i in range(3):
                s=station+(i-1)*12.0+scene.rng.uniform(-4,4)
                d=side*(width(s,"wR" if side>0 else "wL")+5.5+scene.rng.uniform(0,8))
                h=scene.rng.uniform(5.9,10.5)
                foot=scene.at(s,d,-.6)
                top=foot+[.20,h+.60,.10]
                scene.beam("PalmTrunk",foot,top,.14)
                for k in range(8):
                    spin=math.pi/4*k+scene.rng.uniform(-.15,.15)
                    f=np.array([math.cos(spin),0,math.sin(spin)])
                    l=np.array([-f[2],0,f[0]])
                    length=scene.rng.uniform(2.1,3.2)
                    crown=top+f*length*.53+[0,.28,0]
                    tip=top+f*length+[0,-.87,0]
                    scene.quad("PalmCrown",[top,crown+l*.26,tip,crown-l*.26])


def main():
    ap=argparse.ArgumentParser()
    ap.add_argument("--base",type=Path,required=True)
    ap.add_argument("--out",type=Path,required=True)
    ap.add_argument("--scenery-module",type=Path,required=True)
    ap.add_argument("--facilities",type=Path,required=True)
    ap.add_argument("--ride-only",action="store_true")
    ap.add_argument("--spa",action="store_true")
    opts=ap.parse_args()
    tool=glue(opts.scenery_module.resolve())
    raw=json.loads((opts.base/"track_data.json").read_bytes())
    base=opts.base/("spa_francorchamps_practice.glb" if opts.spa else "sepang_practice.glb")
    j,b=tool.unpack(base)
    b=bytearray(b)
    course=Course(raw)
    corrected=0 if opts.spa else course.refit()
    scene=tool.Scene(raw)
    previous_at=scene.at
    def fitted_at(s,d,h):
        p=previous_at(s,d,0)
        p[1]=course.profile(p.reshape(1,3),[course.grade(s%course.L)])[0]+h
        return p
    scene.at=fitted_at
    tool.BITS.update({"KerbRed":(.67,.051,.037),"KerbWhite":(.82,.86,.85),"KerbPaintApron":(.048,.39,.36),
        "BrakeBoard":(.91,.93,.91),"BrakeNumbers":(.012,.015,.016),"TracksidePost":(.53,.57,.59),
        "MarshalGlass":(.128,.248,.28),"MarshallCabin":(.38,.43,.412),
        "LightFrame":(.033,.041,.045),"LightFace":(.009,.012,.015),"LightPixels":(.045,.059,.067),
        "PitLane_Road":(.079,.088,.092),"PitLane_Physics":(.079,.088,.092),"PitWhite":(.79,.84,.83),
        "GridPaint":(.81,.835,.82),"GridPoleYellow":(.96,.63,.072),"GantryBlack":(.025,.03,.037),
        "GantryMetal":(.55,.60,.65),"StartRedGlass":(.175,.031,.033),
        "PalmTrunk":(.20,.15,.089),"PalmCrown":(.092,.272,.089)})
    pit=None
    if opts.spa:
        root=next((n for n in j["nodes"] if n["name"]=="Track_Model"),None)
        if root is None:
            raise ValueError("Spa mesh has no Track_Model container")
        edge_props(scene,course,spa=True)
        assert not any(k in root for k in ("scale","matrix","rotation"))
        shift=np.asarray(root.get("translation",[0,0,0]))
        for vertices,_ in scene.parts.values():
            vertices[:]=(np.asarray(vertices)-shift).tolist()
    elif not opts.ride_only:
        pit=pit_geometry(scene,course,json.loads(opts.facilities.read_bytes()))
        edge_props(scene,course)
    if not opts.spa:
        revise_surfaces(j,b,course,pit)
    added=tool.model(j,b,scene)
    if pit:
        mesh=next(n for n in j["nodes"] if n["name"]=="Sepang_PitLane_Physics")
        mesh["name"]="Track_Surface_Pitlane"
        mesh["extras"]={"hidden":True,"surface":"pitlane"}
        i=j["nodes"].index(mesh)
        root=next(n for n in j["nodes"] if n["name"]=="Track_Model")
        root["children"].remove(i)
        j["scenes"][0]["nodes"].append(i)
    opts.out.mkdir(parents=True,exist_ok=True)
    target=opts.out/base.name
    tool.write(target,j,b)
    if opts.spa:
        (opts.out/"track_data.json").write_bytes((opts.base/"track_data.json").read_bytes())
    else:
        (opts.out/"track_data.json").write_text(json.dumps(raw,separators=(",",":"),ensure_ascii=False),encoding="utf8")
    print(json.dumps({"meshSHA256":hashlib.sha256(target.read_bytes()).hexdigest(),"bytes":target.stat().st_size,
        "localizedElevationDeltaMaxM":round(corrected,4),"newVisualGroups":len(added),
        "pitBoxes":raw["metadata"]["pitboxes"],"lightPanels":len(SPA_LIGHTS) if opts.spa else len(LIGHTS) if pit else 0},ensure_ascii=False))


if __name__=="__main__":
    main()
