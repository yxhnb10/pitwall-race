"""Install physical gantries, and close Sepang's verified trackside gaps."""
import argparse
import hashlib
import json
import math
from pathlib import Path

import numpy as np
from scipy.interpolate import CubicSpline
from scipy.spatial import cKDTree
from shapely import LineString, Point, Polygon, STRtree
from shapely.ops import unary_union
from shapely.prepared import prep

from importlib.util import spec_from_file_location, module_from_spec

TOOLS = Path(__file__).resolve().parent
spec = spec_from_file_location("facilities", TOOLS / "build-spa-race-facilities.py")
facilities = module_from_spec(spec)
spec.loader.exec_module(facilities)


def accessor(j, blob, index):
    a = j["accessors"][index]
    v = j["bufferViews"][a["bufferView"]]
    n = 3 if a["type"] == "VEC3" else 1
    dtype = {5126: "<f4", 5123: "<u2", 5125: "<u4"}[a["componentType"]]
    return np.frombuffer(blob, dtype=dtype, count=a["count"]*n,
                         offset=v.get("byteOffset",0)+a.get("byteOffset",0)).copy().reshape(-1,n), a, v


class Site:
    def __init__(self, root, id):
        self.id = id
        self.raw = json.loads((root/id/"track_data.json").read_bytes())
        self.j, self.blob = facilities.unpack(root/id/(id+".glb"))
        self.root = next(x for x in self.j["nodes"] if x["name"] == "Track_Model")
        self.tr = np.asarray(self.root.get("translation",[0.,0.,0.]))
        self.length = self.raw["metadata"]["lengthMeters"]
        samples = self.raw["samples"]
        self.s = np.r_[[r["s"] for r in samples],self.length]
        self.p = np.asarray([r["p"] for r in samples]+[samples[0]["p"]])
        self.w = np.r_[[r["w"] for r in samples],samples[0]["w"]]/2
        self.profiles = np.asarray([r["yProf"] for r in samples]+[samples[0]["yProf"]])
        self.lateral = self.raw["metadata"]["latProfileOffsets"]
        self.spine = CubicSpline(self.s,self.p,bc_type="periodic",axis=0)
        self.parts = {}
        self.ground = None
        if id == "sepang_practice":
            triangles = []
            for name in ("Track_Asphalt_Road","Sepang_PitLane_Road","Sepang_PitMergeAsphalt","Sepang_SharedTerrain",
                         "Sepang_RunoffL","Sepang_RunoffR","Sepang_GrassL","Sepang_GrassR"):
                for p in self.prim(name):
                    vertices,_,_ = accessor(self.j,self.blob,p["attributes"]["POSITION"])
                    ids,_,_ = accessor(self.j,self.blob,p["indices"])
                    triangles.extend(vertices[ids.reshape(-1,3)]+self.tr)
            self.ground = np.asarray(triangles)
            self.tree = STRtree([Polygon(t[:,[0,2]]) for t in self.ground])

    def prim(self,name):
        node = next((n for n in self.j["nodes"] if n["name"] == name and "mesh" in n),None)
        return [] if node is None else self.j["meshes"][node["mesh"]]["primitives"]

    def frame(self,s):
        p,t = self.spine(s%self.length),self.spine(s%self.length,1)
        t[1]=0
        t/=np.linalg.norm(t)
        return p,t,np.array([-t[2],0,t[0]])

    def point(self,s,d):
        p,t,r = self.frame(s)
        p+=r*d
        i = min(len(self.s)-2,max(0,np.searchsorted(self.s,s%self.length,side="right")-1))
        blended = (s%self.length-self.s[i])/(self.s[i+1]-self.s[i])
        p[1] = np.interp(d,self.lateral,self.profiles[i]*(1-blended)+self.profiles[i+1]*blended)
        return p

    def y(self,p):
        if self.ground is None:
            return float(p[1])
        point = Point(float(p[0]),float(p[2]))
        levels=[]
        for tid in self.tree.query(point):
            t=self.ground[tid]
            h=t[:,[0,2]].astype(float)
            matrix=(h[1:]-h[0]).T
            if abs(np.linalg.det(matrix))<1e-9:continue
            a,b=np.linalg.solve(matrix,np.array([p[0],p[2]])-h[0])
            if min(a,b,1-a-b)>=-1e-5:
                levels.append(t[0,1]+a*(t[1,1]-t[0,1])+b*(t[2,1]-t[0,1]))
        if levels:return max(levels)
        return float(p[1])

    def emit(self,name,color,verts,faces):
        p,i,_ = self.parts.setdefault((name,color),([],[],False))
        i.extend([[len(p)+v for v in f] for f in faces])
        p.extend(verts)

    def quad(self,name,color,vertices):
        self.emit(name,color,vertices,[[0,1,2],[0,2,3]])

    def box(self,name,color,c,r,t,half,collide=False):
        up=np.array([0.,1.,0.])
        p=[c+r*i*half[0]+up*j*half[1]+t*k*half[2] for k in (-1,1) for j in (-1,1) for i in (-1,1)]
        f=[[0,1,2],[1,3,2],[4,6,5],[5,6,7],[0,4,1],[1,4,5],
           [2,3,6],[3,7,6],[0,2,4],[2,6,4],[1,5,3],[3,5,7]]
        self.emit(name,color,p,f)
        if collide:self.emit("Track_Collider_Wall_New_Gantry",color,p[:],f)

    def hide(self,n):
        n.setdefault("extras",{})["hidden"]=True

    def remove_old_assembly(self):
        for n in self.j["nodes"]:
            name=n["name"] if "name" in n else ""
            if name.startswith("AC_SEMAPHORE_RED"):
                # Remove the active identifier from the discarded lenses.
                n["name"]="Retired_"+name
                self.hide(n)
            if name=="Sepang_GantryBlack" or self.id.startswith("spa") and name=="Sepang_GantryMetal":
                self.hide(n)
        if self.id=="sepang_practice":
            p,t,r=self.frame(0)
            for name in ("Sepang_GantryMetal","Sepang_LightFrame"):
                for g in self.prim(name):
                    xyz,_,_=accessor(self.j,self.blob,g["attributes"]["POSITION"])
                    ids,a,v=accessor(self.j,self.blob,g["indices"])
                    faces=ids.reshape(-1,3)
                    center=xyz[faces].mean(1)-p
                    gone=(abs(center@t)<3.6)&(abs(center@r)<13)&(center[:,1]>-.8)
                    assert gone.any(),name
                    faces[gone]=faces[gone,:1]
                    start=v.get("byteOffset",0)+a.get("byteOffset",0)
                    self.blob[start:start+faces.nbytes]=faces.tobytes()

    def gantry(self):
        self.remove_old_assembly()
        s=36. if self.id=="sepang_practice" else 42.
        p,t,r=self.frame(s)
        sky=np.array([0.,1.,0.])
        w=float(np.interp(s,self.s,self.w))
        support=-w-2.6
        if self.id.startswith("spa"):support=-w-1.7
        right=w+2.9
        span=(right-support)*.5
        steel=(.27,.29,.31); fascia=(.022,.032,.054)
        p[1]=self.y(p)
        self.box("StartGantryFascia",fascia,p+r*(support+span)+sky*7.35,r,t,(span,.74,.375))
        self.box("StartGantryTop",steel,p+r*(support+span)+sky*8.08,r,t,(span,.075,.39))
        self.box("StartGantryBeam",steel,p+r*(support+span)+sky*6.62,r,t,(span,.08,.38))
        for d in [support]+([right] if self.id=="sepang_practice" else []):
            foot=self.point(s,d);floor=self.y(foot)
            foot[1]=(p[1]+7.07+floor)/2
            self.box("StartGantryColumns",steel,foot,r,t,(.37,(p[1]+7.07-floor)/2+.11,.43),True)
            foot[1]=floor+.17
            self.box("StartGantryConcreteFeet",(.47,.49,.46),foot,r,t,(.64,.21,.68),True)
        for i in range(5):
            c=p+r*((i-2)*.72)
            self.box("StartGantryLampBrackets",steel,c+sky*6.38,r,t,(.05,.35,.26))
            self.box("StartGantryFiveHousings",(.016,.019,.023),c+sky*5.96,r,t,(.265,.48,.19))
            verts=[]; fs=[]
            for h in (5.77,6.13):
                center=c+sky*h-t*.193
                pos=len(verts)
                verts+=[center]+[center+.165*(r*math.cos(a)+sky*math.sin(a)) for a in np.arange(24)*math.tau/24]
                fs.extend([[pos,pos+k+1,pos+(k+1)%24+1] for k in range(24)])
            self.emit("AC_SEMAPHORE_RED0"+str(i+1),(.053,.009,.012),verts,fs)
        alphabet={
          "A":("01110","11011","11011","11111","11011","11011","11011"),
          "E":("11111","11000","11000","11110","11000","11000","11111"),
          "G":("01111","11000","11000","11011","11011","11011","01111"),
          "N":("11011","11111","11111","11011","11011","11011","11011"),
          "P":("11110","11011","11011","11110","11000","11000","11000"),
          "S":("01111","11000","11000","01110","00011","00011","11110"),
        }
        label="SEPANG" if self.id=="sepang_practice" else "SPA"
        for k,ch in enumerate(label):
            for j,row in enumerate(alphabet[ch]):
                for x,ink in enumerate(row):
                    if ink=="1":
                        center=p+sky*(7.36+(.47-j*.15))+r*((k*6.2+x-(len(label)*6.2-1)/2)*.164)-t*.378
                        u=r*.083;v=sky*.077
                        self.quad("StartGantryName",(.91,.93,.94),[center-u-v,center+u-v,center+u+v,center-u+v])

    def save(self,path):
        for (name,color),(p,f,_) in self.parts.items():
            facilities.add_node(self.j,self.blob,name,np.asarray(p)-self.tr,f,color)
            if name.startswith("Track_Collider_Wall"):
                n=len(self.j["nodes"])-1
                self.root["children"].remove(n)
                self.j["scenes"][0]["nodes"].append(n)
                self.j["nodes"][n]["extras"]={"hidden":True,"collider":"wall"}
                self.j["nodes"][n]["translation"]=self.tr.tolist()
        facilities.store(path,self.j,self.blob)


def pitwall(site):
    # The mapped wall is a dedicated divider. Its central span was filtered
    # out when the simplified pit road diverged from the survey by a few m.
    # Reproject the survey onto the strip between the two actual pavements.
    raw=site.raw
    lane=raw["pitLane"]
    p=np.asarray(lane["centerline"])
    m=np.r_[0,np.linalg.norm(np.diff(p[:,[0,2]],axis=0),axis=1).cumsum()]
    mapped=json.loads((TOOLS/"sepang-osm-facilities.json").read_bytes())
    wall=LineString(next(f["geometryXZ"] for f in mapped["barriers"] if f["osmWay"]=="107367367"))
    tree=cKDTree(p[:,[0,2]])
    ends=tree.query(np.asarray(wall.coords))[1]
    start=max(lane["limitStartM"],m[ends].min())
    stop=m[ends].max()
    mspan=np.linspace(start,stop,math.ceil((stop-start)/2)+1)
    # Determine branch direction using the local geometric centreline.
    course=cKDTree(site.p[:,:][:,[0,2]])
    strip=[]
    for a in mspan:
        xy=np.array([np.interp(a,m,p[:,i]) for i in range(3)])
        idx=course.query(xy[[0,2]])[1]
        s0=site.s[idx]
        near=np.linspace(s0-4,s0+4,33)
        sp=site.spine(near%site.length)
        i=np.argmin(np.linalg.norm(sp[:,[0,2]]-xy[[0,2]],axis=1))
        direct=sp[i]-xy;direct[1]=0
        gap=np.linalg.norm(direct)
        direct/=gap
        margin=gap-np.interp(near[i]%site.length,site.s,site.w)
        assert margin>5.1,(a,margin)
        sample=Point(xy[0],xy[2])
        mapped_pt=np.asarray(wall.interpolate(wall.project(sample)).coords[0])
        lateral=np.dot(mapped_pt-xy[[0,2]],direct[[0,2]])
        xy+=direct*np.clip(lateral,4.15,margin-.77)
        xy[1]=site.y(xy)
        strip.append(xy)
    # Drop old concrete polygons and the exact old faces from the wall
    # collider (which shares the same vertex quads), keeping other barriers.
    old_vertices=[]
    for g in site.prim("Sepang_PitWallConcrete"):
        xyz,_,_=accessor(site.j,site.blob,g["attributes"]["POSITION"])
        old_vertices.extend(xyz)
    concrete=cKDTree(old_vertices)
    for n in site.j["nodes"]:
        if n.get("name")=="Sepang_PitWallConcrete":site.hide(n)
        # Behead only the caps in the immediate vicinity of old wall vertices.
        if n.get("name") not in ("Track_Collider_Wall_Pit","Sepang_PitWallCap"):continue
        for g in site.prim(n["name"]):
            xyz,_,_=accessor(site.j,site.blob,g["attributes"]["POSITION"])
            ids,acc,bv=accessor(site.j,site.blob,g["indices"])
            faces=ids.reshape(-1,3)
            dist=concrete.query(xyz[faces].reshape(-1,3))[0].reshape(-1,3)
            bad=(dist.max(1)<.01)
            faces[bad]=faces[bad,:1]
            base=bv.get("byteOffset",0)+acc.get("byteOffset",0)
            site.blob[base:base+faces.nbytes]=faces.tobytes()
    lay_barrier(site,np.asarray(strip),"PitStraightDivider",1.22,.24,(.47,.48,.46),caps=True)
    return {"pitStartM":float(start),"pitEndM":float(stop),"wallLengthM":float(np.linalg.norm(np.diff(strip,axis=0),axis=1).sum())}


def lay_barrier(site,p,name,height,width,color,caps=False):
    direction=np.gradient(p,axis=0)
    normal=direction[:,[2,1,0]]*[-1,0,1]
    normal/=np.maximum(1e-5,np.linalg.norm(normal,axis=1,keepdims=True))
    up=np.array([0.,1.,0.])
    lo=p-up*.21;hi=p+up*height
    bottom=[lo+normal*width,lo-normal*width]
    top=[hi+normal*width*.60,hi-normal*width*.60]
    # Keep visual and physical geometry on the same faces, including ends.
    collide="Track_Collider_Wall_"+name
    for i in range(len(p)-1):
        for s in (0,1):
            face=[bottom[s][i],bottom[s][i+1],top[s][i+1],top[s][i]]
            site.quad(name,color,face)
            site.quad(collide,color,face)
        site.quad(name+"Cap",tuple(min(1,x*1.22) for x in color),[top[0][i],top[0][i+1],top[1][i+1],top[1][i]])
    if caps:
        for i in [0,-1]:
            face=[bottom[0][i],bottom[1][i],top[1][i],top[0][i]]
            site.quad(name,color,face)
            site.quad(collide,color,face)


def perimeter(site):
    # Fill exposed runs. Keep charted walls in place and leave the explicitly
    # mapped service-route gateways and pit apertures clear.
    raw=site.raw
    mapped=json.loads((TOOLS/"sepang-osm-facilities.json").read_bytes())
    corridors=json.loads((TOOLS/"sepang-osm-corridors.json").read_bytes())["ways"]
    service=prep(unary_union([LineString(w["XZ"]).buffer(4.8) for w in corridors if w["type"]=="service"]))
    known=STRtree([LineString(f["geometryXZ"]) for f in mapped["barriers"] if f["osmWay"]!="107367367"])
    cfg=raw["pitLane"]
    p=np.asarray(cfg["centerline"])
    protected_pit=prep(LineString(p[:,[0,2]]).buffer(7.0))
    ranges=np.arange(0,site.length,4.)
    wide=[]
    for s in ranges:
        loc,_,r=site.frame(s)
        hw=np.interp(s,site.s,site.w)
        wide.append([[loc[0]-r[0]*(hw+2.5),loc[2]-r[2]*(hw+2.5)],
                     [loc[0]+r[0]*(hw+2.5),loc[2]+r[2]*(hw+2.5)]])
    safe=prep(unary_union([Polygon([*a,*b[::-1]]).buffer(0) for a,b in zip(wide,wide[1:]+wide[:1])]))
    spans=[]
    for side in (-1,1):
        fragments=[]; run=[]
        for i,s in enumerate(np.r_[ranges,ranges[:1]]):
            middle,t,r=site.frame(s)
            # Leave space outside faster corners. Measured/mapped boundaries
            # take precedence over this in-game runoff estimate.
            _,before,_=site.frame(s-17); _,after,_=site.frame(s+17)
            curvature=np.cross(before,after)[1]
            arm=16.4+np.clip(side*curvature,0,.48)*35.
            pos=site.point(s,side*arm)
            scan=LineString([site.point(s,side*(np.interp(s,site.s,site.w)+3))[[0,2]],site.point(s,side*90.)[[0,2]]])
            spot=Point(pos[0],pos[2])
            pit_mouth=side==1 and (s>site.length-745 or s<340)
            blocked=pit_mouth or safe.intersects(spot.buffer(.67)) or protected_pit.intersects(spot.buffer(.67))
            blocked|=service.intersects(spot.buffer(.7)) or known.query(scan,predicate="intersects").size>0
            if run and not blocked:
                link=LineString([run[-1][[0,2]],pos[[0,2]]]).buffer(.57)
                blocked=safe.intersects(link) or protected_pit.intersects(link) or service.intersects(link)
            if blocked:
                if run:fragments.append(run);run=[]
                continue
            pos[1]=site.y(pos)
            run.append(pos)
        if run:fragments.append(run)
        for i,run in enumerate(fragments):
            if len(run)<5:continue
            length=float(np.linalg.norm(np.diff(run,axis=0),axis=1).sum())
            lay_barrier(site,np.asarray(run),f"SepangRunoffRail_{side}_{i}",.92,.22,(.34,.38,.39),caps=True)
            spans.append([side,round(length,1)])
    return spans


def spectator_banks(site):
    # These named footprints are grass banks in the venue map. Outline them
    # with paths/low seating features rather than inventing covered stands.
    rows=json.loads((TOOLS/"sepang-osm-spectator-banks.json").read_bytes())["features"]
    for zone in rows:
        poly=Polygon(zone["xz"]).buffer(0)
        centroid=poly.representative_point()
        nearest=min(site.raw["samples"],key=lambda q:math.hypot(q["p"][0]-centroid.x,q["p"][2]-centroid.y))
        _,t,r=site.frame(nearest["s"])
        d=1 if np.dot(np.array([centroid.x,0,centroid.y])-np.array([nearest["p"][0],0,nearest["p"][2]]),r)>0 else -1
        inner=prep(poly.buffer(-3))
        area=zone["name"].split()[0]
        for along in (-25,-13,0,13,25):
            for outward in (-8,0,8):
                p=np.array([centroid.x,0.,centroid.y])+t*along+d*r*outward
                if not inner.covers(Point(*p[[0,2]])):continue
                p[1]=site.y(p)
                # A low viewing bench with open gaps in each mapped grassy bank.
                site.box(f"Sepang_{area}_ViewingBench",(.27,.34,.27),p+[0,.19,0],r,t,(.26,.21,1.47))
        # Only the circuit-facing boundary. Openings are retained around paths.
        outline=LineString(poly.exterior.coords)
        fence=[]
        for m in np.arange(0,outline.length,5.):
            x,z=np.asarray(outline.interpolate(m).coords[0])
            side=((x-centroid.x)*r[0]+(z-centroid.y)*r[2])*d
            if side>=-4 or np.hypot(x-nearest["p"][0],z-nearest["p"][2])<18:
                if len(fence)>2:
                    lay_barrier(site,np.asarray(fence),"Sepang_"+area+"_ViewingBorder",.77,.08,(.26,.32,.29))
                fence=[]
                continue
            p=np.array([x,0.,z]); p[1]=site.y(p); fence.append(p)
        if len(fence)>2:lay_barrier(site,np.asarray(fence),"Sepang_"+area+"_ViewingBorder",.77,.08,(.26,.32,.29))
    return [r["name"] for r in rows]


def main():
    ap=argparse.ArgumentParser()
    ap.add_argument("baseline",type=Path,help="v28 validated compiled web/tracks directory")
    ap.add_argument("out",type=Path)
    args=ap.parse_args()
    for id in ("sepang_practice","spa_francorchamps_practice"):
        site=Site(args.baseline,id)
        site.gantry()
        proof={}
        if id=="sepang_practice":
            proof=pitwall(site)
            proof["infill"]=perimeter(site)
            proof["viewingBanks"]=spectator_banks(site)
            proof["overtake"]=overtake_markings(site)
        d=args.out/id
        d.mkdir(parents=True,exist_ok=True)
        dest=d/(id+".glb")
        site.save(dest)
        print(json.dumps({"track":id,"sha":hashlib.sha256(dest.read_bytes()).hexdigest(),**proof}))


def overtake_markings(site):
    config=json.loads((TOOLS/"sepang-overtake-lines.json").read_bytes())
    proof={}
    for key,label in (("detectionM","Detection"),("activationM","Activation")):
        station=float(config[key])*site.length/config["lengthM"]
        width=float(np.interp(station,site.s,site.w))
        for a,b in zip(np.linspace(-width,width,17)[:-1],np.linspace(-width,width,17)[1:]):
            quad=[site.point(s,d) for s,d in [(station-.16,a),(station-.16,b),(station+.16,b),(station+.16,a)]]
            for q in quad:q[1]=site.y(q)+.014
            site.quad("Sepang_Overtake_"+label+"_Line",(.92,.66,.035),quad)
        _,t,r=site.frame(station)
        p=site.point(station,-width-2.2)
        p[1]=site.y(p)
        site.box("Sepang_Overtake_"+label+"_Post",(.082,.09,.092),p+[0,.53,0],r,t,[.045,.53,.045])
        site.box("Sepang_Overtake_"+label+"_Sign",(.95,.83,.07),p+[0,1.12,0],r,t,[.26,.22,.024])
        # One bar for detection, two for activation. Both signs face incoming traffic.
        for u in ([0.] if label=="Detection" else [-.08,.08]):
            site.box("Sepang_Overtake_"+label+"_Symbol",(.054,.051,.018),p+[0,1.12+u,0]-t*.025,r,t,[.18,.024,.001])
        proof[label]=station
    return proof


if __name__=="__main__":
    main()
