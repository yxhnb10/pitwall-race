"""Recover the usable Spa pit lane from the licensed track mesh and install start lenses."""
import argparse
import json
import math
from pathlib import Path
import struct

import numpy as np
from scipy.interpolate import CubicSpline
from scipy.spatial import cKDTree
from shapely import LineString, Polygon, get_parts, union_all

HERE=Path(__file__).resolve().parent


def unpack(path):
    data=path.read_bytes()
    n=struct.unpack_from("<I",data,12)[0]
    return json.loads(data[20:20+n]),bytearray(data[28+n:])


def store(path,j,bin):
    j["buffers"][0]["byteLength"]=len(bin)
    a=json.dumps(j,separators=(",",":")).encode()
    a+=b" "*((-len(a))%4)
    bin+=b"\0"*((-len(bin))%4)
    path.write_bytes(struct.pack("<4sIIII",b"glTF",2,28+len(a)+len(bin),len(a),0x4e4f534a)+
                     a+struct.pack("<II",len(bin),0x004e4942)+bin)


def fit_pit(raw,j,bin):
    nodes={v["name"]:(i,v) for i,v in enumerate(j["nodes"])}
    def arr(k,cols):
        a=j["accessors"][k];v=j["bufferViews"][a["bufferView"]]
        typ={5126:"<f4",5125:"<u4",5123:"<u2",5122:"<i2"}[a["componentType"]]
        out=np.ndarray((a["count"],cols),dtype=typ,buffer=bin,offset=v.get("byteOffset",0)+a.get("byteOffset",0),
                       strides=(v.get("byteStride",np.dtype(typ).itemsize*cols),np.dtype(typ).itemsize))
        return out.astype(float)/32767 if a.get("normalized") and a["componentType"]==5122 else out
    def mesh(nm):
        i,node=nodes[nm]
        prim=j["meshes"][node["mesh"]]["primitives"][0]
        v=arr(prim["attributes"]["POSITION"],3)*node.get("scale",[1,1,1])+node.get("translation",[0,0,0])
        parent=next((v for v in j["nodes"] if i in v.get("children",[])),{})
        v+=parent.get("translation",[0,0,0])
        return v[arr(prim["indices"],1).reshape(-1,3)]
    layers=np.concatenate([mesh(k) for k in nodes if k.startswith("PitLane_") or k.startswith("Runoff_00") and "_Pit" in k])
    pits=union_all([Polygon(v[:,[0,2]]).buffer(0) for v in layers])
    triangles=layers[:,:,[0,2]]
    tree=cKDTree(triangles.mean(1))
    def height(p):
        _,i=tree.query(p,k=35)
        t=triangles[i];a=t[:,1]-t[:,0];b=t[:,2]-t[:,0];r=p-t[:,0]
        cross=lambda a,b:a[:,0]*b[:,1]-a[:,1]*b[:,0]
        v=cross(a,b)
        v[np.abs(v)<1.e-8]=np.nan
        u,w=cross(r,b)/v,cross(a,r)/v
        ok=(u>-.0001)&(w>-.0001)&(u+w<1.0001)
        h=layers[i,:,1]
        ys=h[:,0]+u*(h[:,1]-h[:,0])+w*(h[:,2]-h[:,0])
        return float(ys[ok].max()) if np.any(ok) else float(layers[i[0],:,1].mean())
    L=raw["metadata"]["lengthMeters"]
    sample=raw["samples"]
    stations=np.r_[[q["s"] for q in sample],L]
    coords=np.asarray([q["p"] for q in sample])
    spline=CubicSpline(stations,np.vstack([coords,coords[0]]),bc_type="periodic",axis=0)
    from scipy.ndimage import gaussian_filter1d
    u=np.arange(-308.,444.,2.)
    mid=spline(u%L)
    f=spline(u%L,1)[:,[0,2]]
    right=f[:,[1,0]]*[-1,1]
    right/=np.linalg.norm(right,axis=1,keepdims=True)
    route=[]
    offsets=[]
    bays=[]
    for k,(s,c,r) in enumerate(zip(u,mid,right)):
        x=c[[0,2]]
        prefer=np.interp(s,[-308,-281,-222,145,186,240,285,335,392,442],[0.,6.8,10.45,10.45,9.7,8.,8.,8.,7.4,0.])
        proj=pits.intersection(LineString([x+r*4.8,x+r*30]))
        intervals=[]
        for g in get_parts(proj):
            if g.geom_type!="LineString":continue
            off=(np.asarray(g.coords)-x)@r
            if len(off)>1 and abs(off[-1]-off[0])>2.3:intervals.append(sorted([off[0],off[-1]]))
        if intervals and -287<s<408:
            a,b=min(intervals,key=lambda ab:abs(prefer-np.clip(prefer,ab[0]+1.05,ab[1]-1.05)))
            off=float(np.clip(prefer,a+1.05,b-1.05))
            offsets.append(off)
        else:
            offsets.append(float(prefer))
    offsets=gaussian_filter1d(offsets,2.8,mode="nearest")
    for s,c,r,lateral in zip(u,mid,right,offsets):
        p=c[[0,2]]+lateral*r
        blend=np.clip((lateral-4.2)/2.7,0,1)
        if s>401:blend*=np.clip((442-s)/41,0,1)
        route.append([p[0],c[1]*(1-blend)+height(p)*blend,p[1]])
    path=np.asarray(route)
    arc=np.r_[0,np.linalg.norm(np.diff(path[:,[0,2]],axis=0),axis=1).cumsum()]
    for s in np.linspace(-142,105,20):
        c=spline(s%L); d=spline(s%L,1)
        r=np.array([-d[2],d[0]])/math.hypot(d[0],d[2])
        p=c[[0,2]]+r*17.6
        bays.append([p[0],height(p),p[1],math.atan2(d[0],d[2])])
    meters=lambda s:float(np.interp(s,u,arc))
    return dict(v=2,entryS=float((L-288)%L),exitS=419.,widthM=11.,leaveM=meters(-286),rejoinM=meters(426),
                limitKmh=80,limitStartM=meters(-234),limitEndM=meters(188),centerline=np.round(path,5).tolist(),
                boxes=np.round(bays,5).tolist()),pits


def add_node(j,buf,name,verts,faces,color,surface=None):
    def accessor(a,component,kind,target):
        buf.extend(b"\0"*((-len(buf))%4))
        vi=len(j["bufferViews"])
        j["bufferViews"].append(dict(buffer=0,byteOffset=len(buf),byteLength=a.nbytes,target=target))
        buf.extend(a.tobytes())
        i=len(j["accessors"])
        s=dict(bufferView=vi,componentType=component,count=len(a),type=kind)
        if kind=="VEC3":s.update(min=a.min(0).tolist(),max=a.max(0).tolist())
        j["accessors"].append(s)
        return i
    verts=np.asarray(verts,dtype="<f4")
    f=np.asarray(faces,dtype="<u4").reshape(-1,3)
    idx=accessor(f.reshape(-1).astype("<u2" if len(verts)<65536 else "<u4"),5123 if len(verts)<65536 else 5125,"SCALAR",34963)
    p=accessor(verts,5126,"VEC3",34962)
    materials=j.setdefault("materials",[])
    mi=len(materials)
    materials.append(dict(name=name,doubleSided=True,pbrMetallicRoughness=dict(baseColorFactor=[*color,1],roughnessFactor=.72,metallicFactor=0)))
    k=len(j["meshes"])
    j["meshes"].append(dict(primitives=[dict(attributes=dict(POSITION=p),indices=idx,material=mi)]))
    v=dict(name=name,mesh=k)
    if surface:v["extras"]={"surface":surface,"hidden":True}
    if surface:j["scenes"][0]["nodes"].append(len(j["nodes"]))
    else:
        root=next(v for v in j["nodes"] if v.get("name")=="Track_Model")
        root["children"].append(len(j["nodes"]))
    j["nodes"].append(v)


def attach_lenses(j,buf):
    # The existing gantry face has two rows of 16-triangle lens discs in each of five columns.
    n=next((v for v in j["nodes"] if v.get("name")=="Sepang_StartRedGlass"),None)
    assert n
    prim=j["meshes"][n["mesh"]]["primitives"][0]
    a=j["accessors"][prim["attributes"]["POSITION"]]
    bv=j["bufferViews"][a["bufferView"]]
    assert bv["buffer"]==0 and not bv.get("extensions") and a["componentType"]==5126
    positions=np.frombuffer(buf,dtype="<f4",count=a["count"]*3,offset=bv.get("byteOffset",0)+a.get("byteOffset",0)).reshape(-1,3).copy()
    assert len(positions)==5*2*16*3
    for i,c in enumerate(np.array_split(positions,5),1):
        add_node(j,buf,f"AC_SEMAPHORE_RED0{i}",c,np.arange(len(c)).reshape(-1,3),(.055,.012,.012))
    n.setdefault("extras",{})["hidden"]=True


def cockpit_repeater(j,buf,raw):
    # The main gantry is close enough to the pole to be above a cockpit camera.
    # Place a downstream repeater at the left edge, aligned with the same start circuit.
    tr=np.asarray(next(n for n in j["nodes"] if n["name"]=="Track_Model").get("translation",[0,0,0]))
    s=min(raw["samples"],key=lambda q:abs(q["s"]-43.))
    p=np.asarray(s["p"])-tr
    t=np.asarray([s["t"][0],0,s["t"][2]])
    t/=np.linalg.norm(t)
    r=np.array([-t[2],0,t[0]])
    up=np.array([0,1.,0])
    p-=r*(s["w"]*.5+1.42)
    def frame(name,center,x,y,depth,rgb):
        verts=[center+a*r*x/2+b*up*y/2+c*t*depth/2
               for c in (-1,1) for b in (-1,1) for a in (-1,1)]
        faces=[[0,1,2],[1,3,2],[4,6,5],[5,6,7],[0,4,1],[1,4,5],
               [2,3,6],[3,7,6],[0,2,4],[2,6,4],[1,5,3],[3,5,7]]
        add_node(j,buf,name,verts,faces,rgb)
    frame("PITWALL_START_REPEATER_MAST",p+up*1.63,.15,3.7,.16,(.31,.33,.34))
    frame("PITWALL_START_REPEATER_HOUSING",p+up*3.38,1.94,.82,.22,(.034,.039,.041))
    for i in range(5):
        vertices=[]; faces=[]
        for h in (3.22,3.54):
            center=p+up*h+r*((i-2)*.36)-t*.112
            n=len(vertices)
            vertices+=[center]+[center+.13*(math.cos(a)*r+math.sin(a)*up) for a in np.arange(16)*math.tau/16]
            faces += [[n,n+a+1,n+(a+1)%16+1] for a in range(16)]
        add_node(j,buf,f"PITWALL_START_REPEATER_RED0{i+1}",vertices,faces,(.055,.012,.012))
        j["nodes"][-1]["extras"]={"name":f"AC_SEMAPHORE_RED0{i+1}"}


def pit_signals(j,buf,pit):
    tr=np.asarray(next(n for n in j["nodes"] if n["name"]=="Track_Model").get("translation",[0,0,0]))
    path=np.asarray(pit["centerline"])-tr
    arc=np.r_[0,np.linalg.norm(np.diff(path[:,[0,2]],axis=0),axis=1).cumsum()]
    for name,m in [("ENTRY",pit["limitStartM"]),("EXIT",pit["limitEndM"])]:
        i=max(1,min(len(path)-2,int(np.argmin(abs(arc-m)))))
        v=path[i+1]-path[i-1];v[1]=0;v/=np.linalg.norm(v)
        r=np.array([-v[2],0,v[0]])
        x=path[i]+r*(pit["widthM"]*.5+.8)
        y=np.array([0,1.,0])
        def quad(center,width,height,mat,color):
            a,b=r*width/2,y*height/2
            add_node(j,buf,mat,[center-a-b,center+a-b,center+a+b,center-a+b],[[0,1,2],[0,2,3]],color)
        quad(x+y*1.46,.13,2.9,"PITWALL_PIT_"+name+"_POST",(.27,.29,.27))
        quad(x+y*2.52,1.03,.55,"PITWALL_PIT_"+name+"_SIGN",(.03,.055,.062))
        words="IN" if name=="ENTRY" else "OUT"
        glyph={"I":("111","010","010","010","111"),"N":("1001","1101","1011","1001","1001"),
               "O":("111","101","101","101","111"),"U":("101","101","101","101","111"),"T":("111","010","010","010","010")}
        cells=[];f=[];p=(sum(len(glyph[c][0])+1 for c in words)-1)*.5
        for c in words:
            g=glyph[c]
            for row,word in enumerate(g):
                for col,b in enumerate(word):
                    if b!="1":continue
                    center=x+y*(2.66-row*.069)+r*((col-p)*.070)-v*.008
                    a,b=r*.036,y*.036;i=len(cells)
                    cells.extend([center-a-b,center+a-b,center+a+b,center-a+b])
                    f.extend([[i,i+1,i+2],[i,i+2,i+3]])
            p-=len(g[0])+1
        add_node(j,buf,"PITWALL_PIT_"+name+"_INSCRIPTION",cells,f,(.92,.94,.88))
        if name=="EXIT":
            q=x+y*3.04-v*.013
            pts=[q]+[q+.14*(r*math.cos(a)+y*math.sin(a)) for a in np.arange(16)*math.tau/16]
            add_node(j,buf,"PITWALL_PIT_EXIT_LAMP",pts,[[0,a+1,(a+1)%16+1] for a in range(16)],(.16,.015,.001))


def install_spa(input_glb,decoded,track,out):
    raw=json.loads(track.read_bytes())
    j,b=unpack(input_glb);dj,db=unpack(decoded)
    raw["pitLane"],shape=fit_pit(raw,dj,db)
    raw["metadata"]["pitboxes"]=20
    p=np.asarray(raw["pitLane"]["centerline"])
    deck=np.asarray(json.loads((HERE/"spa-pit-deck-samples.json").read_bytes()),dtype=float)
    assert deck.shape==p.shape and np.count_nonzero(~np.isfinite(deck[:,1]))<=1
    for i in range(3):
        ok=np.isfinite(deck[:,i])
        deck[:,i]=np.interp(np.arange(len(p)),np.flatnonzero(ok),deck[ok,i])
    p[:,1]=deck[:,1]
    raw["pitLane"]["centerline"]=np.round(p,5).tolist()
    m=np.cumsum(np.r_[0,np.linalg.norm(np.diff(p[:,[0,2]],axis=0),axis=1)])
    strips=[]; faces=[]
    sec=np.gradient(p,axis=0)
    normals=sec[:,[2,1,0]]*[-1,0,1]
    normals/=np.maximum(.001,np.linalg.norm(normals,axis=1,keepdims=True))
    strip_points=p[:,None,:]+normals[:,None,:]*np.asarray([-2.45,0,2.45])[None,:,None]
    strip_points[:,:,1]=deck+.024
    for k in range(len(p)-1):
        if m[k]<raw["pitLane"]["leaveM"] or m[k+1]>raw["pitLane"]["rejoinM"]:continue
        for side in (0,1):
            pos=[strip_points[k,side],strip_points[k,side+1],strip_points[k+1,side+1],strip_points[k+1,side]]
            i=len(strips);strips.extend(pos);faces.extend([[i,i+1,i+2],[i,i+2,i+3]])
    add_node(j,b,"Track_Surface_Pitlane_Official",strips,faces,(.13,.13,.14),"pitlane")
    attach_lenses(j,b)
    cockpit_repeater(j,b,raw)
    pit_signals(j,b,raw["pitLane"])
    out.mkdir(parents=True,exist_ok=True)
    store(out/"spa_francorchamps_practice.glb",j,b)
    (out/"track_data.json").write_text(json.dumps(raw,separators=(",",":")),encoding="utf8")
    print(json.dumps({k:v for k,v in raw["pitLane"].items() if k not in ("centerline","boxes")}))


if __name__=="__main__":
    cli=argparse.ArgumentParser()
    for k in ("mesh","decoded","track","out"):
        cli.add_argument("--"+k,required=True,type=Path)
    a=cli.parse_args()
    install_spa(a.mesh,a.decoded,a.track,a.out)
