"""Surface detail and mapped paths for the Sepang venue. All pattern art is procedural."""
import json
import math
import struct
import zlib
from pathlib import Path

import numpy as np
from scipy.ndimage import gaussian_filter
from shapely import LineString, Point, Polygon, union_all
from shapely.prepared import prep

COLORS={"VenueServiceRoad":(.15,.162,.16),"VenueWalk":(.32,.34,.318),"VenueMark":(.74,.79,.75),
        "VenuePole":(.40,.44,.44),"VenueLight":(.76,.82,.79),"VenueDash":(.59,.56,.38),
        "VenueCanopy":(.78,.81,.77),"VenueBack":(.095,.169,.17),"VenuePlant":(.075,.169,.056),
        "VenueBins":(.06,.15,.12)}


def build(scene,road,landmarks_path):
    paths=json.loads(Path(__file__).with_name("sepang-osm-corridors.json").read_bytes())["ways"]
    fac=json.loads(landmarks_path.read_bytes())["features"]
    footprint=union_all([Polygon(a["geometryXZ"]).buffer(.4) for a in fac if "wood" not in a["kind"] and a["kind"]!="gravel"])
    safety=union_all([road.main_asphalt.buffer(7.5),road.pit_envelope.buffer(2.),footprint])
    safe=prep(safety)
    rng=np.random.default_rng(393001)
    made={"paths":0,"lights":0,"shelters":0,"markings":0}
    seen=[]
    def sloping(name,plan,lift):
        for tri in plan:
            tri=np.asarray(tri)
            h=road.ground_at(tri)
            scene.geo(name,np.c_[tri[:,0],h+lift,tri[:,1]],[[0,1,2]])
    def box(scene,mat,c,u,r,l,w,y0,y1):
        p=[c+a*u*l+b*r*w for a,b in [(-1,-1),(-1,1),(1,1),(1,-1)]]
        scene.world_box(mat,[[x,y,z] for y in (y0,y1) for x,z in p])
    for row in paths:
        line=LineString(row["XZ"])
        if line.length<7:continue
        width={"service":2.75,"pedestrian":3.05,"footway":1.05}[row["type"]]
        n=max(3,math.ceil(line.length/4))
        cs=np.asarray([line.interpolate(s).coords[0] for s in np.linspace(0,line.length,n)])
        d=np.gradient(cs,axis=0); d/=np.maximum(.001,np.linalg.norm(d,axis=1,keepdims=True))
        r=d[:,[1,0]]*[-1,1]
        edges=[cs-width*r,cs+width*r]
        for i in range(n-1):
            a,b,c,z=edges[0][i],edges[1][i],edges[1][i+1],edges[0][i+1]
            if safe.intersects(Polygon([a,b,c,z])):continue
            sloping("VenueServiceRoad" if row["type"]=="service" else "VenueWalk",[[a,b,c],[a,c,z]],.075)
            made["paths"]+=1
            if row["type"]=="service" and i%3==1:
                mid=(cs[i]+cs[i+1])*.5
                pts=np.asarray([mid-d[i]*1.1-r[i]*.065,mid+d[i]*1.1-r[i]*.065,
                                mid+d[i]*1.1+r[i]*.065,mid-d[i]*1.1+r[i]*.065])
                sloping("VenueDash",[pts[[0,1,2]],pts[[0,2,3]]],.092)
                made["markings"]+=1
            if i%9!=2:continue
            mid=cs[i]+r[i]*(width+1.05)
            if safe.intersects(Point(mid).buffer(.38)) or any(np.linalg.norm(mid-q)<19 for q in seen):continue
            seen.append(mid)
            y=road.ground_at(mid)[0]
            a=np.array([mid[0],y-.24,mid[1]])
            b=a+[0,5.6,0];end=b+np.r_[-r[i,0]*.89,-.24,-r[i,1]*.89]
            scene.beam("VenuePole",a,b,.052)
            scene.beam("VenuePole",b,end,.035)
            box(scene,"VenueLight",end[[0,2]],d[i],r[i],.12,.27,end[1]-.09,end[1]+.055)
            made["lights"]+=1
            if row["type"]=="pedestrian" and i%18==2:
                c=mid+r[i]*2.25
                if safe.intersects(Point(c).buffer(2.8)):continue
                t=road.ground_at(c)[0]
                box(scene,"VenueBack",c,d[i],r[i],2.22,.99,t-.07,t+.14)
                box(scene,"VenueCanopy",c,d[i],r[i],2.48,1.15,t+2.67,t+2.79)
                for j in (-1,1):
                    for k in (-1,1):
                        post=c+d[i]*j*2.25+r[i]*k*.91
                        box(scene,"VenuePole",post,d[i],r[i],.084,.084,t-.22,t+2.69)
                box(scene,"VenueBack",c+r[i]*.72,d[i],r[i],1.96,.086,t+.42,t+1.11)
                made["shelters"]+=1
    return made


def textures(j,buf):
    rng=np.random.default_rng(848003)
    def chunk(kind,data):
        return struct.pack(">I",len(data))+kind+data+struct.pack(">I",zlib.crc32(kind+data))
    def png(a):
        n=a.shape[0]
        return b"\x89PNG\r\n\x1a\n"+chunk(b"IHDR",struct.pack(">IIBBBBB",n,n,8,0,0,0,0))+chunk(
            b"IDAT",zlib.compress(b"".join(b"\0"+r.tobytes() for r in a),9))+chunk(b"IEND",b"")
    def add(data,extra):
        buf.extend(b"\0"*((-len(buf))%4))
        i=len(j["bufferViews"])
        j["bufferViews"].append(dict(buffer=0,byteOffset=len(buf),byteLength=len(data),**extra))
        buf.extend(data)
        return i
    kind_by_material={
      "Sepang_Asphalt":("asphalt",2.6),"Sepang_PitMergeAsphalt":("asphalt",2.6),"Sepang_PitAsphalt":("asphalt",2.6),
      "Sepang_SharedTerrain":("grass",7.1),"Sepang_GravelFine":("gravel",2.4),
      "Sepang_VenueServiceRoad":("asphalt",3.1),"Sepang_VenueWalk":("gravel",3.9),
    }
    tables={}
    used=set()
    for mesh in j["meshes"]:
        for prim in mesh["primitives"]:
            i=prim["material"]
            m=j["materials"][i]
            spec=kind_by_material.get(m["name"])
            if not spec or i in used:continue
            used.add(i)
            kind,tile=spec
            if kind not in tables:
                n=96
                noise=rng.normal(0,1,(n,n))
                coarse=gaussian_filter(noise,2.1,mode="wrap")
                low=gaussian_filter(noise,7.2,mode="wrap")
                val=(216+(8*noise+33*coarse+45*low)) if kind=="asphalt" else (
                    220+5*noise+59*coarse+68*low if kind=="grass" else 209+11*noise+24*coarse)
                data=png(np.clip(val,146,253).astype("uint8"))
                img=j.setdefault("images",[]);tex=j.setdefault("textures",[])
                img.append(dict(bufferView=add(data,{}),mimeType="image/png"))
                tex.append(dict(source=len(img)-1))
                tables[kind]=len(tex)-1
            a=j["accessors"][prim["attributes"]["POSITION"]]
            v=j["bufferViews"][a["bufferView"]]
            xyz=np.frombuffer(buf,dtype="<f4",offset=v.get("byteOffset",0)+a.get("byteOffset",0),count=a["count"]*3).reshape(-1,3)
            xz=xyz[:,[0,2]].copy()
            del xyz
            lo=xz.min(0);span=np.maximum(.001,xz.max(0)-lo)
            uv=np.round((xz-lo)/span*65535).astype("<u2")
            a_id=len(j["accessors"])
            j["accessors"].append(dict(bufferView=add(uv.tobytes(),dict(target=34962)),componentType=5123,count=len(uv),type="VEC2",normalized=True))
            prim["attributes"]["TEXCOORD_0"]=a_id
            m["pbrMetallicRoughness"]["baseColorTexture"]=dict(index=tables[kind],
                extensions={"KHR_texture_transform":dict(scale=(span/tile).tolist(),offset=((lo/tile)%1).tolist())})
    j.setdefault("extensionsUsed",[]).append("KHR_texture_transform")
    return len(used)
