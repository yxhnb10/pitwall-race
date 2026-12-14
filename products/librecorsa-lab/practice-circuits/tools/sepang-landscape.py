"""Build original Sepang landmarks and planted areas around the racing surface."""
import json
import math

import numpy as np
from scipy.interpolate import LinearNDInterpolator
from shapely import Point, Polygon, box, constrained_delaunay_triangles, get_parts, union_all
from shapely.prepared import prep

COLORS = {
    "GravelFine":(.38,.30,.205),
    "ServiceSlab":(.195,.201,.192), "CarPark":(.13,.141,.138), "WhitePaving":(.82,.84,.80),
    "PaddockWall":(.58,.598,.581), "PaddockRoof":(.49,.54,.51), "PaddockGlass":(.053,.122,.133),
    "MedicalSign":(.61,.048,.055), "CanopyWhite":(.76,.81,.795), "CanopyBeam":(.28,.335,.339),
    "CanopyTeal":(.026,.28,.278), "SupportShutter":(.29,.35,.354),
    "ForestDark":(.041,.113,.043), "ForestMid":(.073,.171,.048), "ForestLight":(.105,.223,.068),
    "ForestTrunk":(.21,.136,.069), "ParkingSilver":(.42,.49,.51), "ParkingBlue":(.049,.16,.32),
    "ParkingWhite":(.68,.69,.67), "ParkingRed":(.48,.057,.039), "ParkingGlass":(.031,.066,.076),
}


def read_terrain(doc, blob):
    node=next(n for n in doc["nodes"] if n["name"]=="Sepang_Terrain")
    attr=doc["meshes"][node["mesh"]]["primitives"][0]["attributes"]["POSITION"]
    def read(i,dtype,cols):
        acc=doc["accessors"][i]
        off=doc["bufferViews"][acc["bufferView"]].get("byteOffset",0)+acc.get("byteOffset",0)
        return np.frombuffer(blob,dtype=dtype,count=acc["count"]*cols,offset=off)
    v=read(attr,"<f4",3).reshape(-1,3)
    i=doc["meshes"][node["mesh"]]["primitives"][0]["indices"]
    faces=read(i,"<u2" if doc["accessors"][i]["componentType"]==5123 else "<u4",1).reshape(-1,3)
    return LinearNDInterpolator(v[:,[0,2]],v[:,1]),v[faces]


def build(scene, road, base_terrain, path):
    terrain, terrain_triangles=base_terrain
    features=json.loads(path.read_text(encoding="utf8"))["features"]
    rng=np.random.default_rng(20261208)
    protected=union_all([road.main_asphalt.buffer(1.70),road.pit_envelope.buffer(.4)])
    floor_triangles=np.concatenate([terrain_triangles]+[
        np.asarray(scene.parts[k][0])[np.asarray(scene.parts[k][1])] for k in ("RunoffL","RunoffR","GrassL","GrassR")
    ])
    bounds=floor_triangles[:,:,[0,2]]
    min_floor,max_floor=bounds.min(1),bounds.max(1)
    def gravel(poly):
        if poly.is_empty:return
        x0,z0,x1,z1=poly.bounds
        hits=((max_floor>=[x0,z0]).all(1)&(min_floor<=[x1,z1]).all(1))
        area=prep(poly)
        for tri in floor_triangles[hits]:
            xz=tri[:,[0,2]]
            candidate=Polygon(xz)
            if candidate.area<1e-8 or not area.intersects(candidate):continue
            if area.covers(candidate):
                scene.geo("GravelFine",tri+[0,.038,0],[[0,1,2]])
                continue
            plane=np.linalg.solve(np.c_[xz,np.ones(3)],tri[:,1])
            for piece in get_parts(constrained_delaunay_triangles(candidate.intersection(poly))):
                x=np.asarray(piece.exterior.coords)[:3]
                if piece.exterior.is_ccw!=candidate.exterior.is_ccw:
                    x=x[::-1]
                scene.geo("GravelFine",np.c_[x[:,0],np.c_[x,np.ones(3)]@plane+.038,x[:,1]],[[0,1,2]])
    def surface(p):
        return road.ground_at(p)
    def drape(poly, materials, step=12., lift=.09):
        if poly.is_empty:return
        x0,z0,x1,z1=poly.bounds
        pts,staged=[],[]
        for x in np.arange(x0,x1,step):
            for z in np.arange(z0,z1,step):
                piece=poly.intersection(box(x,z,x+step,z+step))
                for tri in get_parts(constrained_delaunay_triangles(piece)):
                    p=np.asarray(tri.exterior.coords)[:3][::-1]
                    pts.extend(p)
                    staged.append(str(rng.choice(materials)))
        if pts:
            pts=np.asarray(pts); y=surface(pts)+lift
            for i,mat in enumerate(staged):
                sec=slice(i*3,i*3+3); p=pts[sec]
                scene.geo(mat,np.c_[p[:,0],y[sec],p[:,1]],[[0,1,2]])
    def flat(poly, mat, h):
        for tri in get_parts(constrained_delaunay_triangles(poly)):
            a=np.asarray(tri.exterior.coords)[:3][::-1]
            scene.geo(mat,np.c_[a[:,0],np.full(3,h),a[:,1]],[[0,1,2]])
    def post(a,b,kind="CanopyBeam"):
        scene.beam(kind,np.asarray(a),np.asarray(b),.115)
        if kind=="CanopyBeam":
            u=np.asarray(a)[[0,2]]
            shell=box(u[0]-.111,u[1]-.111,u[0]+.111,u[1]+.111)
            obstacle(shell,a[1],b[1])
    def obstacle(poly,lo,hi):
        p=np.asarray(poly.exterior.coords)
        for a,b in zip(p[:-1],p[1:]):
            scene.quad("FacilityCollider",[[a[0],lo,a[1]],[b[0],lo,b[1]],[b[0],hi,b[1]],[a[0],hi,a[1]]])
    def body(poly,wall,top,h,base):
        p=np.asarray(poly.exterior.coords)
        for a,b in zip(p[:-1],p[1:]):
            scene.quad(wall,[[a[0],base,a[1]],[b[0],base,b[1]],[b[0],h,b[1]],[a[0],h,a[1]]])
        flat(poly,top,h+.018)
    def block(center, u, v, le, wi, lo, hi, mat):
        pts=np.asarray([center+u*x+v*z for x,z in [(-le,-wi),(-le,wi),(le,wi),(le,-wi)]])
        scene.world_box(mat,[[x,y,z] for y in (lo,hi) for x,z in pts])
    def rectangle(poly):
        p=np.asarray(poly.minimum_rotated_rectangle.exterior.coords)[:4]
        k=np.argmax(np.linalg.norm(np.roll(p,-1,axis=0)-p,axis=1))
        p=np.roll(p,-k,axis=0)
        u=p[1]-p[0]; v=p[2]-p[1]; l=np.linalg.norm(u); w=np.linalg.norm(v)
        return p.mean(0),u/l,v/w,l,w
    def tree(p,h,scale):
        tip=np.array([p[0],h+4.4*scale,p[1]])
        post([p[0],h-.22,p[1]],tip,"ForestTrunk")
        for k,(dx,dz,span,top) in enumerate([(0.,0.,2.0,7.),(1.15,.8,1.48,5.5),(-.92,-.8,1.4,5.65)]):
            c=p+np.array([dx,dz])*scale
            core=np.array([c[0],h+top*scale,c[1]])
            y=h+(top-2.7)*scale
            edges=[np.array([c[0]+span*scale*math.cos(a),y,c[1]+span*scale*math.sin(a)])
                   for a in np.arange(5)*math.tau/5]
            for i in range(5):
                scene.geo(["ForestMid","ForestDark","ForestLight"][(i+k)%3],
                          [core,edges[i],edges[(i+1)%5]],[[0,1,2]])
    counts={}
    for row in features:
        kind=row["kind"]
        poly=Polygon(row["geometryXZ"]).buffer(0)
        if poly.is_empty or not isinstance(poly,Polygon):continue
        if kind=="gravel":
            gravel(poly.difference(protected))
        elif kind.startswith("woods"):
            x0,z0,x1,z1=poly.bounds
            spots=np.array([(x+rng.uniform(-2.4,2.4),z+rng.uniform(-2.4,2.4))
                            for x in np.arange(x0,x1,9) for z in np.arange(z0,z1,9)])
            spots=np.array([p for p in spots if poly.contains(Point(p)) and not protected.distance(Point(p))<13.])
            if len(spots)>100:
                spots=spots[rng.choice(len(spots),100,replace=False)]
            if len(spots):
                for p,y in zip(spots,surface(spots)):
                    tree(p,y,rng.uniform(.82,1.32))
        elif kind in ("westParking","paddockParking"):
            drape(poly.difference(protected),("CarPark",),15.,.062)
            c,u,v,l,w=rectangle(poly)
            for i in range(0,int(l*.70),3):
                for d in (-.18,.18):
                    p=c+u*(i-l*.35)+v*(w*d)
                    if not poly.buffer(-4).contains(Point(p)) or protected.distance(Point(p))<6:continue
                    h=surface(p)[0]
                    block(p,u,v,.044,2.38,h+.09,h+.102,"WhitePaving")
                    if rng.random()<.55:continue
                    p=p+u*1.45
                    block(p,u,v,.82,2.03,h+.12,h+.79,str(rng.choice(["ParkingSilver","ParkingBlue","ParkingWhite","ParkingRed"])))
                    block(p,u,v,.72,1.08,h+.77,h+1.24,"ParkingGlass")
        elif kind.startswith("helipad"):
            drape(poly.difference(protected),("ServiceSlab",),5.5,.09)
            c,u,v,l,w=rectangle(poly)
            radius=min(l,w)*.38
            ring=[[c+radius*math.cos(a)*u+radius*math.sin(a)*v for a in np.linspace(0,math.tau,41)]]
            a=Polygon(ring[0])
            drape(a.difference(a.buffer(-.23)),("WhitePaving",),5.5,.115)
            for du,dv,le,wi in [(-1.2,0,.19,1.85),(1.2,0,.19,1.85),(0,0,1.16,.175)]:
                p=c+du*u+dv*v
                corners=[p+x*u+z*v for x,z in [(-le,-wi),(-le,wi),(le,wi),(le,-wi)]]
                drape(Polygon(corners),("WhitePaving",),4.,.12)
        elif kind in {"welcome","welcomeCanopy","medical","southPaddock","shelter","controlPost",
                      "supportGarageA","supportGarageB","supportGarageC"}:
            if poly.intersects(protected):
                rem=max((p for p in get_parts(poly.difference(protected.buffer(.35))) if isinstance(p,Polygon)),
                        key=lambda p:p.area,default=None)
                if rem is None or rem.area<poly.area*.60:continue
                poly=rem
            c,u,v,l,w=rectangle(poly)
            ground=surface(np.asarray(poly.exterior.coords))
            y=float(np.median(ground)); floor=float(np.min(ground))-.3
            if kind in {"welcomeCanopy","shelter"}:
                h=y+(7.7 if kind=="welcomeCanopy" else 4.85)
                body(poly,"CanopyBeam","CanopyWhite",h,h-.34)
                for j in np.linspace(-.4,.4,max(2,min(7,round(l/10)))):
                    for dd in (-.30,.30):
                        p=c+u*(l*j)+v*(w*dd)
                        if poly.buffer(-.15).contains(Point(p)):
                            post([p[0],surface(p)[0]-.25,p[1]],[p[0],h,p[1]])
                drape(poly,("ServiceSlab",),14.,.10)
            else:
                h={"welcome":7.3,"medical":4.0,"southPaddock":4.5,"controlPost":2.95}.get(kind,3.65)
                body(poly,"PaddockWall","PaddockRoof",y+h,floor)
                obstacle(poly,floor,y+h)
                if kind=="welcome":
                    for dd in (-.49,.49):
                        for j in np.linspace(-.35,.35,7):
                            p=c+u*(l*j)+v*(w*dd)
                            block(p,u,v,l*.048,.16,y+2.,y+4.95,"PaddockGlass")
                elif kind=="medical":
                    p=c+v*(w*.511)
                    block(p,u,v,.67,.08,y+1.97,y+2.35,"MedicalSign")
                    block(p,u,v,.19,.08,y+1.66,y+2.69,"MedicalSign")
                elif kind=="southPaddock":
                    for j in np.linspace(-.42,.42,9):
                        for dd in (-.505,.505):
                            p=c+u*(l*j)+v*(w*dd)
                            block(p,u,v,l*.041,.16,y+.05,y+2.56,"SupportShutter")
                if kind!="controlPost":
                    flat(poly.buffer(.22).difference(poly.buffer(-.05)),"CanopyTeal",y+h+.083)
        else:
            continue
        counts[kind]=counts.get(kind,0)+1
    return counts
