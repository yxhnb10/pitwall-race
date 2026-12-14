"""Align media, pit furnishings and marshals to the baked Sepang mesh."""
import ast, json, re
import numpy as np
from scipy.spatial import cKDTree
from PIL import Image, ImageDraw, ImageFont
import shapely as sh

def align(g):
    model,pts,prim,scene,tools,center,stations,up,atlas,panel,local,hide,solid,rect,frame,width,spine = (
        g[k] for k in 'model pts prim scene tools center stations up atlas panel local hide solid rect frame width spine'.split())
    route=cKDTree(center)
    track=lambda i: stations[i%len(stations)]
    def surf(names):
        # Evaluate height on the triangle under the foot, including banks.
        triangles=np.concatenate([pts(k)[model.array(prim(k)['indices']).reshape(-1,3)] for k in names]).astype(float)
        n=np.cross(triangles[:,1]-triangles[:,0],triangles[:,2]-triangles[:,0])
        valid=np.abs(n[:,1])>1e-6
        n=n[valid]
        triangles=triangles[valid]
        idx=sh.STRtree(sh.polygons(triangles[:,:,[0,2]]))
        def y(p):
            i=idx.query(sh.Point(p[0],p[2]),predicate='intersects')
            if not len(i):return p[1]
            return np.max((np.sum(triangles[i,0]*n[i],axis=1)-n[i,0]*p[0]-n[i,2]*p[2])/n[i,1])
        return y
    land=surf(['Sepang_SharedTerrain','Track_Left_Grass','Track_Right_Grass','Sepang_GravelFine'])
    g['sepangGround']=land
    g['exitAsphalt']=surf(['Track_Asphalt_Road','Sepang_PitMergeAsphalt','Sepang_PitLane_Road'])
    rails=np.concatenate([pts(k).reshape(-1,4,3)[:,:2] for k in model.nodes if k.startswith(
        ('Track_Collider_Wall_Pit','Track_Collider_Wall_SepangRunoffRail_'))])
    index=sh.STRtree(sh.linestrings(rails[:,:,[0,2]]))
    def bearing(s,side):
        p=spine(s)
        v=frame(np.array([s]))[0]*side
        ray=sh.LineString([p,p+v*130])
        distances=[]
        for i in index.query(ray,predicate='intersects'):
            h=index.geometries[i].intersection(ray)
            d=sh.distance(sh.Point(p),h)
            if d>8: distances.append(d)
        if not distances:return
        return p,v,min(distances)
    def shelter(s,side,depth):
        for delta in (0,2,-2,6,-6,12,-12,20,-20,32,-32):
            hit=bearing(s+delta,side)
            if hit is None:continue
            p,v,d=hit
            x,z=p+v*(d+depth)
            if route.query([x,z])[0]<12 or pits.query([x,z])[0]<9:continue
            q=np.array([x,scene.at(s,0,0)[1],z])
            q[1]=land(q)
            return q
    pits=cKDTree(np.array(g['data']['pitLane']['centerline'])[:,[0,2]])
    sites=ast.literal_eval(re.search(r'^LIGHTS = (\[[^\]]+\])',(tools/'build-trackside.py').read_text(encoding='utf8'),re.M)[1])
    groups={k:pts('Sepang_'+k) for k in ['LightPixels','LightFrame','LightFace','TracksidePost',
                                      'MarshallCabin','MarshalGlass','GantryMetal','SafetyVehicle']}
    def move(k,i,n,shift):
        groups[k][i*n:(i+1)*n]+=shift
    hut=0
    for i,(s,side) in enumerate(sites):
        old=groups['LightPixels'][560*i:560*(i+1)].mean(0)-up*2.301
        dst=shelter(s,side,.68)
        hutSite=shelter(s,side,4.8)
        if dst is not None and s>500:
            for k,n in [('LightPixels',560),('LightFrame',24),('LightFace',24)]:move(k,i,n,dst-old)
            move('TracksidePost',23+3*i,24,dst-old)
            for j in [1,2]:move('TracksidePost',23+3*i+j,24,dst-old)
        if i%2==0 or i+1 in (4,8):
            if hutSite is not None and s>500:
                origin=groups['MarshallCabin'][hut*24:hut*24+4].mean(0)-up*.05
                for k in ('MarshallCabin','MarshalGlass','GantryMetal'):move(k,hut,24,hutSite-origin)
                print('hut',s,round(np.linalg.norm(hutSite[[0,2]]-spine(s)),1))
            hut+=1
    assert hut*24==len(groups['MarshallCabin'])
    for i,van in enumerate(groups['SafetyVehicle'].reshape(-1,48,3)):
        orig=van[:24].mean(0)-up*.91
        _,j=route.query(orig[[0,2]])
        s=track(j)
        side=np.sign((orig[[0,2]]-center[j])@frame(np.array([s]))[0])
        dst=shelter(s,side,8.5)
        if dst is not None:van+=dst-orig
    for k,p in groups.items():model.overwrite(prim('Sepang_'+k)['attributes']['POSITION'],p)
    hide('Sepang_BrakeBoard','Sepang_BrakeNumbers','Sepang_PitLimitRed','Sepang_PitLimitInk')
    hide(*[k for k in model.nodes if k.startswith('Sepang_Overtake_')])
    def trim(k,lo,hi):
        indices=model.array(model.prim(k)['indices']).reshape(-1,3)
        model.filter_faces(k,(indices.min(1)>=lo)&(indices.max(1)<hi))
    trim('TracksidePost',23*24,10**6)
    # Discard the two legacy circles, poles and both timing lines.
    trim('PitLimitLine',0,len(pts('Sepang_PitLimitLine'))-4*28*3-8)
    trim('PitWallCap',4*24,10**6)
    signs=Image.new('RGB',(512,2048),(243,245,237))
    draw=ImageDraw.Draw(signs)
    for i,label in enumerate(['50','100','150','200','OT','SM']):
        top=i*256
        draw.rectangle((7,top+7,504,top+248),outline='#1a2123',width=6)
        draw.text((256,top+122),label,font=ImageFont.load_default(219),anchor='mm',fill='#101417',stroke_width=5)
    draw.ellipse((38,1574,474,2010),outline='#dd1916',width=40)
    draw.text((256,1782),'80',font=ImageFont.load_default(214),anchor='mm',fill='#141719',stroke_width=5)
    atlas('DistanceSigns',model.texture(signs))
    def board(origin,forward,j,w=1.65,h=.825):
        F=local(origin,forward)
        solid(F,'SteelLight',.012,.107,-w/2,w/2,-.09,h)
        solid(F,'SteelDark',.11,.42,-.4*w,.4*w,-.08,.09)
        panel('DistanceSigns',[F(0,z,y) for z,y in [(-w/2,-.02),(w/2,-.02),(w/2,h),(-w/2,h)]],
              0,j*.125,1,.25 if j==6 else .125)
    g['speedBoard']=board
    def marker(s,side,j):
        offset=width(s)[0]+(2.55 if j<4 else 2)
        rail=bearing(s,side)
        if rail:offset=min(offset,rail[2]-1.02)
        x,z=spine(s)+frame(np.array([s]))[0]*side*offset
        p=np.array([x,g['at_edge'](s,side),z])
        p[1]=land(p)
        v=spine(s,1)
        board(p,[v[0],0,v[1]],j)
    rows=[j for size in [4,3,3,3,3,3,4] for j in range(size)]
    for sign,j in zip(pts('Sepang_BrakeBoard').reshape(-1,24,3),rows,strict=True):
        origin=sign.mean(0)[[0,2]]
        _,i=route.query(origin)
        s=track(i)
        marker(s,np.sign((origin-center[i])@frame(np.array([s]))[0]),j)
    v=json.loads((tools/'sepang-overtake-lines.json').read_bytes())
    for key,j in [('detectionM',4),('activationM',4),('straightStartM',5)]:
        s=v[key]
        for side in [-1,1]:marker(s,side,j)
        pairs=[]
        for frac in np.linspace(0,1,17):
            pts2=[]
            for x in [s-.085,s+.085]:
                px,pz=spine(x)+(2*frac-1)*frame(np.array([x]))[0]*(width(x)[0]-.15)
                y=np.interp(x,g['road'].dense,g['pavement'][:,2,1])
                y+=(abs(2*frac-1))*(g['at_edge'](x,-1 if frac<.5 else 1)-y)
                pts2.append([px,y+.018,pz])
            pairs.append(pts2)
        scene.strip('Porcelain',pairs)

def pit_edges(g,P,arc):
    # Follow the actual clipped mesh outline at both ends, not a nominal lane width.
    pts,prim,model,scene,land,up,rect=(g[k] for k in 'pts prim model scene sepangGround up rect'.split())
    lanes=np.asarray(g['lane'])
    tree=cKDTree(lanes[:,[0,2]])
    for key in ('Sepang_PitMergeAsphalt','Sepang_PitLane_Road'):
        p=pts(key)
        faces=model.array(prim(key)['indices']).reshape(-1,3)
        _,mapping=np.unique(np.round(p,4),axis=0,return_inverse=True)
        edges=np.concatenate([faces[:,[i,(i+1)%3]] for i in range(3)])
        _,ii,n=np.unique(np.sort(mapping.ravel()[edges],axis=1),axis=0,return_counts=True,return_index=True)
        ends=edges[ii[n==1]]
        bank={}
        for k in np.unique(ends):
            v=p[k].astype(float)
            _,j=tree.query(v[[0,2]])
            m=arc[j]
            if m<20 or m>arc[-1]-22:continue
            right=P(m,1)-P(m)
            d=(v-P(m))@right
            if abs(d)<3.27 or d>0 and 440<m<801:continue
            side=np.sign(d)
            limit=3.8
            dist,idx=g['route'].query(v[[0,2]])
            r=g['width'](g['stations'][idx])[0]
            if dist<r+.05:continue
            if (v[[0,2]]-g['center'][idx])@right[[0,2]]*side<0:limit=min(limit,dist-r-.025)
            q=v+right*side*limit
            q[1]=land(q)-.09
            bank[k]=(side,v-up*.008,v+right*side*min(.16,limit*.32)-up*.014,q)
        for a,b in ends:
            if a not in bank or b not in bank:continue
            i,x,y,z=bank[a]
            j,u,v,w=bank[b]
            if i!=j:continue
            rect('EdgeSeal',x,u,v,y)
            rect('PitGrass',y,v,w,z)
    exit_paint(g,P,arc)
    for m,key in [(g['data']['pitLane']['limitStartM'],True),(g['data']['pitLane']['limitEndM'],False)]:
        rect('Porcelain',P(m-.16,-3.13,.043),P(m+.16,-3.13,.043),P(m+.16,4.59,.043),P(m-.16,4.59,.043))
        if key:
            for d in [-3.64,5.24]:
                g['speedBoard'](P(m,d,-.026),P(m+.5)-P(m),6,.92,1.05)

def landscape(g):
    scene,sc,land,route,up,panel,spine,frame,pts=(g[k] for k in 'scene sc sepangGround route up panel spine frame pts'.split())
    rng=np.random.default_rng(771)
    lanes=cKDTree(g['lane'][:,[0,2]])
    walls=g['wallIndex']
    def place(s,off):
        a=spine(s)
        x,z=a+frame(np.array([s]))[0]*off
        if route.query([x,z])[0]<min(abs(off)*.8,60) or lanes.query([x,z])[0]<30:return
        if not len(walls.query(sh.LineString([a,[x,z]]),predicate='intersects')):return
        p=np.array([x,-1000.,z])
        p[1]=land(p)
        if p[1]>-100:return p
    # Short broken rows draped over hillside contours, outside the barrier.
    for lo,hi,d in [(535,970,-74),(1160,1330,-89),(1560,1820,74),(3040,3300,-84)]:
        for r in range(9):
            for s in np.arange(lo+rng.random()*9,hi,6.5):
                if rng.random()<.45:continue
                p=place(s,d+np.sign(d)*r*2.1)
                if p is None:continue
                t=spine(s,1)
                q=p+rng.uniform(2.3,5.55)*np.array([t[0],0,t[1]])
                q[1]=land(q)
                if abs(p[1]-q[1])>1.4:continue
                panel('K1Fans',[p-up*.09,q-up*.09,q+up*1.29,p+up*1.29],rng.random(),int(rng.integers(8))/8,np.linalg.norm(q-p)/18,.124)
    # Protect the entire K1 sight cone, including the full width of each crown.
    sight=sh.MultiPoint([g['K'](b,1.18,6.56)[[0,2]] for b in g['bays']]+
                        [spine(s) for s in range(320,440,4)]).convex_hull.buffer(18)
    colors=[(.035,.093,.024),(.058,.126,.032),(.086,.166,.041),(.048,.111,.049)]
    for i,col in enumerate(colors):sc.BITS['Grove'+str(i)]=col
    # Layered broadleaf crowns with a shaded underside and irregular lobes.
    for lo,hi,d in [(460,1480,-138),(1540,1890,138),(1930,2600,-143),(2830,3250,-158),(3310,4040,-130),(4060,4540,-135)]:
        for s in np.arange(lo,hi,5.1):
            for r in range(3):
                p=place(s+rng.uniform(-3,3),d+np.sign(d)*(r*10+rng.uniform(-6,6)))
                if p is None:continue
                if sight.intersects(sh.Point(p[0],p[2])):continue
                h=rng.uniform(7,14)
                scene.beam('PitTrim',p-up,p+up*h,.23)
                for j in range(3):
                    o=p+[rng.uniform(-3,3),h-2*j,rng.uniform(-3,3)]
                    a=rng.uniform(2.8,5.9)
                    phase=rng.uniform(0,6.28)
                    ring=[o+a*np.array([np.cos(t),rng.uniform(-.27,.18),np.sin(t)])*rng.uniform(.8,1.15) for t in phase+np.arange(8)*np.pi/4]
                    rim=[o+a*np.array([.74*np.cos(t),rng.uniform(.34,.67),.74*np.sin(t)]) for t in phase+.3+np.arange(8)*np.pi/4]
                    scene.geo('Grove0',ring+[o-up*a*.54],[[i,(i+1)%8,8] for i in range(8)])
                    scene.geo('Grove'+str(rng.integers(1,4)),ring+rim+[o+up*a*.72],
                              [[i,i+8,(i+1)%8] for i in range(8)]+[[i+8,8+(i+1)%8,(i+1)%8] for i in range(8)]+
                              [[i+8,16,8+(i+1)%8] for i in range(8)])


def exit_paint(g,P,arc):
    # Onboard 54.5–58 s. Two continuous edge lines with a short dashed
    # divider between them. All station estimates are local to this model.
    scene,model,pts,spine,frame,width,at_edge,asphalt=(
        g[k] for k in 'scene model pts spine frame width at_edge exitAsphalt'.split())
    fork=g['ss'][g['exitFork']]
    join=g['ss'][g['exitJoin']]
    # Replace only the downstream portion of the old painted lane edges.
    # Match the sample grid used to clip the asphalt in build-sepang-verges.
    from scipy.interpolate import PchipInterpolator
    grid=np.linspace(0,arc[-1],int(arc[-1]/1.15)+1)
    cut=grid[np.searchsorted(grid,920)]
    origin=P(cut)
    forward=P(cut+1)-origin
    positions=pts('Sepang_PitLimitLine')
    ix=model.array(model.prim('PitLimitLine')['indices']).reshape(-1,3)
    delta=positions[ix].mean(1)-origin
    model.filter_faces('PitLimitLine',(delta@forward<0)|(np.linalg.norm(delta,axis=1)>160))
    def station(p):
        s=g['stations'][g['route'].query(p[[0,2]])[1]]
        for _ in range(3):s+=(p[[0,2]]-spine(s))@spine(s,1)
        return s
    def paint(s,d):
        x,z=spine(s)+frame(np.array([s]))[0]*d
        y=at_edge(s,1)
        p=np.array([x,y,z])
        p[1]=asphalt(p)+.019
        return p
    def limit(s):return width(s)[0]-.105
    def stripe(start,end,mid,thickness=.12):
        pairs=[]
        for s in np.linspace(start,end,int(np.ceil((end-start)/.55))+1):
            d=mid(s)
            pairs.append((paint(s,d-thickness/2),paint(s,d+thickness/2)))
        scene.strip('EdgeWhite',pairs)
    def lane_edge(offset,controls):
        anchors=[]
        for m in [cut,cut+4,cut+10]:
            p=P(m,offset)
            s=station(p)
            anchors.append([s,(p[[0,2]]-spine(s))@frame(np.array([s]))[0]])
        return anchors+controls
    # A solid inner line continues into the straight and ends on the cross-line.
    inner=lane_edge(-3.0125,[(fork,limit(fork)),(221,5.43),(242,4.61),(277,4.55)])
    outer=lane_edge(4.4775,[(fork,15.05),(219,12.12),(237,9.20),(join,limit(join))])
    for points in [inner,outer]:
        x,y=np.array(points).T
        stripe(x[0],x[-1],PchipInterpolator(x,y))
    for s in np.arange(fork+.65,join-.45,1.30):
        stripe(s,min(s+.56,join),limit,.13)
    # The transverse paint is level with the end of the exit guide.
    line=[]
    for ratio in np.linspace(-1,1,39):
        line.append([paint(s,ratio*limit(s)) for s in [276.93,277.07]])
    scene.strip('EdgeWhite',line)
