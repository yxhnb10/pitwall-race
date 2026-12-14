"""Refine the uncompressed PITWALL Sepang model. No network inputs or physics edits."""
from pathlib import Path
from io import BytesIO
from importlib.util import spec_from_file_location, module_from_spec
import math
import json
import sys
import numpy as np
from PIL import Image, ImageDraw

spec = spec_from_file_location("scenery", Path(__file__).with_name("build-sepang-scenery.py"))
scenery = module_from_spec(spec)
spec.loader.exec_module(scenery)


class Model:
    def __init__(self, path):
        self.doc, data = scenery.unpack(path)
        self.data = bytearray(data)
        self.nodes = {n["name"]: n for n in self.doc["nodes"]}
        if "Sepang_BayDetail" in self.nodes or "EXT_meshopt_compression" in self.doc.get("extensionsUsed", []):
            raise ValueError("Use the original uncompressed model before the detail pass")

    def prim(self, name):
        node = self.nodes["Sepang_"+name]
        return self.doc["meshes"][node["mesh"]]["primitives"][0]

    def array(self, index):
        acc = self.doc["accessors"][index]
        view = self.doc["bufferViews"][acc["bufferView"]]
        assert "byteStride" not in view
        n = {"VEC3":3, "SCALAR":1}[acc["type"]]
        t = {5126:"<f4", 5123:"<u2", 5125:"<u4"}[acc["componentType"]]
        offset = view.get("byteOffset",0) + acc.get("byteOffset",0)
        return np.frombuffer(self.data,t,acc["count"]*n,offset).reshape(-1,n).copy()

    def points(self, name):
        return self.array(self.prim(name)["attributes"]["POSITION"])

    def overwrite(self, index, values):
        acc = self.doc["accessors"][index]
        old = self.array(index)
        assert values.shape == old.shape
        view = self.doc["bufferViews"][acc["bufferView"]]
        start = view.get("byteOffset",0) + acc.get("byteOffset",0)
        values = values.astype(old.dtype)
        self.data[start:start+old.nbytes] = values.tobytes()
        if "min" in acc:
            acc.update(min=values.min(0).tolist(), max=values.max(0).tolist())

    def filter_faces(self, name, keep):
        acc = self.doc["accessors"][self.prim(name)["indices"]]
        ix = self.array(self.prim(name)["indices"]).reshape(len(keep),-1)[keep].flatten()
        view = self.doc["bufferViews"][acc["bufferView"]]
        start = view.get("byteOffset",0)+acc.get("byteOffset",0)
        self.data[start:start+ix.nbytes] = ix.tobytes()
        acc["count"] = len(ix)
        if "min" in acc:
            acc.update(min=[int(ix.min())],max=[int(ix.max())])

    def append(self, data, **extra):
        self.data.extend(bytes(-len(self.data)%4))
        self.doc["bufferViews"].append(dict(buffer=0,byteOffset=len(self.data),byteLength=len(data),**extra))
        self.data.extend(data)
        return len(self.doc["bufferViews"])-1

    def texture(self, image):
        stream = BytesIO()
        image.save(stream,format="PNG",compress_level=9)
        self.doc["images"].append(dict(bufferView=self.append(stream.getvalue()), mimeType="image/png"))
        self.doc["textures"].append(dict(source=len(self.doc["images"])-1))
        return len(self.doc["textures"])-1

    def wrap(self, name, uv, texture, tint=(1,1,1), mask=False):
        prim = self.prim(name)
        mat = self.doc["materials"][prim["material"]]
        coords = np.asarray(uv,dtype="<f4").reshape(-1,2)
        assert len(coords)==len(self.points(name))
        view = self.append(coords.tobytes(),target=34962)
        prim["attributes"]["TEXCOORD_0"] = len(self.doc["accessors"])
        self.doc["accessors"].append(dict(bufferView=view,componentType=5126,count=len(coords),type="VEC2"))
        mat["pbrMetallicRoughness"].update(baseColorFactor=[*tint,1],baseColorTexture=dict(index=texture))
        if mask:
            mat.update(alphaMode="MASK",alphaCutoff=.36,doubleSided=True)


def palm_art():
    """An upright spray with alternating, separately shaded leaflets and a drooping lower skirt."""
    im=Image.new("RGBA",(512,512),(62,105,45,0))
    d=ImageDraw.Draw(im)
    rng=np.random.default_rng(882)
    for i,(x,y,bow,width) in enumerate([(268,491,92,33),(444,459,174,53),(504,349,192,55),
                                         (463,176,90,54),(324,94,40,50),(187,27,16,33),(370,277,110,48)]):
        def pos(t):
            return np.array([15+(x-15)*t,238+(y-238)*t-4*bow*t*(1-t)])
        for side in (-1,1):
            for a in np.linspace(.02,.97,39):
                t=a+rng.uniform(-.008,.008)
                p=pos(t)
                tangent=pos(t+.001)-p
                tangent/=np.linalg.norm(tangent)
                across=np.array([-tangent[1],tangent[0]])*side
                size=width*(math.sin(t*math.pi)**.57)*rng.uniform(.76,1.23)
                tip=p+size*(across+tangent*.85+[0,.34])
                mid=.55*p+.45*tip+[0,-3]
                color=np.array([87,132,53])*(.64+.45*t+.13*side+rng.uniform(-.13,.14))
                if i==0:color*=np.array([1.16,.78,.75])
                d.polygon([tuple(v) for v in (p,mid,tip,mid+tangent*7,p+tangent*10)],tuple(color.astype(int)))
        d.line([tuple(pos(t)) for t in np.linspace(0,1,44)],(113,138,55),4)
    return im


def palms(model):
    # Exclude trees intersecting the roof spans or the tower. Preserve the trunk anchors elsewhere.
    bark=model.points("PalmBark").reshape(-1,24,3)
    centers=bark[:,4:8].mean(1)
    keep=np.ones(len(centers),bool)
    tower=model.points("Tower_Petal")[:384].mean(0)
    keep &= np.linalg.norm((centers-tower)[:,[0,2]],axis=1)>20
    for slab in model.points("Footing").reshape(-1,24,3):
        footprint=slab[:4][:,[0,2]]
        axes=footprint[1:3]-footprint[:2]
        span=np.linalg.norm(axes,axis=1)
        xy=centers[:,[0,2]]-footprint.mean(0)
        keep &= np.any(abs(xy@(axes/span[:,None]).T)>span/2+3.1,axis=1)
    model.filter_faces("PalmBark",keep)
    tex=model.texture(palm_art())
    rng=np.random.default_rng(211)
    for name,k,tint in [("PalmLeaf",4,(.64,.75,.57)),("PalmLight",3,(.98,.97,.83))]:
        p=model.points(name).reshape(-1,4,3).astype(float)
        assert len(p)==len(bark)*k
        hub=p[:,0].copy()
        assert np.max(np.linalg.norm(hub-centers.repeat(k,0),axis=1))<.01
        out=p[:,2]-hub
        out[:,1]=0
        side=out[:,[2,1,0]]*[-1,0,1]
        h=np.linalg.norm(out,axis=1)[:,None]
        vertical=h*np.array([0,1,0])+side*rng.uniform(-.29,.29,(len(p),1))
        hub+=vertical*rng.uniform(-.12,.19,(len(p),1))
        inner=hub-out*.10
        outer=hub+out*rng.uniform(1,1.37,(len(p),1))
        leaves=np.stack([inner+vertical*.86,outer+vertical*.86,outer-vertical*.86,inner-vertical*.86],axis=1)
        normals=np.cross(out,-vertical)
        normals/=np.linalg.norm(normals,axis=1)[:,None]
        att=model.prim(name)["attributes"]
        model.overwrite(att["POSITION"],leaves.reshape(-1,3))
        model.overwrite(att["NORMAL"],normals.repeat(4,0))
        model.filter_faces(name,keep)
        model.wrap(name,[[0,0],[1,0],[1,1],[0,1]]*len(p),tex,tint,True)
    print("palms retained",int(keep.sum()),"excluded",int((~keep).sum()))


def facade_art():
    """Four glazed rooms, shaded roller shutters and garage number signs in one atlas."""
    im=Image.new("RGB",(1024,1024),(33,42,45))
    d=ImageDraw.Draw(im)
    rng=np.random.default_rng(1415)
    for row in range(4):
        y=row*128
        for i in range(8):
            x=128*i
            tint=rng.uniform(.72,1.09)
            for line in range(128):
                a=line/128
                rgb=np.array([74,125,147])*(.43+.71*math.sin(a*2.84)) if a<.68 else np.array([34,62,74])*(1.1-a*.4)
                d.line((x,y+line,x+127,y+line),tuple((rgb*tint).astype(int)))
            d.polygon([(x+20,y+8),(x+100,y+8),(x+52,y+85),(x+4,y+85)],(57,90,102))
            d.line((x+1,y+80,x+127,y+80),(102,132,142),2)
            for z in (0,124):d.rectangle((x+z,y,x+z+3,y+127),(25,42,50))
            d.line((x+5,y,x+5,y+127),(156,166,166),2)
            d.line((x,y+12,x+127,y+12),(23,39,47),5)
            if rng.random()<.56:d.line((x+30,y+29,x+92,y+29),(175,197,193),2)
            d.rectangle((x,y+109,x+127,y+127),(23,39,44))
    for i in range(4):
        x=256*i
        for k in range(256):
            shade=int((48+62*(k/255)**.6)*(0.83+.17*(i%2))) if i<3 else 26
            d.line((x,k+512,x+255,k+512),(shade-4,shade,shade+4))
        for k in range(512,765,7):
            d.line((x,k,x+255,k),(33,38,41),1)
        for k in (x+2,x+250,x+126):d.rectangle((k,512,k+4,767),(22,29,32))
        d.rectangle((x+5,612,x+249,637),(12,20,27))
        for k in range(x+14,x+232,30):
            d.rectangle((k,615,k+23,633),(55,86,97))
        d.rectangle((x+4,748,x+251,766),(21,27,29))
    for i in range(33):
        x=92*(i%11);y=768+(i//11)*82
        d.rectangle((x,y,x+91,y+81),(8,33,44))
        d.rectangle((x+2,y+72,x+89,y+78),(2,181,157))
        for n,char in enumerate(f"{i+1:02}"):
            u=x+14+n*37
            lines=[(0,0,25,0),(25,0,25,23),(25,23,25,46),(0,46,25,46),
                   (0,23,0,46),(0,0,0,23),(0,23,25,23)]
            for j in ["012345","12","01643","01623","5612","05623","056234","012","0123456","015623"][int(char)]:
                a,b,c,e=lines[int(j)]
                d.line((u+a,y+12+b,u+c,y+12+e),(243,248,247),6)
    return im



def fans_art():
    # A whole row in a single strip, shaded at the knees and under the peaks of caps.
    import random
    rng=random.Random(317)
    atlas=Image.new("RGBA",(2048,1024),(60,82,85,0))
    d=ImageDraw.Draw(atlas)
    shirts=[(217,222,209),(26,55,85),(20,65,97),(32,35,44),(22,152,142),
            (198,43,36),(211,194,171),(209,99,25),(239,178,31),(220,216,211)]
    for row in range(8):
        for i in range(32):
            if rng.random()<.12+.055*row:
                continue
            cx=32+64*i+rng.randrange(-6,6)
            y=row*128+rng.randint(11,31)
            w=rng.randint(14,21)
            shirt=rng.choice(shirts)
            shadow=tuple(int(c*.62) for c in shirt)
            skin=rng.choice([(205,144,104),(154,92,56),(220,168,123),(173,113,73)])
            bottom=row*128+123
            d.rounded_rectangle((cx-w,y+23,cx+w,y+77),9,shadow)
            d.rounded_rectangle((cx-w+4,y+24,cx+w-1,y+68),6,shirt)
            for side in (-1,1):
                x=cx+side*10
                d.line((x,y+71,x+side*3,bottom-8),(31,43,56),12)
                d.line((x-4,bottom-6,x+4,bottom-6),(172,177,174),6)
                d.line((cx+side*(w-2),y+44,x,y+64),skin,6)
            d.ellipse((cx-10,y+1,cx+10,y+27),skin)
            cap=rng.choice([rng.choice(shirts),(45,33,24),(24,23,25)])
            d.pieslice((cx-11,y-1,cx+11,y+19),180,360,cap)
            if rng.random()<.5:
                d.line((cx-10,y+9,cx+13,y+9),cap,4)
            if rng.random()<.4:
                d.line((cx-8,y+14,cx+8,y+14),(35,30,26),4)
    return atlas


def stands(model,scene):
    # Replace box spectators at the original 46 x 14 tier anchors.
    parent=model.nodes["Track_Model"]
    old=[i for i,n in enumerate(model.doc["nodes"]) if n["name"].startswith("Sepang_Crowd_")]
    assert len(old)==6 and set(old)<=set(parent["children"])
    parent["children"]=[i for i in parent["children"] if i not in old]
    for i in old:
        del model.doc["nodes"][i]["mesh"]
    scenery.BITS["GrandstandFans"]=(.8,.8,.8)
    rng=np.random.default_rng(119)
    uv=[]
    up=np.array([0,1,0])
    for block in model.points("Stair").reshape(46,14,24,3):
        for k,tier in enumerate(block):
            left=tier[4]*.57+tier[5]*.43
            right=tier[7]*.57+tier[6]*.43
            a=left*.974+right*.026
            b=right*.974+left*.026
            scene.quad("GrandstandFans",[a,b,b+up*1.48,a+up*1.48])
            u=rng.integers(0,32)/32
            v=rng.integers(0,8)/8
            uv.extend([(u,v+.124),(u+1,v+.124),(u+1,v+.001),(u,v+.001)])
        # Two continuous guard rails and raked intermediate posts at the front of each bay.
        a,b=block[0,4],block[0,7]
        for h in (.48,1.01):
            scene.beam("RoofBrace",a+up*h,b+up*h,.032)
        for x in np.linspace(.01,.99,7):
            p=a+x*(b-a)
            scene.beam("RoofBrace",p,p+up*1.02,.035)
    return uv





def architecture(model, raw):
    scene=scenery.Scene(raw)
    scenery.BITS.update(BayDetail=(1,1,1), BayFrame=(.33,.38,.40), BayShadow=(.047,.07,.079),
                        BayEdge=(.018,.38,.32), RoofBrace=(.28,.32,.33))
    atlas=model.texture(facade_art())
    uv=[]
    def panel(points,x,y,w,h):
        scene.quad("BayDetail",points)
        uv.extend([(x+2,y+h-2),(x+w-2,y+h-2),(x+w-2,y+2),(x+2,y+2)])
    # The old wall is the last 33 box objects in the shared concrete mesh. Never touch the tower.
    concrete=model.points("Concrete")
    old=concrete[-33*24:].reshape(33,24,3)
    assert np.allclose(np.linalg.norm(old[:,0]-old[:,3],axis=1),8,atol=.15)
    ix=model.array(model.prim("Concrete")["indices"]).reshape(-1,3)
    model.filter_faces("Concrete",np.max(ix,axis=1)<len(concrete)-33*24)
    # Garage fronts face the racing surface. Their lateral position follows the existing upper floor.
    boxes=np.array(raw["pitLane"]["boxes"])[:,:3]
    assert len(boxes)==33
    start=scene.p[0]
    forward=scene.t[0].copy()
    forward[1]=0
    forward/=np.linalg.norm(forward)
    right=np.array([-forward[2],0,forward[0]])
    centers=(boxes-start)@forward
    borders=np.r_[centers[0]-5.2,(centers[1:]+centers[:-1])/2,centers[-1]+5.2]
    assert np.all(np.diff(borders)>9)
    assert np.all((boxes-start)@right < 24)
    def pt(s,d,h):
        point=start+forward*s+right*d
        point[1]=np.interp(s%scene.L,scene.s,scene.p[:,1])+h
        return point
    def slab(mat,a,b,d,e,y,z):
        scene.world_box(mat,[pt(s,f,h) for h in (y,z) for s,f in [(a,d),(a,e),(b,e),(b,d)]])
    def face(a,b,d,h,k):
        return [pt(s,d,y) for s,y in [(a,h),(b,h),(b,k),(a,k)]]
    # Retain an enclosed shell behind the recessed service doors.
    walls=model.points("Pit_Inside").reshape(33,24,3)
    for i,s in enumerate(centers):
        a,b=borders[i:i+2]
        # The original boxes have 6 faces with duplicated corners. Refit their back volumes.
        for q in walls[i]:
            u=(q-start)@forward
            d=(q-start)@right
            q[:]=pt(a if u<(-249+i*8) else b,30.3 if d<34 else 38.4,
                    3.22 if q[1]>scene.at(u,0,1.6)[1] else -.24)
        slab("BayFrame",a,a+.42,26.9,30.1,-.48,3.56)
        slab("BayShadow",a+.42,b,27.26,30.08,2.88,3.48)
        slab("BayFrame",a,b,26.8,27.32,3.01,3.49)
        slab("BayEdge",a,b,26.76,26.81,3.18,3.37)
        slab("BayShadow",a+.42,b,27.2,29.54,-.31,.015)
        slab("BayShadow",s+.5,s+.74,27.62,29.7,-.38,3.05)
        for k,(lo,hi) in enumerate([(a+.42,s+.50),(s+.74,b)]):
            panel(face(lo,hi,29.45,-.25,3.02),256*((i*3+k)%4),512,256,256)
            slab("BayFrame",lo+.12,hi-.12,27.35,27.43,2.76,2.93)
        # One board on the header and one projecting blade readable along the pit lane.
        x,y=92*(i%11),768+82*(i//11)
        panel(face(s+.69,s-.69,26.61,2.31,3.4),x,y,92,82)
        bracket=a+.21
        slab("BayShadow",bracket-.04,bracket+.04,25.73,27.21,2.2,3.2)
        for direction in (-1,1):
            d1,d2=(25.76,26.91) if direction<0 else (26.91,25.76)
            panel([pt(bracket+.047*direction,d,h) for d,h in
                   [(d1,2.21),(d2,2.21),(d2,3.19),(d1,3.19)]],x,y,92,82)
        for t in (a+.58,b-.23):
            slab("BayFrame",t,t+.09,26.68,27.06,3.49,6.65)
            scene.beam("BayFrame",pt(t,27.06,5.86),pt(t,24.46,6.66),.069)
        slab("BayShadow",a,b,24.39,24.5,6.68,6.82)
    model.overwrite(model.prim("Pit_Inside")["attributes"]["POSITION"],walls.reshape(-1,3))
    # Glass UVs on side faces; consistent pane widths even on the two end sections.
    glass=model.points("Pit_Glass").reshape(-1,4,3)
    window_uv=[]
    for i,q in enumerate(glass):
        if i%6<2:
            window_uv.extend([(0,.006)]*4)
        else:
            n=max(1,round(np.linalg.norm(q[0]-q[1])/1.6))
            u=((i//6)*3%8)/8
            y=(i//6%4)*.125
            window_uv.extend([(u,y+.123),(u+n/8,y+.123),(u+n/8,y+.002),(u,y+.002)])
    model.wrap("Pit_Glass",window_uv,atlas)
    # Tension members below each scallop plus a front lip. Read the curved membrane itself.
    for mat in ("Membrane","Membrane_Light"):
        for bay in model.points(mat).reshape(-1,12,7,4,3):
            for edge in bay[:,-1]:
                scene.beam("RoofBrace",edge[1],edge[2],.105)
            for k in (1,5,9):
                a=bay[k,-1,1]
                b=bay[k,0,0]
                c=bay[k,4,0]-[0,2.35,0]
                scene.beam("RoofBrace",a,c,.086)
                scene.beam("RoofBrace",b,c,.086)
                for end in (bay[k,4,0],bay[k+1,4,0]):
                    scene.beam("RoofBrace",c,end,.05)
    crowd_uv=stands(model,scene)
    scenery.model(model.doc,model.data,scene)
    model.nodes.update({n["name"]:n for n in model.doc["nodes"] if n["name"].startswith("Sepang_")})
    model.wrap("BayDetail",np.array(uv)/1024,atlas)
    model.wrap("GrandstandFans",crowd_uv,model.texture(fans_art()),mask=True)
    model.nodes["Sepang_GrandstandFans"]["extras"]["castShadow"]=False
    print("garage centers",len(centers),"minimum lateral clearance",round(25.73-max((boxes-start)@right),2))


def main(source,dest):
    assert source.resolve()!=dest.resolve()
    base=Model(source)
    raw=json.loads(source.with_name("track_data.json").read_bytes())
    palms(base)
    architecture(base,raw)
    scenery.write(dest,base.doc,base.data)
    result=Model.__new__(Model)
    result.doc,result.data=scenery.unpack(dest)
    original=Model(source)
    # All pre-existing geometry outside the explicitly targeted display meshes must stay byte identical.
    checked=0
    for name,node in original.nodes.items():
        if "mesh" not in node or name in {"Sepang_PalmLeaf","Sepang_PalmBark","Sepang_PalmLight",
                                          "Sepang_Pit_Inside","Sepang_Concrete"}:
            continue
        for prim in original.doc["meshes"][node["mesh"]]["primitives"]:
            for key in [prim["indices"],*prim["attributes"].values()]:
                idx=original.doc["accessors"][key]["bufferView"]
                view=original.doc["bufferViews"][idx]
                start=view.get("byteOffset",0)
                end=start+view["byteLength"]
                assert view==result.doc["bufferViews"][idx]
                assert original.data[start:end]==result.data[start:end],name
        checked+=1
    print("verified existing meshes",checked,"bytes",dest.stat().st_size)


if __name__=="__main__":
    main(*map(Path,sys.argv[1:]))


