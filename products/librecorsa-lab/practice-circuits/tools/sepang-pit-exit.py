"""Sepang pit-out cantilever. Onboard reference 00:50.7–00:52.7.
The station of the transverse white line is authoritative for speed control.
Dimensions and the obscured rear structure are model-space estimates.
"""
import math
import numpy as np
from PIL import Image, ImageDraw


def build(g, lane_frame, P, sign, font):
    model, rect, solid, beam, atlas, panel = (
        g[k] for k in ('model','rect','solid','beam','atlas','panel'))
    end = g['data']['pitLane']['limitEndM']
    # Left pier just before the limit board. Keep the passing lane open.
    F = lane_frame(end-5.8, 0)
    def box(*args):
        solid(F,*args)
    box('SignalBezel',-.43,.43,-5.09,-4.18,-.7,7.98)
    box('BridgeSpar',-.49,.49,-5.17,-4.12,-.57,.46)
    for z in (-5.07,-4.21):
        box('BeamFlange',-.449,-.43,z-.017,z+.017,1.29,7.95)
    box('SignalBezel',-.414,.41,-4.21,.21,5.65,7.72)
    box('SignalBezel',-.414,.41,.21,2.44,5.84,7.72)
    box('SignalBezel',-.42,.42,-4.56,-1.61,7.7,7.98)
    for y in (5.85,7.63):
        box('BeamFlange',.41,.478,-4.46,2.42,y,y+.055)
    for z in np.arange(-4.05,2,1.22):
        beam('SteelDark',F(.442,z,5.87),F(.442,z+1.22,7.65),.041)
    # One authored face: chequered inlay, recessed dial and shield with a
    # projecting lower point. Use real side faces for the pointed tip.
    # Woven black fascia with a subtle highlight across the top edge.
    v,u=np.mgrid[:512,:1536]
    weave=(((v//6+u//7)%2)*3+np.cos((v-u)*1.1)*1.5+11*np.exp(-v/109))
    art=Image.fromarray(np.uint8(weave[:,:,None]+[16,17,24]))
    draw=ImageDraw.Draw(art)
    for j in range(9):
        for i in range(4):
            x,y=35+46*i+7*j,22+46*j
            draw.polygon([(x,y),(x+46,y),(x+53,y+46),(x+7,y+46)],
                         fill=('#bcb6b6' if (i+j)%2 else '#30232e'))
    for k in range(5):
        draw.line((301,12+k*7,986,442+k*7),fill='#da2435' if k==2 else '#551820',width=5)
    # Lower-right part of the atlas is the release board.
    draw.rectangle((1024,0,1535,511),fill='#f6f6f4')
    draw.ellipse((1068,44,1492,468),outline='#121117',width=20)
    draw.line((1135,400,1425,112),fill='#101018',width=68)
    atlas('PitOutDial',model.texture(art))
    panel('PitOutDial',[F(-.44,z,h) for z,h in
        [(-4.21,5.67),(.22,5.67),(.22,7.71),(-4.21,7.71)]],0,0,.654,.927)
    shield=Image.new('RGB',(512,512),'#ac1523')
    pen=ImageDraw.Draw(shield)
    for k,col in [(0,'#c61527'),(10,'#090b12'),(46,'#ffffff'),(55,'#00604c')]:
        pen.polygon([(k,k),(511-k,k),(511-k,382-.55*k),(256,511-k),(k,382-.55*k)],fill=col)
    pen.polygon([(55,222),(456,222),(456,351),(256,456),(55,351)],fill='#c51c2b')
    pen.text((256,138),'TAG',font=font(160),fill='white',anchor='mm')
    pen.text((256,281),'HEUER',font=font(110),fill='white',anchor='mm')
    # Trim the mesh to its pentagonal contour. A rectangular alpha card
    # picks up a thin horizontal ghost of the upper edge in distant mips.
    atlas('PitOutShield',model.texture(shield))
    outline=[(0,7.73),(2.46,7.73),(2.46,5.81),(1.23,5.16),(0,5.81)]
    g['scene'].geo('PitOutShield',[F(-.546,z,y) for z,y in outline],[[0,1,2],[0,2,3],[0,3,4]])
    g['atlasUV']['PitOutShield'].extend((.003+.994*z/2.46,.003+.994*(7.73-y)/2.57)
                                         for z,y in outline)
    g['load']('sepang-exit-detail').detail(g,F)
    # The release sign sits on the left verge. Both banks are supported
    # from the wall. The existing game-controlled lamp is the live optic.
    F=lane_frame(end,0)
    box('SteelLight',-.12,.18,-3.775,-3.17,-.08,.91)
    panel('PitOutDial',[F(-.14,z,y) for z,y in
        [(-3.775,.07),(-3.17,.07),(-3.17,.9),(-3.775,.9)]],.67,.004,.328,.99)
    box('Chrome',.19,.28,-4.21,-4.11,.7,3.76)
    box('Chrome',.19,.28,-4.2,-2.38,3.69,3.76)
    Z,Y=-2.39,2.58
    for z in (Z-.51,Z):
        box('ExitGraphite',-.082,.178,z-.189,z+.189,2.324,3.646)
        for side in (-.203,.203):
            box('ExitGraphite',-.101,-.085,z+side-.013,z+side+.013,2.401,3.57)
        for h in (2.371,3.586):
            box('BeamFlange',-.1,-.085,z-.198,z+.198,h,h+.012)
        for h in (2.78,3.18):
            box('ExitGraphite',-.103,-.09,z-.216,z+.216,h,h+.017)
        box('SteelDark',.19,.25,z-.032,z+.032,2.61,3.71)
        box('SignalBezel',-.09,.19,z-.221,z+.221,2.36,3.61)
        for y in (Y,Y+.4,Y+.8):
            for a in np.arange(16)*math.pi/8:
                def lens(t,r,x):
                    return F(x,z+r*math.cos(t),y+r*math.sin(t))
                b=a+math.pi/8
                rect('BeamFlange',lens(a,.153,-.106),lens(b,.153,-.106),lens(b,.17,-.106),lens(a,.17,-.106))
                rect('ExitGraphite',lens(a,.134,-.103),lens(b,.134,-.103),lens(b,.153,-.106),lens(a,.153,-.106))
                if a<math.pi:
                    rect('SignalBezel',lens(a,.17,-.106),lens(b,.17,-.106),lens(b,.17,-.26),lens(a,.17,-.26))
    name='PITWALL_PIT_EXIT_LAMP'
    node=model.nodes[name]
    prim=g['prim'](name)
    pos=np.array([F(-.115,Z,Y)]+[F(-.115,Z+.151*math.cos(t),Y+.151*math.sin(t))
                                 for t in np.arange(16)*math.pi/8])
    model.overwrite(prim['attributes']['POSITION'],pos)
    if 'NORMAL' in prim['attributes']:
        model.overwrite(prim['attributes']['NORMAL'],np.tile(F(-1,0,0)-F(0,0,0),(17,1)))
    node.setdefault('extras',{}).update(redOffsetY=.8,stationM=end)
    model.doc['materials'][prim['material']].update(emissiveFactor=[.03,1,.25])
    g['mat'](name).update(baseColorFactor=[.012,.7,.17,1])
    g['hide'](*('PITWALL_PIT_EXIT_'+n for n in ('POST','SIGN','INSCRIPTION')))
    # Painted right margin continues past the garages. Follow the grade
    # rather than using the horizontal frame of the sign for the roadway.
    for m in np.arange(end-21,end,1):
        rect('PitDeck',P(m,3.81,.031),P(m+1,3.81,.031),P(m+1,5.93,.031),P(m,5.93,.031))
        # End the service apron at the outboard barrier.
        if m<end-3:
            rect('PitDeck',P(m,5.93,.031),P(m+1,5.93,.031),P(m+1,16.8,.031),P(m,16.8,.031))
        rect('EdgeSeal',P(m,-3.89,.019),P(m+1,-3.89,.019),P(m+1,-3.22,.019),P(m,-3.22,.019))
    for j,a in enumerate(np.arange(end-21,end,7)):
        b=a+7
        for z in (2.04,3.71):
            rect('Porcelain',P(a,z,.045),P(b,z,.045),P(b,z+.10,.045),P(a,z+.10,.045))
        sign(('blue','green','tag')[j],P(b,3.71,.045),P(a,3.71,.045),P(a,2.14,.045),P(b,2.14,.045))
    for a,b in zip(np.arange(end-28,end,4),np.arange(end-24,end+1,4)):
        b=min(b,end-.45)
        sign('tag',P(a,-3.79,.02),P(b,-3.79,.02),P(b,-3.79,1.24),P(a,-3.79,1.24))


    for a,b in zip(np.arange(end,end+21,4),np.arange(end+4,end+25,4)):
        sign('tag',P(a,-3.825,.015),P(b,-3.825,.015),P(b,-3.825,1.24),P(a,-3.825,1.24))
