"""Join the authored track verges to the terrain mesh in both physics and rendering."""
import numpy as np
from scipy.interpolate import LinearNDInterpolator
from scipy.spatial import cKDTree
from shapely import Polygon, constrained_delaunay_triangles, get_parts, points, distance, union_all
from shapely.prepared import prep


def indexed(scene, name, tris):
    p=np.asarray(tris).reshape(-1,3)
    unique,idx=np.unique(np.round(p,5),axis=0,return_inverse=True)
    scene.geo(name,unique,idx.reshape(-1,3))


def shared_ground(scene, road, base):
    original, terrain=base
    s=road.dense
    widths=[road.interp(road.outer[:,i],s)+2 for i in (0,1)]
    banks=[road.offsets(s,d) for d in (-widths[0],widths[1])]
    band=union_all([Polygon([banks[0][i],banks[1][i],banks[1][(i+1)%len(s)],banks[0][(i+1)%len(s)]]).buffer(0)
                    for i in range(len(s))])
    mask=union_all([band,road.pit_envelope])
    cut=prep(mask)
    route_boundary=mask.boundary
    pad=cut.context.buffer(38)
    near=prep(pad)
    tris=[]
    fix=[]
    for t in terrain:
        poly=Polygon(t[:,[0,2]])
        if poly.area<1.e-8:continue
        if cut.covers(poly):continue
        if not near.intersects(poly):
            tris.append(t)
            fix.append(False)
            continue
        if not cut.intersects(poly):
            tris.append(t)
            fix.append(True)
            continue
        plane=np.linalg.solve(np.c_[t[:,[0,2]],np.ones(3)],t[:,1])
        for piece in get_parts(constrained_delaunay_triangles(poly.difference(mask))):
            if piece.area<1e-7:continue
            x=np.asarray(piece.exterior.coords)[:3]
            if piece.exterior.is_ccw!=poly.exterior.is_ccw:x=x[::-1]
            tris.append(np.c_[x[:,0],np.c_[x,np.ones(3)]@plane,x[:,1]])
            fix.append(True)
    tris=np.asarray(tris)
    outside=tris[fix].reshape(-1,3)
    xz=outside[:,[0,2]]
    gap=distance(points(xz),route_boundary)
    w=np.clip(gap/20.,0,1)
    w=w*w*(3-2*w)
    stations,_=road.station_at(xz)
    h=road.height(xz,stations)
    outside[:,1]=(1-w)*(h-.009)+w*outside[:,1]
    tris[fix]=outside.reshape(-1,3,3)
    indexed(scene,"SharedTerrain",tris)
    # Mesh edges can repeat at clip boundaries, but heights have the same authored target.
    v=np.unique(np.round(tris.reshape(-1,3),5),axis=0)
    terrain_at=LinearNDInterpolator(v[:,[0,2]],v[:,1],fill_value=np.nan)
    def surface(p):
        p=np.atleast_2d(p)
        at,_=road.station_at(p)
        v=terrain_at(p)
        return np.where(np.isfinite(v),v,road.height(p,at))
    return (surface,tris)


def ground_sampler(scene, base):
    fallback, original=base
    all_tris=np.concatenate([original]+[np.asarray(scene.parts[k][0])[np.asarray(scene.parts[k][1])]
        for k in ("Asphalt","PitAsphalt","PitMergeAsphalt","RunoffL","RunoffR","GrassL","GrassR")])
    a=all_tris[:,:,[0,2]]
    boxlo,boxhi=a.min(1),a.max(1)
    keep=np.linalg.norm(boxhi-boxlo,axis=1)>.001
    all_tris,a,boxlo,boxhi=[q[keep] for q in (all_tris,a,boxlo,boxhi)]
    centers=cKDTree((boxlo+boxhi)*.5)
    def surface(p):
        p=np.atleast_2d(p)
        _,ids=centers.query(p,k=32)
        q=a[ids]
        v=q[:,:,1]-q[:,:,0]; w=q[:,:,2]-q[:,:,0]; u=p[:,None,:]-q[:,:,0]
        cross=lambda x,y:x[:,:,0]*y[:,:,1]-x[:,:,1]*y[:,:,0]
        den=cross(v,w)
        den[np.abs(den)<1e-10]=np.nan
        b,c=cross(u,w)/den,cross(v,u)/den
        inside=(b>=-1e-5)&(c>=-1e-5)&(b+c<=1.00001)
        ht=all_tris[ids][:,:,:,1]
        y=ht[:,:,0]+b*(ht[:,:,1]-ht[:,:,0])+c*(ht[:,:,2]-ht[:,:,0])
        best=np.max(np.where(inside,y,-np.inf),axis=1)
        miss=~np.isfinite(best)
        best[miss]=fallback(p[miss])
        return best
    return surface
