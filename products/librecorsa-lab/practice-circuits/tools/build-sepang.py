"""PITWALL Sepang practice scenery from published geographic data, in LibreCorsa's metre/Y-up convention."""
from pathlib import Path
import hashlib
import json
import os
import struct
import sys

import numpy as np
from scipy.ndimage import gaussian_filter1d, map_coordinates
from scipy.spatial import cKDTree
from PIL import Image

BASE = Path(__file__).resolve().parent
SOURCE = BASE / 'source'
TRACK = 'sepang_practice'
OUT = BASE / TRACK
UPSTREAM = Path(os.environ.get('PITWALL_LIBRECORSA_CONVERTER_DIR', BASE.parent / 'ac-track-import-research' / 'upstream'))
sys.path.insert(0, str(UPSTREAM / 'scripts' / 'tracks'))
import build_track as bt
import centreline as cl


def read_geojson():
    data = json.loads((SOURCE / 'my-1999.geojson').read_text(encoding='utf8'))
    feature = data['features'][0] if data['type'] == 'FeatureCollection' else data
    return np.asarray(feature['geometry']['coordinates'], dtype=float)


def fit_georef(xz):
    geo = read_geojson()
    start = geo[0]
    metre = np.array([111319.491 * np.cos(np.deg2rad(start[1])), -110574.4])
    geo = (geo - start) * metre
    geo, _ = cl.resample_closed(geo[:-1] if np.allclose(geo[0], geo[-1], atol=1e-5) else geo, 1.5)
    tree = cKDTree(geo)
    r, o = np.eye(2), np.zeros(2)
    for _ in range(20):
        aligned = xz @ r + o
        nearest = geo[tree.query(aligned)[1]]
        u, _, vh = np.linalg.svd((xz - xz.mean(0)).T @ (nearest - nearest.mean(0)))
        r = u @ np.diag([1, np.linalg.det(u @ vh)]) @ vh
        o = nearest.mean(0) - xz.mean(0) @ r
    residual = tree.query(xz @ r + o)[0]
    assert np.sqrt(np.mean(residual ** 2)) < 13.0, 'Mismatch between open centreline and WGS84 reference'
    return lambda p: start + ((p @ r + o) / metre), float(np.sqrt(np.mean(residual ** 2)))


def dem_sampler():
    tile = Path(os.environ.get('PITWALL_SEPANG_DEM', BASE.parent / 'sepang-dem' / 'sepang-n02e101-dem.tif'))
    with Image.open(tile) as raster:
        image = np.asarray(raster, dtype=np.float32)
        assert image.shape == (3600, 3600)

    def elevation(lonlat):
        lon, lat = np.asarray(lonlat).T
        assert np.all((101 <= lon) & (lon <= 102) & (2 <= lat) & (lat <= 3))
        values = map_coordinates(image, np.array([(3 - lat) * 3600 - .5, (lon - 101) * 3600 - .5]), order=1)
        assert np.all((-10 <= values) & (values <= 160))
        return values.astype(float)

    return elevation


def source_line(xz, right, width):
    line = np.loadtxt(SOURCE / 'Sepang-raceline.csv', delimiter=',') * [1, -1]
    nearest = cKDTree(line).query(xz, k=5)[1]
    tangent = cl.tangents(xz)
    offsets = []
    for p, fwd, rgt, candidates in zip(xz, tangent, right, nearest):
        cross = []
        for i in {q for i in candidates for q in ((i - 1) % len(line), i)}:
            a, b = line[i], line[(i + 1) % len(line)]
            d = b - a
            projection = d @ fwd
            if projection <= .6 * np.linalg.norm(d):
                continue
            t = (p - a) @ fwd / projection
            if 0 <= t <= 1:
                cross.append((a + t * d - p) @ rgt)
        offsets.append(min(cross, key=abs) if cross else (line[candidates[0]] - p) @ rgt)
    return np.clip(gaussian_filter1d(np.asarray(offsets), 1.4, mode='wrap'), 1.20 - width / 2, width / 2 - 1.20)


def build_glb(items, out):
    j = dict(asset={'version': '2.0', 'generator': 'PITWALL Sepang Practice builder'},
             scene=0, scenes=[{'nodes': [0]}], nodes=[{'name': 'Track_Model', 'children': []}],
             meshes=[], materials=[], accessors=[], bufferViews=[])
    data = bytearray()

    def accessor(array, component, tag, target):
        while len(data) % 4:
            data.append(0)
        b = array.tobytes()
        i = len(j['bufferViews'])
        j['bufferViews'].append(dict(buffer=0, byteOffset=len(data), byteLength=len(b), target=target))
        data.extend(b)
        a = dict(bufferView=i, componentType=component, type=tag, count=len(array))
        if target == 34962 and tag == 'VEC3':
            a.update(min=array.min(0).tolist(), max=array.max(0).tolist())
        j['accessors'].append(a)
        return len(j['accessors']) - 1

    for name, p, f, color, extras in items:
        p, f = np.asarray(p, dtype='<f4'), np.asarray(f, dtype='<u4').reshape(-1, 3)
        norm = np.cross(p[f[:, 1]] - p[f[:, 0]], p[f[:, 2]] - p[f[:, 0]])
        vn = np.zeros_like(p)
        for k in range(3):
            np.add.at(vn, f[:, k], norm)
        vn /= np.maximum(np.linalg.norm(vn, axis=1, keepdims=True), 1e-8)
        xyz = accessor(p, 5126, 'VEC3', 34962)
        normal = accessor(vn, 5126, 'VEC3', 34962)
        ix = accessor(f.flatten(), 5125, 'SCALAR', 34963)
        mat = len(j['materials'])
        j['materials'].append(dict(name=name, doubleSided=True,
            pbrMetallicRoughness=dict(baseColorFactor=[*color, 1], roughnessFactor=.93, metallicFactor=0)))
        mesh = len(j['meshes'])
        j['meshes'].append(dict(name=name, primitives=[dict(attributes={'POSITION': xyz, 'NORMAL': normal}, indices=ix, material=mat)]))
        node = len(j['nodes'])
        j['nodes'].append(dict(name=name, mesh=mesh, extras=extras))
        if extras.get('hidden'):
            j['scenes'][0]['nodes'].append(node)
        else:
            j['nodes'][0]['children'].append(node)
    j['buffers'] = [{'byteLength': len(data)}]
    js = json.dumps(j, separators=(',', ':')).encode()
    js += b' ' * (-len(js) % 4)
    data.extend(b'\0' * (-len(data) % 4))
    out.write_bytes(struct.pack('<4sII', b'glTF', 2, 28 + len(js) + len(data)) +
                    struct.pack('<I4s', len(js), b'JSON') + js + struct.pack('<I4s', len(data), b'BIN\0') + data)


def build():
    OUT.mkdir(exist_ok=True)
    rows = np.loadtxt(SOURCE / 'Sepang.csv', delimiter=',')
    assert rows.shape[1] == 4 and (rows[:, 2:] > 3).all()
    xz = rows[:, :2].copy() * [1, -1]
    georef, rms_m = fit_georef(xz)
    # Recenter the asymmetric source road bands. The source closes at the control line.
    xz = xz + ((rows[:, 2] - rows[:, 3]) * .5)[:, None] * cl.rights(cl.tangents(xz))
    orig_s = np.r_[0, np.cumsum(np.linalg.norm(np.diff(np.vstack((xz, xz[:1])), axis=0), axis=1))]
    lap = float(orig_s[-1]); n = int(round(lap / 5)); ds = lap / n
    s = np.arange(n) * ds
    lerp = lambda v: np.interp(s, orig_s, np.r_[v, v[0]])
    xz = np.column_stack([lerp(xz[:, d]) for d in (0, 1)])
    width = np.clip(gaussian_filter1d(lerp(rows[:, 2:].sum(axis=1)), 2, mode='wrap'), 10, 23)
    xz = gaussian_filter1d(xz, .75, axis=0, mode='wrap')
    # TUM and Bacinger close their centreline at different points on the long main straight.
    # Put the practice timing line at the geographic reference's control-line anchor.
    to_start_m = np.linalg.norm((georef(xz) - read_geojson()[0]) * [111319, 110574], axis=1)
    start_index = int(np.argmin(to_start_m))
    assert to_start_m[start_index] < 12, 'Open datasets disagree on the control-line position'
    xz = np.roll(xz, -start_index, axis=0)
    width = np.roll(width, -start_index)
    half = width / 2
    dem = dem_sampler()
    altitude = gaussian_filter1d(dem(georef(xz)), 8, mode='wrap')
    base_alt = float(np.median(altitude))
    # Upper structures can leave local bumps in terrain rasters. Smooth wider around the main straight.
    smooth_straight = gaussian_filter1d(altitude, 17, mode='wrap')
    main_blend = np.clip((325 - np.minimum(s, lap - s)) / 105, 0, 1)
    main_blend = main_blend ** 2 * (3 - 2 * main_blend)
    altitude = altitude * (1 - main_blend) + smooth_straight * main_blend
    # F1's published T3–T11 elevation span gets the last small course-wide calibration.
    y = (altitude - base_alt) * (22 / np.ptp(altitude))
    P = np.column_stack([xz[:, 0], y, xz[:, 1]])
    right = cl.rights(cl.tangents(xz))
    area = .5 * (xz[:, 0] @ np.roll(xz[:, 1], -1) - xz[:, 1] @ np.roll(xz[:, 0], -1))
    assert 5300 < lap < 5710 and area > 0 and np.ptp(altitude) < 45
    k = bt.curvature(xz, 4)
    # Catch rails remain close on the inside of hairpins. A regular grass apron is fully load-bearing.
    margin = np.minimum(9, np.maximum(3.0, .60 / np.maximum(np.abs(k), .01) - half))
    margin = gaussian_filter1d(margin, 3, mode='wrap')
    wall = np.tile((half + margin)[:, None], (1, 2))
    kerb = np.zeros(n, dtype=bool)
    und = np.zeros((n, 2))
    run = np.tile(np.minimum(1.6, margin - 1.0)[:, None], (1, 2))
    yprof = np.repeat(y[:, None], len(bt.LAT), axis=1)
    credit = dict(title='Sepang International Circuit — open geographic practice reconstruction',
        author='TUMFTM, OpenStreetMap contributors, Tomislav Bacinger, Copernicus GLO-30, and PITWALL',
        url='https://github.com/TUMFTM/racetrack-database', license='LGPL-3.0 · ODbL 1.0 · MIT · Copernicus GLO-30',
        licenseUrl='https://opendatacommons.org/licenses/odbl/1-0/', note=f'Source data and licences: /tracks/{TRACK}/NOTICE.txt.')
    cfg = dict(name='Sepang International Circuit', layout='Free practice', country='Malaysia', city='Sepang',
               baseAltitudeM=round(base_alt, 1), credit=credit, description='Sepang International Circuit, practice layout.')
    track = bt.assemble_track_json(TRACK, cfg, P, width, np.zeros(n), yprof, kerb, kerb, run, und, wall, lap, 1)
    track['metadata']['credit'] = credit
    track['metadata']['author'] = credit['author']
    track['metadata']['pitboxes'] = 0
    track['metadata']['mesh']['road'] = 'Track_Asphalt_Road'
    track['metadata']['mesh']['roadMaterials'] = ['Track_Asphalt_Road']
    race_offset = source_line(xz, right, width)
    for i, point in enumerate(track['samples']):
        e = float(race_offset[i])
        point['ro'] = round(e, 3)
        point['r'] = [round(float(p), 3) for p in (P[i] + np.array([right[i, 0] * e, 0., right[i, 1] * e]))]
    track['metadata']['racingLine'] = {'method': 'TUMFTM minimum-curvature line, projected to the resampled roadway'}
    sector_lines = [0, 2465 * lap / 5543, 4020 * lap / 5543, lap]
    for i, sec in enumerate(track['sectors']):
        a, b = sector_lines[i:i+2]
        j = int(round(a / ds)) % n
        gate_left = P[j] - np.array([right[j, 0] * half[j], 0, right[j, 1] * half[j]])
        gate_right = P[j] + np.array([right[j, 0] * half[j], 0, right[j, 1] * half[j]])
        sec.update(startS=round(a,2), endS=round(b,2), gate=dict(s=round(a,2), left=gate_left.tolist(),
                   right=gate_right.tolist(), normal=track['samples'][j]['t']))
    for sample in track['samples']:
        sample['sec'] = int(np.searchsorted(sector_lines[1:-1], sample['s'])) + 1
    for turn in track['turns']:
        turn['sector'] = int(np.searchsorted(sector_lines[1:-1], turn['sApprox'])) + 1
    track['drsZones'] = []
    (OUT / 'track_data.json').write_text(json.dumps(track, separators=(',', ':'), ensure_ascii=False), encoding='utf8')

    items = []
    white = [.69, .72, .70]; dark = [.081, .086, .088]; grass = [.074, .116, .040]; apron = [.171, .167, .145]

    def grid_indices(rows, cols, loop, select=None):
        i, j = np.meshgrid(np.arange(rows if loop else rows - 1), np.arange(cols - 1), indexing='ij')
        if select is not None:
            i, j = i[select], j[select]
        a, b = i * cols + j, ((i + 1) % rows) * cols + j
        return np.stack([a, b, a + 1, a + 1, b, b + 1], axis=-1).reshape(-1, 3)

    def strip(name, edges, oy, color, extras=None, select=None):
        cols = np.asarray([np.broadcast_to(edge, (n,)) for edge in edges]).T
        planar = xz[:, None, :] + cols[:, :, None] * right[:, None, :]
        height = y[:, None] + np.asarray(oy) + np.zeros_like(cols)
        p = np.stack([planar[:, :, 0], height, planar[:, :, 1]], axis=-1).reshape(-1, 3)
        f = grid_indices(n, len(edges), True, select)[:, [0, 2, 1]]
        items.append((name, p, f, color, extras or {}))

    strip('Track_Asphalt_Road', [-half, 0, half], 0, dark)
    strip('Track_Left_Apron', [-half - run[:, 0], -half], -.006, apron)
    strip('Track_Right_Apron', [half, half + run[:, 1]], -.006, apron)
    strip('Track_Left_Grass', [-wall[:, 0] - 4, -half - run[:, 0]], -.012, grass)
    strip('Track_Right_Grass', [half + run[:, 1], wall[:, 1] + 4], -.012, grass)
    strip('Track_Left_White_Line', [-half + .06, -half + .16], .012, white)
    strip('Track_Right_White_Line', [half - .16, half - .06], .012, white)
    tangent = cl.tangents(xz)

    def paint_at(name, i, offset0, offset1, from_m, to_m):
        p = np.array([xz[i] + right[i] * side + tangent[i] * d for d, side in
                      [(from_m, offset0), (from_m, offset1), (to_m, offset0), (to_m, offset1)]])
        p = np.column_stack([p[:, 0], np.full(4, y[i] + .014), p[:, 1]])
        items.append((name, p, [[0, 1, 2], [1, 3, 2]], white, {}))

    paint_at('Track_Start_Finish_Paint', 0, -half[0] + .07, half[0] - .07, -.20, .20)
    for slot in track['spawnGrid']:
        i = round(slot['s'] / ds) % n
        paint_at('Grid_Marking_' + str(slot['slot']), i, slot['lateral'] - 1.15, slot['lateral'] + 1.15, 1.1, 1.24)
    strip('Track_Collider_Road', [-wall[:, 0] - 2, -half, 0, half, wall[:, 1] + 2], 0, dark,
          {'hidden': True, 'collider': 'road'})
    strip('Track_Surface_Road', [-half, half], .003, dark, {'hidden': True, 'surface': 'road'})
    strip('Track_Surface_Runoff', [-half - run[:, 0], -half], .002, apron, {'hidden': True, 'surface': 'runoff'})
    strip('Track_Surface_Runoff_Right', [half, half + run[:, 1]], .002, apron, {'hidden': True, 'surface': 'runoff'})
    strip('Track_Surface_Grass', [-wall[:, 0] - 2, -half - run[:, 0]], .001, grass, {'hidden': True, 'surface': 'grass'})
    strip('Track_Surface_Grass_Right', [half + run[:, 1], wall[:, 1] + 2], .001, grass, {'hidden': True, 'surface': 'grass'})
    for side, sign in [('Left', -1), ('Right', 1)]:
        edge = wall[:, 0 if sign < 0 else 1] * sign
        strip('Track_Collider_Wall_' + side, [edge, edge], [-.18, 1.17], white, {'hidden': True, 'collider': 'wall'})
        strip(side + '_Barrier_Panels', [edge, edge], [-.15, 1.1], [.295, .308, .289])
        strip(side + '_Barrier_Caps', [edge - .09, edge + .09], 1.1, [.551, .552, .509])

    # Tight bends can fold a long transverse strip back across itself near the outer end of a sample ray.
    # Seat short lower grass pads under these shoulders without adding an asphalt shortcut.
    rescue_p = []
    rescue_f = []
    for i in np.flatnonzero(np.abs(k) * wall[:, 0] > .61):
        grade = (y[(i + 1) % n] - y[(i - 1) % n]) / (2 * ds)
        for sign in (-1, 1):
            width_at_wall = wall[i, 0 if sign < 0 else 1]
            d = width_at_wall - .6
            count = len(rescue_p)
            for along, lateral in [(-3.9,-2.1),(-3.9,2.1),(3.9,-2.1),(3.9,2.1)]:
                pos = xz[i] + tangent[i] * along + right[i] * (d + lateral) * sign
                rescue_p.append([pos[0], y[i] + along * grade - .085, pos[1]])
            rescue_f.extend([[count,count+1,count+2],[count+1,count+3,count+2]])
    items.append(('Track_Surface_Grass_Shoulder_Base', rescue_p, rescue_f, grass, {'hidden': True, 'surface': 'grass'}))

    # The coarse DEM field is visually beneath the modelled roadside band so the edges cannot poke through the road.
    low, high = xz.min(0) - 800, xz.max(0) + 800
    xx, zz = np.meshgrid(np.linspace(low[0], high[0], 109), np.linspace(low[1], high[1], 109))
    ground_xz = np.column_stack([xx.ravel(), zz.ravel()])
    near_m, near_id = cKDTree(xz).query(ground_xz)
    dem_y = dem(georef(ground_xz)) - base_alt
    mix = np.clip((near_m - 30) / 55, 0, 1)
    earth_y = (y[near_id] - 1.25) * (1 - mix) + (dem_y - .30) * mix
    q = np.column_stack([ground_xz[:, 0], earth_y, ground_xz[:, 1]])
    items.append(('Sepang_Terrain', q, grid_indices(109, 109, False), grass, {}))
    build_glb(items, OUT / f'{TRACK}.glb')

    # Publish the derived station profiles, inputs, and attribution as a separate shareable data source.
    np.savetxt(OUT / 'sepang-profile.csv', np.column_stack((s, xz, width, altitude, base_alt + y, race_offset)), delimiter=',',
               fmt='%.5f', header='lap_station_m,east_m,south_m,track_width_m,smoothed_dem_altitude_m,practice_altitude_m,race_line_offset_m')
    index = dict(id=TRACK, name=cfg['name'], layout=cfg['layout'], country=cfg['country'], city=cfg['city'],
                 lengthM=round(lap, 2), turns=15, direction='clockwise',
                 quality='sim', type='permanent', dataUrl=f'/tracks/{TRACK}/track_data.json', credit=credit)
    hashes = {p.relative_to(OUT).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(OUT.rglob('*')) if p.is_file()}
    (BASE / 'entry.json').write_text(json.dumps(dict(index=index, hashes=hashes), indent=2, ensure_ascii=False), encoding='utf8')
    print(json.dumps(dict(lapM=round(lap, 1), samples=n, shapeRmsM=round(rms_m, 2),
        controlLineResidualM=round(float(to_start_m[start_index]), 2),
        calibratedElevationM=[round(float(q), 2) for q in ((base_alt + y).min(), (base_alt + y).max())],
        elevationM=[round(float(x), 2) for x in (altitude.min(), altitude.max())],
        maxGradePct=round(float(np.max(np.abs(np.gradient(y, ds)))) * 100, 2), turns=len(track['turns']), hashes=hashes), indent=2))


if __name__ == '__main__':
    build()
