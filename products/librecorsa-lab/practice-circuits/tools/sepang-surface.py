"""Sepang surface finish and vegetation. No changes to drivable geometry.
All shading is in the glTF materials, normals and normalized vertex colours.
"""
import numpy as np
from scipy.ndimage import gaussian_filter
from scipy.spatial import cKDTree
from PIL import Image


def asphalt(g):
    rng = np.random.default_rng(1704)
    h,w=2048,1024
    y,x=np.mgrid[:h,:w].astype('f4')
    def field(s):
        a=gaussian_filter(rng.standard_normal(x.shape,dtype=np.float32),s,mode='wrap')
        return a/max(a.std(),1e-6)
    chips=field(.39)
    dust=field(1.23)
    polish=field((32,1.4))
    pores=g['rng'].normal(size=(h,w)).astype('f4')
    v=80+chips*8+dust*3.3+pores*6+polish*1.75+field(8)*1.7
    v+=np.where(chips>1.75,8,-4*(pores<-1.7).astype(float))
    # Longitudinal paving passes and faint tarred joints. Periodic at both edges.
    for i,pos in enumerate((204,545,869)):
        dist=x-pos-1.1*np.sin(y*2*np.pi*(i+1)/h)-.25*dust
        v+=np.tanh(dist)*(.75 if i!=1 else -1.5)
        v-=np.exp(-(dist/1.2)**2)*(8+2*polish)
    tint=field(15)*1.3
    rgb=np.stack((v+tint-1,v,v+2-tint),axis=-1)
    def texture(a):
        return g['jpeg'](Image.fromarray(np.clip(a,0,255).astype('uint8')))
    road=g['mat']('Track_Asphalt_Road')
    road.update(baseColorFactor=[.99,.99,1,1],baseColorTexture={'index':texture(rgb)},roughnessFactor=1)
    # G stores roughness. B stays zero on non-metallic aggregate.
    rough=np.clip(198+chips*13+pores*11+polish*5+field(5)*4,140,244)
    # Downsample to average the very fine aggregate at speed.
    def half(a):
        return a.reshape(h//2,2,w//2,2).mean(axis=(1,3))
    rough=half(rough)
    road.update(metallicRoughnessTexture={'index':texture(np.stack(
        (rough*0+255,rough,rough*0),axis=-1))})
    bump=half(chips+.56*dust+.31*pores)
    dx,dy=[np.roll(bump,-1,k)-np.roll(bump,1,k) for k in (1,0)]
    normals=np.stack((128-dx*21,128-dy*16,252-2*(dx*dx+dy*dy)),axis=-1)
    material=g['doc']['materials'][g['prim']('Track_Asphalt_Road')['material']]
    material['normalTexture']={'index':texture(normals),'scale':.36}


def shade(g):
    model,doc,pts,prim,road = [g[k] for k in ('model','doc','pts','prim','road')]
    rng=np.random.default_rng(1711)
    def colors(n,rgb):
        assert len(rgb)==len(pts(n)) and np.isfinite(rgb).all(),n
        values=np.clip(np.c_[rgb,np.ones(len(rgb))]*255,0,255).round().astype('u1')
        prim(n)['attributes']['COLOR_0']=len(doc['accessors'])
        doc['accessors'].append(dict(bufferView=model.append(values.tobytes(),target=34962),
            componentType=5121,count=len(values),type='VEC4',normalized=True))
    def groups(n,stride):
        p=pts(n).reshape(-1,stride,3)
        active=np.unique(model.array(prim(n)['indices'])//stride)
        return p,active
    def tint(n,stride):
        p,ids=groups(n,stride)
        lo=p[:,:,1].min(1)
        rel=(p[:,:,1]-lo[:,None])/np.maximum(.1,np.ptp(p[:,:,1],axis=1)[:,None])
        sun=rng.uniform(.74,1,(len(p),1))*(.46+.54*rel)
        c=rng.uniform([.76,.88,.72],[1,1,1],(len(p),1,3))
        colors(n,(c*sun[:,:,None]).reshape(-1,3))
        return p[ids,:4,:].mean(1)
    # Match existing exclusions. Removed palms contribute neither AO nor foliage.
    palm=tint('Sepang_PalmBark',24)
    trunk=tint('Sepang_ForestTrunk',24)
    for n,stride in [('Sepang_PalmLeaf',16),('Sepang_PalmLight',12)]:
        tint(n,stride)
    # Broad patches break up the 10 m ground tile. Bake only contact occlusion,
    # leaving directional lighting to the moving sun and shadow maps.
    trees=cKDTree(np.vstack((palm,trunk))[:,[0,2]])
    walls=cKDTree(np.vstack([pts(n)[:,[0,2]] for n in
        ('Sepang_Armco','PitStraightDivider','Sepang_PitWallCap')]))
    for n in ('Track_Left_Grass','Track_Right_Grass','Sepang_SharedTerrain','Sepang_PitGrass',
              'Track_Left_Apron','Track_Right_Apron','Sepang_GravelFine','Sepang_PitLane_Road',
              'Sepang_PitMergeAsphalt','Sepang_PitDeck'):
        xz=pts(n)[:,[0,2]]
        x,z=xz.T
        tinting=np.sin(.047*x+.018*z)*np.sin(.073*z)+.45*np.cos(.12*x-.037*z)
        ao=1-.34*np.exp(-(trees.query(xz)[0]/4.2)**2)-.26*np.exp(-(walls.query(xz)[0]/1.9)**2)
        if n.endswith(('Grass','Terrain')):
            # Sunned banks, darker depressions and broad irregular swathes of cut grass.
            dry=np.clip(.34+.22*np.sin(.038*x-.061*z)+.19*np.cos(.086*x+.021*z)+.014*pts(n)[:,1],0,1)
            cut=.035*np.sin(.27*x+.092*z+.66*np.sin(z*.046))
            rgb=np.stack((.706+.126*tinting+.247*dry,.944+.058*tinting-.122*dry,
                          .727+.061*tinting-.172*dry),axis=1)+cut[:,None]
        else:
            rgb=(.956+.026*tinting)[:,None]*np.ones(3)
        colors(n,rgb*ao[:,None])
    rows=g['pavement']
    def sample(key):
        return road.interp(np.array([r[key] for r in g['data']['samples']]),road.dense)
    delta=np.linspace(-.5,.5,5)[None,:]*sample('w')[:,None]-sample('ro')[:,None]
    brake,corner=g['wear'].loads(g)
    braking,cornering=[road.interp(a,road.dense)[:,None] for a in (brake,corner)]
    # Two loaded wheel paths on the reference line and a broader secondary band.
    surface=np.exp(-(delta/2.7)**2)
    tracks=np.exp(-((np.abs(delta)-.85)/1.03)**2)
    polish=surface*(.083+.092*cornering)+tracks*(.07+.207*braking+.047*cornering)
    g['wear'].wear(g,colors)
    value=.957+.023*np.sin(road.dense[:,None]*.041)-polish
    colors('Track_Asphalt_Road',(value[:,:,None]*[.983,.993,1]).reshape(-1,3))

    # Replace the coarse pyramidal crowns at the same verified tree locations.
    # Each lobe has a shaded underside, staggered rings and soft leaf normals.
    # Batch as one mesh, reusing the existing vertex buffer budget for distant trees.
    stems,active=groups('Sepang_ForestTrunk',24)
    old=['Sepang_Forest'+k for k in ('Mid','Dark','Light')]
    tops=np.concatenate([pts(n).reshape(-1,15,3) for n in old],axis=1)
    g['hide'](*old)
    pos,normal,albedo,indices=[],[],[],[]
    for k in active:
        root=stems[k,4:8].mean(0)
        radius=np.clip(np.ptp(tops[k,:,0])*.51,1.35,4.4)
        height=max(1.45,tops[k,:,1].max()-root[1])
        hue=rng.uniform([.55,.79,.58],[.97,.99,.94])
        start=rng.random()*6.28
        for j in range(6):
            a=start+j*2.4
            offset=radius*(.55 if j else 0)
            o=root+[np.cos(a)*offset,height*(rng.uniform(-.2,.24) if j else .48),np.sin(a)*offset]
            r=radius*(rng.uniform(.42,.65) if j else .71)
            ry=height*(rng.uniform(.39,.66) if j else .64)
            base=len(pos)
            for v,(h,w) in enumerate(((-.85,.36),(-.19,1),(.56,.78),(.94,.32))):
                for i in range(7):
                    phi=a+(i+.42*v)*np.pi*2/7
                    direction=np.array([w*np.cos(phi),h,w*np.sin(phi)])
                    pos.append(o+direction*[r,ry,r]*rng.uniform(.84,1.16,3))
                    direction[1]+=.31
                    normal.append(direction/np.linalg.norm(direction))
                    albedo.append(hue*(.54+.36*h)*rng.uniform(.78,1.18))
                    if v:
                        b=base+v*7+i
                        c=base+v*7+(i+1)%7
                        indices.extend([b-7,b,c,c,c-7,b-7])
            for i in range(1,6):
                indices.extend([base,base+i,base+i+1,base+21,base+22+i,base+21+i])
    def attribute(v,typ):
        a=np.asarray(v,dtype='<u2' if typ=='SCALAR' else '<f4')
        ix=typ=='SCALAR'
        acc=dict(bufferView=model.append(a.tobytes(),target=34963 if ix else 34962),
                 componentType=5123 if ix else 5126,count=len(a),type=typ)
        if not ix:acc.update(min=a.min(0).tolist(),max=a.max(0).tolist())
        doc['accessors'].append(acc)
        return len(doc['accessors'])-1
    assert max(indices)<65535
    name='Sepang_Broadleaf'
    node=dict(name=name,mesh=len(doc['meshes']),extras={'castShadow':True})
    g['parent']['children'].append(len(doc['nodes']))
    doc['nodes'].append(node)
    model.nodes[name]=node
    material=prim(old[0])['material']
    g['mat'](old[0]).update(baseColorFactor=[.117,.248,.067,1])
    doc['meshes'].append(dict(name=name,primitives=[dict(material=material,
        attributes={'POSITION':attribute(pos,'VEC3'),'NORMAL':attribute(normal,'VEC3')},
        indices=attribute(indices,'SCALAR'))]))
    colors(name,albedo)
    for i in range(4):
        n='Sepang_Grove'+str(i)
        p=pts(n).reshape(-1,17 if i else 9,3)
        # Soften the large flat facets at the skyline; keep the original envelope.
        radial=p-p[:,:8].mean(axis=1,keepdims=True)
        radial[:,:,1]+=np.ptp(p[:,:,1],axis=1)[:,None]*.2
        norm=radial/np.maximum(.001,np.linalg.norm(radial,axis=2,keepdims=True))
        model.overwrite(prim(n)['attributes']['NORMAL'],norm.reshape(-1,3))
        rgb=rng.uniform([.68,.73,.62],[1,1,1],(len(p),1,3))
        colors(n,(rgb*(.65+.34*norm[:,:,1:2])).reshape(-1,3))
    # Crown margins on the highest of each tree's three staggered tiers.
    # Five asymmetric branch clusters share a single instanced mesh. Keep
    # every cluster within the sight-line allowance of its parent tree.
    lobes=pts('Sepang_Grove0').reshape(-1,3,9,3)[:,0]
    ctr=lobes[:,:8].mean(axis=1)
    radius=np.linalg.norm((lobes[:,:8]-ctr[:,None])[:,:,[0,2]],axis=-1).mean(axis=1)
    pos,normal,albedo,indices=[],[],[],[]
    for j in range(5):
        a=j*2.4
        origin=np.array([.72*np.cos(a),.34+.12*np.sin(a),.72*np.sin(a)])
        base=len(pos)
        offsets=[[0,.385,0],[0,-.38,0]]+[
            [.41*np.cos(b),rng.uniform(-.13,.19),.41*np.sin(b)] for b in np.arange(6)*np.pi/3]
        for u in offsets:
            pos.append(origin+u)
            n=np.array(u)+[0,.17,0]
            normal.append(n/np.linalg.norm(n))
            albedo.append(np.array([.71,.79,.73])*(.64+.85*u[1]))
        for k in range(6):
            a,b=base+2+k,base+2+(k+1)%6
            indices.extend([base,b,a,base+1,a,b])
    name='Sepang_ForestFringe'
    attributes={'TRANSLATION':attribute(ctr,'VEC3'),
                'SCALE':attribute(radius[:,None]*[1,1,1],'VEC3'),
                'ROTATION':attribute(np.stack((radius*0,np.sin(radius),radius*0,np.cos(radius)),axis=1),'VEC4')}
    node=dict(name=name,mesh=len(doc['meshes']),extras={'castShadow':False},
              extensions={'EXT_mesh_gpu_instancing':{'attributes':attributes}})
    g['parent']['children'].append(len(doc['nodes']))
    doc['nodes'].append(node)
    model.nodes[name]=node
    doc['meshes'].append(dict(name=name,primitives=[dict(material=material,
        attributes={'POSITION':attribute(pos,'VEC3'),'NORMAL':attribute(normal,'VEC3')},
        indices=attribute(indices,'SCALAR'))]))
    colors(name,albedo)
    for n in ('Sepang_BridgeNavy','Sepang_BridgeSpar','Sepang_Canopy','Sepang_SignalBezel'):
        model.nodes[n]['extras']['castShadow']=True


    g['load']('sepang-light').finish(g,colors)
