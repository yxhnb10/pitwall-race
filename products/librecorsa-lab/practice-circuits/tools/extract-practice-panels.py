"""Recover each installed LED face's world pose from the published practice models."""
import json
import math
from pathlib import Path
import re
import struct

here=Path(__file__).resolve().parent
text=(here/"build-trackside.py").read_text(encoding="utf-8")
result={}
for ident,key in [("sepang_practice","LIGHTS"),("spa_francorchamps_practice","SPA_LIGHTS")]:
    import ast
    stations=ast.literal_eval(re.search(r"^"+key+r" = (\[[^\]]+\])",text,re.M)[1])
    p=here.parent/ident/(ident+".glb")
    b=p.read_bytes()
    n=struct.unpack_from("<I",b,12)[0]
    doc=json.loads(b[20:20+n])
    start=28+n
    root=next(x for x in doc["nodes"] if x["name"]=="Track_Model")
    pixels=next(doc["nodes"][i] for i in root["children"] if doc["nodes"][i]["name"]=="Sepang_LightPixels")
    a=doc["accessors"][doc["meshes"][pixels["mesh"]]["primitives"][0]["attributes"]["POSITION"]]
    v=doc["bufferViews"][a["bufferView"]]
    t=root.get("translation",[0.,0.,0.])
    assert a["count"]==len(stations)*14*10*4 and a["componentType"]==5126
    vertices=list(struct.iter_unpack("<fff",b[start+v.get("byteOffset",0):start+v.get("byteOffset",0)+v["byteLength"]]))
    result[ident]=[]
    for i,(s,_) in enumerate(stations):
        body=vertices[i*560:(i+1)*560]
        center=[(min(p[k] for p in body)+max(p[k] for p in body))*.5+t[k] for k in range(3)]
        dx,dz=(body[52][k]-body[0][k] for k in (0,2))
        angle=math.atan2(-dz,dx)
        center[0]+=.003*math.sin(angle)
        center[2]+=.003*math.cos(angle)
        result[ident].append([s,*[round(v,5) for v in center],round(angle,7)])
print(json.dumps(result,indent=2))
