"""Append an original, visual-only Sepang complex to the frozen practice circuit."""
import hashlib
import json
import math
import random
import struct
from collections import defaultdict
from pathlib import Path

import numpy as np


ROOT = Path(__file__).resolve().parent
SOURCE = ROOT / 'sepang_practice'
OUT = ROOT / 'scenery-refined'
BITS = {
    'Concrete': (.34, .32, .285), 'Footing': (.22, .213, .19), 'Stair': (.234, .221, .199),
    'Membrane': (.80, .865, .86), 'Membrane_Light': (.92, .934, .90), 'Tower_Petal': (.825, .87, .845),
    'Steel': (.535, .58, .57), 'Dark_Steel': (.12, .15, .145), 'Mesh_Rail': (.295, .348, .34),
    'Seats_Teal': (.047, .41, .36), 'Seats_Blue': (.051, .18, .34), 'Seats_Ivory': (.61, .665, .61),
    'Seats_Red': (.52, .076, .037), 'Seats_Gold': (.565, .32, .064), 'Seats_Green': (.165, .405, .16),
    'Crowd_White': (.71, .76, .72), 'Crowd_Blue': (.09, .207, .43), 'Crowd_Red': (.55, .096, .06),
    'Crowd_Dark': (.086, .104, .101), 'Crowd_Warm': (.52, .25, .104), 'Crowd_Skin': (.433, .297, .181),
    'Pit_Apron': (.126, .129, .126), 'Pit_Plaza': (.202, .205, .188), 'Pit_Paint': (.676, .72, .691),
    'Pit_Back': (.287, .296, .272), 'Pit_Trim': (.594, .625, .60), 'Pit_Inside': (.039, .048, .051),
    'Pit_Glass': (.072, .212, .249), 'Pit_Glass_Band': (.115, .30, .317), 'Pit_Sign': (.046, .426, .377),
    'Barrier_Body': (.436, .459, .446), 'Barrier_Side': (.315, .335, .334), 'Barrier_Top': (.583, .613, .60),
    'Barrier_Joint': (.207, .243, .232), 'Barrier_Rail': (.452, .527, .502), 'Timing_Wall': (.278, .334, .326),
}


class Scene:
    def __init__(self, raw):
        self.parts = defaultdict(lambda: ([], []))
        self.L = raw['metadata']['lengthMeters']
        self.s = np.array([d['s'] for d in raw['samples']] + [self.L])
        self.p = np.array([d['p'] for d in raw['samples']] + [raw['samples'][0]['p']])
        self.t = np.array([d['t'] for d in raw['samples']] + [raw['samples'][0]['t']])
        self.wall = np.array([[d['wL'], d['wR']] for d in raw['samples']] + [[raw['samples'][0]['wL'], raw['samples'][0]['wR']]])
        self.rng = random.Random(2607)

    def sample(self, s):
        p = np.array([np.interp(s % self.L, self.s, self.p[:, i]) for i in range(3)])
        t = np.array([np.interp(s % self.L, self.s, self.t[:, i]) for i in range(3)])
        r = np.array([-t[2], 0., t[0]])
        return p, r / np.linalg.norm(r)

    def at(self, s, lateral, y):
        p, r = self.sample(s)
        return p + lateral * r + [0, y, 0]

    def geo(self, name, pts, faces):
        p, f = self.parts[name]
        offset = len(p)
        p.extend(np.asarray(pts, float).tolist())
        f.extend((np.asarray(faces, dtype=int) + offset).tolist())

    def quad(self, name, points):
        self.geo(name, points, [[0, 1, 2], [0, 2, 3]])

    def strip(self, name, pairs):
        for a, b in zip(pairs, pairs[1:]):
            self.quad(name, [a[0], a[1], b[1], b[0]])

    def box(self, name, s0, s1, a, b, lo, hi):
        e = [self.at(s, d, y) for y in (lo, hi) for s, d in [(s0,a),(s0,b),(s1,b),(s1,a)]]
        self.world_box(name, e)

    def world_box(self, name, vertices):
        for q in [(3,2,1,0),(4,5,6,7),(0,1,5,4),(1,2,6,5),(2,3,7,6),(3,0,4,7)]:
            self.quad(name, [vertices[i] for i in q])

    def beam(self, name, a, b, radius):
        a, b = np.asarray(a), np.asarray(b)
        axis = (b - a) / np.linalg.norm(b - a)
        side = np.cross(axis, [0, 1, 0] if abs(axis[1]) < .9 else [1, 0, 0])
        side *= radius / np.linalg.norm(side)
        perp = np.cross(axis, side)
        self.world_box(name, [p + sx * side + sy * perp for p in (a,b) for sx,sy in [(-1,-1),(1,-1),(1,1),(-1,1)]])

    def grandstand(self, first, last, face, palette):
        # Both grandstands face their own track: positive width is rearwards into the shared landscaped mall.
        d = lambda offset: face * (20.0 + offset)
        for i, mid in enumerate(np.linspace(first + 12, last - 12, round((last-first)/26))):
            a, b = mid - 12.1, mid + 12.1
            self.box('Footing', a, b, d(-.6), d(25.5), -.6, 1.03)
            for row in range(14):
                j = row * 1.29
                h = 1.20 + row * .54
                self.box('Stair', a, b, d(j), d(j + 1.29), h - .60, h)
                tone = palette[(row // 4 + i // 3) % len(palette)]
                self.box(tone, a + .52, b - .55, d(j + .56), d(j + .99), h + .03, h + .34)
                self.box(tone, a + .52, b - .55, d(j + .94), d(j + 1.09), h + .33, h + .59)
                for s in np.arange(a + 1.0, b - 1.0, .75):
                    if self.rng.random() > .16:
                        continue
                    top = h + self.rng.uniform(.83, 1.06)
                    person = self.rng.choice(('Crowd_White','Crowd_Blue','Crowd_Dark','Crowd_Red','Crowd_Warm'))
                    body = [self.at(s + a, d(j + q), yy) for a,q,yy in
                            [(-.16,.52,h+.31),(.16,.52,h+.31),(.19,.60,top),(-.19,.60,top),(.15,.76,top),(-.15,.76,top)]]
                    self.geo(person, body, [[0,1,2],[0,2,3],[3,2,4],[3,4,5]])
                    self.quad('Crowd_Skin', [self.at(s+a,d(j+.62),top+b) for a,b in
                                             [(-.10,0),(.10,0),(.085,.21),(-.085,.21)]])
            self.box('Concrete', a, b, d(18.0), d(24.5), 1.15, 8.4)
            self.box('Dark_Steel', a, b, d(23.8), d(24.8), 8.4, 8.65)

            # Scalloped double-curved palm bays, tapering to each support joint and overhanging the lower rows.
            def roof(u, v):
                petal = math.sin(math.pi * u) ** .74
                return self.at(mid + (u - .5) * (22.6 + 2.8 * v), d(25.4 - v * (23.4 + 6.4 * petal)),
                    14.5 - 4.0 * v + 1.45 * math.sin(math.pi * v) * petal + .70 * petal * (1 - v))

            for k in range(12):
                u, us = k / 12, (k + 1) / 12
                for j in range(7):
                    v = j / 7
                    self.quad('Membrane_Light' if i % 2 else 'Membrane', [roof(u,v),roof(u,v+1/7),roof(us,v+1/7),roof(us,v)])
            for u in (0., .5, 1.):
                last_rib = roof(u, 0)
                for v in (.2,.4,.6,.8,1.):
                    bend = roof(u, v)
                    self.beam('Steel', last_rib, bend, .062)
                    last_rib = bend
            for s in (a + .45,b - .45):
                self.beam('Dark_Steel', self.at(s,d(19.4),1.04), self.at(s,d(23.2),14.45), .27)
                self.beam('Dark_Steel', self.at(s,d(23.2),14.38), self.at(s,d(10.8),11.95), .12)
            self.beam('Steel', self.at(a,d(-.3),1.40), self.at(b,d(-.3),1.40), .15)

    def tower(self):
        origin = self.at(-617, -41.0, 0)
        def r(a, radius, y):
            return origin + [radius * math.cos(a), y, radius * math.sin(a)]
        for roof_i, (rmax, base, petal_h) in enumerate([(19.8,13.0,2.3),(16.7,16.1,2.7),(12.2,19.5,3.0)]):
            for k in range(96):
                a, b = 2 * np.pi * np.array([k,k+1]) / 96
                petal = lambda x: (math.sin(6 * x) + 1.0) * .5
                radius = lambda q: rmax * (.81 + .19 * petal(q))
                h = lambda q: base + petal_h * petal(q)
                self.quad('Tower_Petal', [r(a,1.4,base + 2.4),r(b,1.4,base + 2.4),r(b,radius(b),h(b)),r(a,radius(a),h(a))])
        for k in range(10):
            a = k * 2 * np.pi / 10
            self.beam('Steel', r(a,4.0,0),r(a,4.2,13.3),.25)
            self.beam('Steel', r(a,4.2,10.7),r(a,15.6,13.3),.12)
        for k in range(32):
            a, b = k * 2 * np.pi / 32, (k + 1) * 2 * np.pi / 32
            self.quad('Concrete', [r(a,12,0),r(b,12,0),r(b,12,2.9),r(a,12,2.9)])

    def pit_building(self):
        # Thirty-three visually distinct bays, the real-size 8 m module and a projecting three-tier glazed face.
        set_back = 8.0
        def structure(material, a, b, c, d, y0, y1):
            self.box(material,a,b,c-set_back,d-set_back,y0,y1)
        end = -253 + 33 * 8
        for i in range(33):
            a = -253 + 8 * i
            b = a + 8
            structure('Pit_Back',a,b,46.4,63.1,-.8,3.3)
            structure('Pit_Inside',a+.42,b-.27,38.0,46.55,-.1,3.12)
            structure('Concrete',a,b,35.3,36.0,-.8,3.5)
            structure('Pit_Trim',a,b,31.8,64.1,3.42,3.92)
            structure('Pit_Glass',a,b,35.1,61.5,3.92,6.62)
            structure('Steel',a+.20,a+.33,34.96,35.12,3.9,6.69)
            structure('Pit_Glass_Band',a,b,34.95,35.22,4.17,4.94)
            structure('Pit_Trim',a,b,32.3,64.1,6.62,7.12)
            structure('Pit_Glass',a,b,37.0,60.5,7.12,9.72)
            structure('Dark_Steel',a+.20,a+.37,36.96,37.15,7.13,9.78)
            structure('Pit_Trim',a,b,34.1,64.1,9.72,10.5)
            structure('Pit_Sign' if 10 <= i <= 24 else 'Steel',a,b,34.1,34.4,9.78,10.22)
            if i % 3 == 0:
                structure('Pit_Back',a+1.5,b-1.35,47.2,56.5,10.5,11.45)
        for a, b in [(-322.5,-253),(end,23.1)]:
            for x0, x1 in zip(np.linspace(a,b,12)[:-1],np.linspace(a,b,12)[1:]):
                structure('Pit_Back',x0,x1,37.8,62.5,-.8,3.6)
                structure('Pit_Glass',x0,x1,35.1,62.5,3.6,9.6)
                structure('Pit_Trim',x0,x1,34.0,63.5,6.70,7.02)
                structure('Pit_Trim',x0,x1,33.1,64.5,9.6,10.15)
        self.strip('Pit_Apron', [(self.at(s,16.7,-.035),self.at(s,27.55,-.048)) for s in np.arange(-345,54,2.5)])
        self.strip('Pit_Plaza', [(self.at(s,55.5,-.14),self.at(s,74.5,-.17)) for s in np.arange(-322,29,4)])
        self.strip('Pit_Paint', [(self.at(s,20.7,-.021),self.at(s,20.87,-.021)) for s in np.arange(-334,43,2.5)])
        for s in np.arange(-253,end,8):
            self.quad('Pit_Paint', [self.at(s,22.6,-.023),self.at(s,26.8,-.024),
                                    self.at(s+.14,26.8,-.024),self.at(s+.14,22.6,-.023)])

    def wall_blocks(self, first, last, side, front):
        column = 0 if side < 0 else 1
        def edge(s): return side * np.interp(s % self.L, self.s, self.wall[:,column])
        def p(s, inset, y): return self.at(s, edge(s) + inset * side, y)
        # Visible inner face is aligned to the frozen physics wall. Cap thickness and fence go outwards.
        for a, b in zip(np.linspace(first,last,math.ceil((last-first)/5.0)+1)[:-1],np.linspace(first,last,math.ceil((last-first)/5.0)+1)[1:]):
            self.world_box('Barrier_Body', [p(s,d,y) for y in (-.07,.85) for s,d in [(a,-.018),(a,.44),(b,.44),(b,-.018)]])
            self.world_box('Barrier_Top', [p(s,d,y) for y in (.85,1.13) for s,d in [(a,.09),(a,.44),(b,.44),(b,.09)]])
            self.quad('Barrier_Joint', [p(a,-.004,.05),p(a+.032,-.004,.05),p(a+.032,-.004,.82),p(a,-.004,.82)])
            if front:
                self.beam('Barrier_Rail',p(a,.29,1.12),p(a,.34,2.75),.049)
                for y in (1.39,2.02,2.64):
                    self.beam('Mesh_Rail',p(a,.33,y),p(b,.33,y),.012)
                for d in (1.,2.,3.,4.):
                    k = a + d
                    if k < b:
                        self.quad('Mesh_Rail',[p(k-.012,.33,1.15),p(k+.012,.33,1.15),p(k+.012,.33,2.68),p(k-.012,.33,2.68)])


def unpack(path):
    data = path.read_bytes()
    magic, version, total = struct.unpack_from('<4sII', data)
    assert magic == b'glTF' and version == 2 and total == len(data)
    n, tag = struct.unpack_from('<I4s', data, 12)
    m, btag = struct.unpack_from('<I4s', data, 20+n)
    assert tag == b'JSON' and btag == b'BIN\0'
    return json.loads(data[20:20+n]), data[28+n:28+n+m]


def write(path, j, blob):
    j['buffers'][0]['byteLength'] = len(blob)
    js = json.dumps(j,separators=(',',':')).encode()
    js += b' ' * (-len(js) % 4)
    blob.extend(b'\0' * (-len(blob) % 4))
    path.write_bytes(struct.pack('<4sII',b'glTF',2,28+len(js)+len(blob)) + struct.pack('<I4s',len(js),b'JSON') + js +
                     struct.pack('<I4s',len(blob),b'BIN\0') + blob)


def model(j, blob, scene):
    root = next(n for n in j['nodes'] if n['name'] == 'Track_Model')

    def put(data, component, kind, target):
        blob.extend(b'\0' * (-len(blob) % 4))
        view = len(j['bufferViews'])
        length = data.nbytes
        j['bufferViews'].append(dict(buffer=0,byteOffset=len(blob),byteLength=length,target=target))
        blob.extend(data.tobytes())
        s = dict(bufferView=view,componentType=component,type=kind,count=len(data))
        if kind == 'VEC3':
            s.update(min=data.min(0).tolist(),max=data.max(0).tolist())
        j['accessors'].append(s)
        return len(j['accessors'])-1

    result = {}
    for name,(pp,ff) in scene.parts.items():
        p, f = np.array(pp,dtype='<f4'), np.array(ff,dtype='<u4')
        e = np.cross(p[f[:,1]]-p[f[:,0]],p[f[:,2]]-p[f[:,0]])
        norm=np.zeros_like(p)
        for k in range(3): np.add.at(norm,f[:,k],e)
        norm /= np.maximum(1e-8,np.linalg.norm(norm,axis=1,keepdims=True))
        ix = put(f.flatten().astype('<u2') if len(p)<=65535 else f.flatten(),5123 if len(p)<=65535 else 5125,'SCALAR',34963)
        xyz = put(p,5126,'VEC3',34962)
        normal = put(norm,5126,'VEC3',34962)
        mat = len(j['materials'])
        j['materials'].append(dict(name='Sepang_' + name,doubleSided=True,pbrMetallicRoughness=dict(
            baseColorFactor=[*BITS[name],1],roughnessFactor=.86,metallicFactor=0)))
        mesh = len(j['meshes'])
        j['meshes'].append(dict(name='Sepang_' + name,primitives=[dict(indices=ix,attributes={'POSITION':xyz,'NORMAL':normal},material=mat)]))
        root['children'].append(len(j['nodes']))
        j['nodes'].append(dict(name='Sepang_' + name,mesh=mesh,extras={'castShadow': not name.startswith(('Crowd_','Mesh_','Barrier_'))}))
        result[name] = dict(triangles=len(f), bounds=[p.min(0).tolist(),p.max(0).tolist()])
    return result


def sha(b): return hashlib.sha256(b).hexdigest()


if __name__ == '__main__':
    path = SOURCE / 'sepang_practice.glb'
    track_bytes = (SOURCE / 'track_data.json').read_bytes()
    assert sha(path.read_bytes()) == 'bd9f0127e956da3b7913c8ddd0d9ccae9da88aa81409ba393001f18885ecf8c8'
    assert sha(track_bytes) == 'c38329de1ca1bc1cca3b35e2bbef79f8fb7f68149c3cb1a6b8b29128c274027a'
    raw = json.loads(track_bytes)
    s = Scene(raw)
    s.grandstand(-540,59,-1,('Seats_Teal','Seats_Ivory','Seats_Teal','Seats_Blue','Seats_Gold'))
    s.grandstand(4140,4745,-1,('Seats_Red','Seats_Ivory','Seats_Green','Seats_Teal','Seats_Gold'))
    s.tower()
    s.pit_building()
    for sign in (-1,1):
        s.wall_blocks(-584,283,sign,True)
        s.wall_blocks(4025,4825,sign,False)
    j, original = unpack(path)
    OUT.mkdir(exist_ok=True)
    result = model(j, (blob := bytearray(original)), s)
    target = OUT / path.name
    write(target,j,blob)
    old, old_bin = unpack(path)
    new, new_bin = unpack(target)
    assert original == old_bin == new_bin[:len(original)]
    for field in ('accessors','bufferViews','meshes','materials'):
        assert old[field] == new[field][:len(old[field])]
    colliders = [i for i,n in enumerate(old['nodes']) if n.get('extras',{}).get('hidden')]
    assert all(old['nodes'][i] == new['nodes'][i] for i in colliders)
    assert all(not n.get('extras',{}).get('collider') and not n['name'].startswith('Track_Surface_') for n in new['nodes'][len(old['nodes']):])
    (OUT / 'track_data.json').write_bytes(track_bytes)
    entry = json.loads((ROOT / 'entry.json').read_bytes())
    entry['hashes'][path.name] = sha(target.read_bytes())
    (OUT / 'entry.json').write_text(json.dumps(entry,indent=2,ensure_ascii=False),encoding='utf8')
    proof = dict(originalModelSHA256=sha(path.read_bytes()), refinedModelSHA256=sha(target.read_bytes()),
        unchangedTrackDataSHA256=sha(track_bytes), unchangedOriginalBufferBytes=len(original),
        unchangedNodes=[old['nodes'][i]['name'] for i in colliders], visualOnly=len(result), added=result)
    (OUT / 'scenery-proof.json').write_text(json.dumps(proof,indent=2),encoding='utf8')
    print(json.dumps({k:v for k,v in proof.items() if k != 'added'},ensure_ascii=False))
