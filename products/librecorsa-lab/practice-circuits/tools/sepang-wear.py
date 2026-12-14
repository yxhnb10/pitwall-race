"""Surface detail for the Sepang model. Distances are metres on the practice route."""
import numpy as np
from scipy.ndimage import gaussian_filter, gaussian_filter1d
from PIL import Image, ImageDraw

def loads(g):
    road=g['road']
    speed=np.array([x['v'] for x in g['data']['samples']])/3.6
    # Longitudinal demand from d(v²/2)/ds. The authored reference has no brake pedal channel.
    def blur(x,sigma):return gaussian_filter1d(x,sigma,mode='wrap')
    v2=blur(speed**2,2)
    decel=(np.roll(v2,1)-np.roll(v2,-1))/(4*road.L/len(speed))
    braking=blur(np.clip(decel/33,0,1),2)
    t=road.xz(road.s,1);d=road.xz(road.s,2)
    k=(t[:,0]*d[:,1]-t[:,1]*d[:,0])/np.maximum(.1,np.linalg.norm(t,axis=1)**3)
    corner=blur(np.clip(abs(k)*v2/35,0,1),2.4)
    return braking,corner

def kerb_texture(grit):
    # Oriented along the kerb. Local seam wear and broken paint at the loaded crest.
    h,w=grit.shape
    y,x=np.mgrid[:h,:w]
    def noise(s):
        f=gaussian_filter(grit,s,mode='wrap')
        return f/f.std()
    wear=np.exp(-((y-39)/33)**2)
    pits=noise(.86)+.64*noise((2,9))
    seam=np.minimum(x%128,128-x%128)
    tone=.96+.056*grit+.031*noise((.7,14))-.18*np.exp(-(seam/1.2)**2)
    tone-=wear*(.05+.19*np.clip(noise((1.6,44))-.5,0,1))
    chips=(pits>2.9-.85*wear-.48*(seam<6))
    return Image.fromarray(np.uint8(np.clip(np.where(chips,132+grit*11,247*tone)[:,:,None]*[1,.996,.98],0,255)))

def marks(g):
    road,rows,pavement,panel=[g[k] for k in ('road','data','pavement','panel')]
    brake,bend=loads(g)
    line=np.array([x['ro'] for x in rows['samples']])
    rand=np.random.default_rng(1912)
    # Four lanes of a shared atlas. Alpha isolates tyre pickup, resurfacing and loose rubber.
    v,u=np.mgrid[0:1024,0:256]
    atlas=np.zeros((1024,1024,4),dtype='u1')
    def noise(s):
        f=gaussian_filter(rand.normal(size=v.shape),s,mode='wrap')
        return f/f.std()
    def ink(i,c,a):
        tile=atlas[:,i*256:(i+1)*256]
        tile[:,:,:3]=c
        tile[:,:,3]=np.clip(a,0,255)
    taper=np.sin(v*np.pi/1024)**.8
    groove=noise((22,1.2))
    ink(0,[15,14,17],taper*np.exp(-((u-128)/72)**4)*(32+11*groove+6*noise(.6)))
    ink(1,[26,24,25],taper*np.exp(-((u-128)/73)**2)*(23+8*groove+6*noise(1)))
    d=np.minimum.reduce([u-18,237-u,v*.3-14,292-v*.3])+noise(2)*.95+noise(12)*1.6
    ink(2,[26,26,28],(d>0)*(36+noise(.58)*6+3*noise((24,2))+46*np.exp(-(d/1.35)**2)))
    crumbs=Image.new('L',(256,1024));draw=ImageDraw.Draw(crumbs)
    for _ in range(1200):
        x,y=rand.normal(128,42),rand.uniform(0,1024)
        r=rand.uniform(.65,2.75)
        if 8<x<248:draw.ellipse((x-r,y-r,x+r,y+1.72*r),fill=int(rand.integers(65,200)))
    ink(3,[18,16,17],np.asarray(crumbs)*taper)
    g['atlas']("Tyremarks",g['model'].texture(Image.fromarray(atlas)))
    # Follow the actual five pavement columns. No new collider or track width changes.
    def strip(a,b,offset,half,kind):
        s=np.linspace(a,b,int(np.ceil((b-a)/1.3))+1)
        centre=offset(s) if callable(offset) else np.full_like(s,offset)
        width=road.interp(road.width,s)*.5
        centre=np.clip(centre,-width+half+.32,width-half-.32)
        def rail(dist):
            c=2+2*dist/width
            i=c.astype(int)
            z=np.stack([np.interp(s,road.dense,col) for col in pavement[:,:,1].T],axis=1)
            y=z[np.arange(len(i)),i]+(c-i)*np.diff(z,axis=1)[np.arange(len(i)),i]
            xz=road.offsets(s,dist)
            return np.c_[xz[:,0],y+.007+(3-kind)*.0007,xz[:,1]]
        l,r=rail(centre-half),rail(centre+half)
        n=len(s)-1
        for i in range(n):
            panel("Tyremarks",[l[i],r[i],r[i+1],l[i+1]],kind/4+.003,1-(i+1)/n,.244,1/n)
    # Brake and exit ribbons use paired wheel paths with varied placement. Keep the pit branch clean.
    for t in rows['turns']:
        s=t['sApprox']
        nearby=(road.s>=s-165)&(road.s<s+15)
        effort=brake[nearby].max()
        grip=bend[nearby].max()
        side=1 if t['direction']=='right' else -1
        if effort>.15:
            lead=road.s[nearby][np.argmax(brake[nearby])]
            a=min(s-28,lead-25-45*effort)
            b=min(s+37,lead+92)
            strip(a,b,lambda u:road.interp(line,u),1.77,1)
            for j in range(1+int(effort>.56)):
                drift=rand.uniform(-.42,.42)
                for wheel in (-.84,.84):
                    strip(a+rand.uniform(0,14),b-rand.uniform(4,18),
                          lambda u:road.interp(line,u)+wheel+drift+.16*np.sin(u*.043),.29+.11*j,0)
        if grip>.15:
            strip(s-10,s+67,lambda u:-side*(road.interp(road.width,u)*.5-1.26),.91,3)
    # Illustrative milled repairs, short joins and sealed cuts away from timing, grid and pit markings.
    for a,b,lat,half in [(338,344,-4.4,1.22),(612,625,3.8,1.65),(1149,1155,-2.4,1.68),
                         (1758,1767,4.9,.89),(2120,2133,-3.5,1.1),(2570,2575,4.4,1.05),
                         (2774,2783,-1.3,1.49),(3155,3161,-3.2,1.38),(3510,3514,2.6,.89),
                         (3887,3895,-4.3,1.3),(4415,4429,2.7,1.8),(4691,4698,-4.45,.76)]:
        strip(a,b,lat,half,2)
    print("Road detail",len(g["atlasUV"]["Tyremarks"])//4,"quads, peak brake",round(float(brake.max()),3))

def wear(g,colors):
    road=g['road']
    brake,corner=loads(g)
    offset=np.array([s["ro"] for s in g["data"]["samples"]])
    for label in ['Sepang_PaintRed','Sepang_PaintWhite']:
        # Both colours use the same station coordinates so tyre scrub crosses stripe boundaries.
        uv=g['prim'](label)['attributes']['TEXCOORD_0']
        acc=g['doc']['accessors'][uv]
        buf=g['doc']['bufferViews'][acc['bufferView']]
        s,v=np.frombuffer(g['model'].data,'<f4',2*acc['count'],buf.get('byteOffset',0)+acc.get('byteOffset',0)).reshape(-1,2).T.copy()
        p=g['pts'](label)[:,[0,2]]
        left=road.xz(s,1)
        sign=np.sign(np.sum((p-road.xz(s))*left[:,[1,0]]*[-1,1],axis=1))
        gap=road.interp(road.width,s)*.5-sign*road.interp(offset,s)
        traffic=np.exp(-np.maximum(0,gap-1.2)/1.85)
        wear=traffic*(.31+.48*road.interp(corner,s)+.21*road.interp(brake,s))
        track=np.exp(-((v-.27)/.32)**2)
        abrasion=wear*track*(.48+.085*np.sin(s*1.06)+.064*np.sin(s*2.52))
        colors(label,(.993-abrasion)[:,None]*[1,.998,.993])

