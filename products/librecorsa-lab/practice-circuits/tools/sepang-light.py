"""Bake sky visibility only. The drive renderer supplies the moving sun and the sky probe."""
import numpy as np

def finish(g,colors):
    model,doc,prim,pts=[g[k] for k in ('model','doc','prim','pts')]
    # Preserve the authored PMREM response when generic scan cleanup runs.
    for group,rough,metal,strength in [
        ('Pit_Glass Pit_Glass_Band PaddockGlass',.20,.35,1.17),
        ('Glass MarshalGlass ParkingGlass',.29,.22,1.06),
        ('Chrome',.23,.72,1.08),('Armco ExitSteel GantryMetal',.39,.53,.91),
        ('RoofBrace Steel CanopyBeam BeamFlange SteelLight',.46,.41,.88),
        ('SteelDark Dark_Steel FenceMetal Pit_Trim',.53,.39,.82),
        ('Membrane Membrane_Light CanopyWhite Canopy',.60,.035,.78),
        ('PaintWhite PaintRed',.71,0,.81)]:
        for item in group.split():
            name='Sepang_'+item
            m=doc['materials'][prim(name)['material']]
            m['pbrMetallicRoughness'].update(roughnessFactor=rough,metallicFactor=metal)
            m.setdefault('extras',{})['pitwallSepangReflection']=strength
    # Sky occlusion from actual roof and facade triangles. A height field at 80 cm resolution
    # is enough for the broad, diffuse component. Never bake a fixed sun direction.
    roofs='Membrane Membrane_Light Canopy CanopyWhite CanopyTeal Pit_Back Pit_Trim Pit_Glass Pit_Glass_Band Pit_Inside PaddockWall PaddockRoof Tower_Petal BridgeNavy'.split()
    for key in roofs+['CanopyBeam','RoofBrace','BridgeSpar','BeamFlange']:
        model.nodes['Sepang_'+key].setdefault('extras',{})['castShadow']=True
    for key in ['PaintRed','PaintWhite','VergeGreen','GridPaint']:
        model.nodes['Sepang_'+key]['extras']['castShadow']=False
    cell=.8
    grid=np.full((4096,4096),-200,dtype=np.float32)
    def put(xyz):
        ix,iz=np.rint(xyz[:,[0,2]]/cell).astype(int).T+2048
        assert min(ix.min(),iz.min())>=0 and max(ix.max(),iz.max())<4096
        np.maximum.at(grid,(iz,ix),xyz[:,1])
    for key in roofs:
        n='Sepang_'+key
        tri=pts(n)[model.array(prim(n)['indices']).reshape(-1,3)]
        # Use the longest projected edge to bound spacing, bucket into batches.
        long=np.linalg.norm((np.roll(tri,1,axis=1)-tri)[:,:,[0,2]],axis=2).max(1)
        steps=np.ceil(np.maximum(1,long/(cell*.55))).astype(int)
        for count in np.unique(steps):
            i,j=np.tril_indices(count+1)
            w=np.stack([count-i,i-j,j],axis=1)/count
            for batch in np.array_split(tri[steps==count],max(1,int(sum(steps==count)*len(i)/200000))):
                put((w@batch).reshape(-1,3))
    def visibility(p):
        x,y,z=p.T
        x=x/cell+2048;z=z/cell+2048
        amount=np.zeros(len(p))
        for k in range(12):
            angle=k*np.pi/6
            sky=np.zeros(len(p))
            for dist in (1.25,2.75,5.,8.,12.,18.,26.,39.):
                u=np.rint(x+np.cos(angle)*dist/cell).astype(int).clip(0,4095)
                v=np.rint(z+np.sin(angle)*dist/cell).astype(int).clip(0,4095)
                dy=np.maximum(grid[v,u]-y-.34,0.)
                sky=np.maximum(sky,dy*dy/(dy*dy+dist*dist))
            amount+=sky
        return amount/12
    stats={}
    for name in ['Track_Asphalt_Road','Track_Left_Grass','Track_Right_Grass','Track_Left_Apron','Track_Right_Apron']+[
        'Sepang_'+key for key in ('GrandstandFans K1Fans Seats_Blue Seats_Red Seats_Teal Seats_Ivory Seats_Gold Seats_Green PitDeck PitGrass PitLane_Road Pit_Inside BayFrame BayDetail Pit_Glass Pit_Glass_Band Pit_Trim Pit_Apron PitWallConcrete Stair Concrete Footing WhitePaving').split()]:
        p=pts(name)
        occlusion=visibility(p)
        if occlusion.max()<.012:continue
        # Tint shadow towards open skylight. Reuse the existing normalized colour buffers.
        factor=1-occlusion[:,None]*np.array([.46,.414,.355])
        attr=prim(name)['attributes']
        if 'COLOR_0' in attr:
            acc=doc['accessors'][attr['COLOR_0']]
            assert acc['componentType']==5121 and acc['type']=='VEC4' and acc['normalized']
            start=doc['bufferViews'][acc['bufferView']].get('byteOffset',0)+acc.get('byteOffset',0)
            buf=np.frombuffer(model.data,'u1',len(p)*4,start).reshape(-1,4)
            buf[:,:3]=np.rint(buf[:,:3]*factor)
            del buf
        else:colors(name,factor)
        stats[name]=round(float(occlusion.max()),3)
    print("Sky occlusion",stats)

