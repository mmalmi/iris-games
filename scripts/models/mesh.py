"""Small offline GLB writer for the original Iris building set. Metres, Y up."""

from collections import defaultdict
from math import cos, sin, tau, sqrt
from random import Random
import json
import struct

rand = Random()
u = rand.uniform

# sRGB, roughness, metallic. Vertex paint survives conversion into a game mesh.
oak = (0x93603C, 0.73, 0)
heart = (0x694129, 0.75, 0)
ash = (0xAE865A, 0.75, 0)
bark = (0x493120, 0.97, 0)
bronze = (0xB78544, 0.42, 0.78)
iron = (0x484441, 0.48, 0.85)
edge = (0x979183, 0.39, 0.87)
stone = (0x847E73, 0.94, 0)
slate = (0x565853, 0.95, 0)
lime = (0xC7B99D, 0.87, 0)
moss = (0x626137, 0.98, 0)
clay = (0x9C5033, 0.7, 0)
linen = (0xB5A480, 0.97, 0)
glass = (0x9EB0BB, 0.08, 0.96)
gold = (0xE3BD79, 0.29, 0.75)


def sub(a, b):
    return tuple(i - j for i, j in zip(a, b))


def add(a, b):
    return tuple(i + j for i, j in zip(a, b))


def mul(a, x):
    return tuple(i * x for i in a)


def norm(a):
    return mul(a, 1 / max(1e-10, sqrt(sum(i * i for i in a))))


def cross(a, b):
    x, y, z = a
    i, j, k = b
    return (y * k - z * j, z * i - x * k, x * j - y * i)


def turn(p, angle):
    x, y, z = p
    return (x * cos(angle) - y * sin(angle), y * cos(angle) + x * sin(angle), z)


def yaw(p, angle):
    x, y, z = p
    return (x * cos(angle) + z * sin(angle), y, z * cos(angle) - x * sin(angle))


def linear(s):
    v = max(0, min(s / 255, 1))
    return v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4


def start(slug):
    global parts, sockets
    parts = defaultdict(lambda: ([], []))
    sockets = []
    rand.seed(slug)


def snap(label, pos):
    sockets.append(dict(name="Snap_" + label, translation=pos))


def vertex(mat, p, n, tint):
    v, _ = parts[mat]
    col = [linear(((mat[0] >> k) & 255) * tint) for k in (16, 8, 0)]
    v.append((*p, *n, *col))
    return len(v) - 1


def face(mat, ps, shade=1, noise=0.04):
    n = norm(cross(sub(ps[1], ps[0]), sub(ps[2], ps[0])))
    if sum(k * k for k in n) < 0.9:
        return
    ids = [vertex(mat, p, n, shade * u(1 - noise, 1 + noise)) for p in ps]
    for j in range(2, len(ids)):
        parts[mat][1].extend([ids[0], ids[j - 1], ids[j]])


def block(p, size, mat=oak, b=0.006, shade=1, rot=0, spin=0, rough=0):
    # Four rings give the stock a planed edge. Independently weather stone corners.
    w, h, d = mul(size, 0.5)
    b = min(w * 0.38, h * 0.38, d * 0.38, b)

    def world(x, y, z):
        return add(p, yaw(turn((x, y, z), rot), spin))

    def ring(y, a):
        x, z = w - a, d - a
        c = max(0.00001, b - a * 0.72)
        outline = [
            (x - c, z),
            (-x + c, z),
            (-x, z - c),
            (-x, -z + c),
            (-x + c, -z),
            (x - c, -z),
            (x, -z + c),
            (x, z - c),
        ]
        return [
            world(
                i + u(-rough, rough) * b, y + u(-rough, rough) * b * 0.48, j + u(-rough, rough) * b
            )
            for i, j in outline
        ]

    loops = [ring(y, a) for y, a in [(-h, b), (-h + b, 0), (h - b, 0), (h, b)]]
    face(mat, loops[0], shade * 0.74)
    face(mat, loops[-1][::-1], shade)
    for lower, upper, light in zip(loops, loops[1:], (0.81, 1, 1.08)):
        for j in range(8):
            face(
                mat,
                [lower[j - 1], upper[j - 1], upper[j], lower[j]],
                shade * light,
                0.035 + rough * 0.25,
            )


def slab(p, size, mat, shade=1, rot=0, spin=0, pitch=0):
    w, h, d = mul(size, 0.5)
    points = [
        add(
            p,
            yaw(
                turn((x, y * cos(pitch) - z * sin(pitch), y * sin(pitch) + z * cos(pitch)), rot),
                spin,
            ),
        )
        for z in (-d, d)
        for y in (-h, h)
        for x in (-w, w)
    ]
    for loop in [
        (0, 2, 3, 1),
        (4, 5, 7, 6),
        (0, 4, 6, 2),
        (1, 3, 7, 5),
        (2, 6, 7, 3),
        (0, 1, 5, 4),
    ]:
        face(mat, [points[i] for i in loop], shade)


def beam(a, b, w, d, mat=heart):
    x, y, z = sub(b, a)
    from math import atan2, hypot

    block(
        mul(add(a, b), 0.5),
        (hypot(x, y, z), w, d),
        mat,
        0.004,
        1,
        atan2(y, hypot(x, z)),
        atan2(-z, x),
    )


def lathe(p, profile, mat, n=24, axis=(0, 1, 0), shade=1, noise=0.04, flute=0):
    # Swept profiles are smooth along the circumference and crisp at shoulders.
    t = norm(axis)
    s = norm(cross(t, (0, 0, 1) if abs(t[2]) < 0.9 else (0, 1, 0)))
    z = cross(s, t)
    rays = [add(mul(s, cos(tau * i / n)), mul(z, sin(tau * i / n))) for i in range(n)]

    def point(i, y, r):
        return add(add(p, mul(t, y)), mul(rays[i], r * (1 - flute * (i % 2))))

    for (a, r), (b, q) in zip(profile, profile[1:]):
        if a == b and r == q:
            continue
        rings = []
        for i, v in enumerate(rays):
            normal = norm(add(mul(v, b - a), mul(t, r - q)))
            if flute:
                normal = norm(add(normal, mul(cross(t, v), (0.32 if i % 2 else -0.32))))
            rings.append(
                [
                    vertex(mat, point(i, y, k), normal, shade * u(1 - noise, 1 + noise))
                    for y, k in [(a, r), (b, q)]
                ]
            )
        for i in range(n):
            l, h = rings[i - 1]
            m, k = rings[i]
            if r:
                parts[mat][1].extend((l, h, m))
            if q:
                parts[mat][1].extend((m, h, k))


def rod(a, b, r, mat=iron, n=12, r2=None):
    if r2 is None:
        r2 = r
    v = sub(b, a)
    h = sqrt(sum(k * k for k in v))
    lathe(a, [(0, 0), (0, r), (h, r2), (h, 0)], mat, n, v)


def rim(p, r, t, mat=bronze, axis=(0, 0, 1), n=24, m=6):
    lathe(p, [(t * sin(tau * i / m), r + t * cos(tau * i / m)) for i in range(m + 1)], mat, n, axis)


def stud(x, y, z, r=0.012, sign=1, mat=bronze):
    lathe(
        (x, y, z),
        [(0, r), (0.34 * r, r), (0.70 * r, 0.78 * r), (0.83 * r, 0)],
        mat,
        8,
        (0, 0, sign),
    )


def grain(p, size, vertical=False, top=False, count=22):
    # Short, tapered checks running along the board. No floating decals.
    w, h, d = size
    length, width = (h, w) if vertical else (w, d if top else h)
    for _ in range(count):
        a = u(-0.48, 0.33)
        b = min(0.485, a + u(0.035, 0.48))
        t = u(-0.43, 0.43)
        v = u(0.003, 0.022)

        def local(i, j):
            x, y = i * length, j * width
            if top:
                return (x, h / 2 + 0.00145, y)
            return (y, x, d / 2 + 0.00145) if vertical else (x, y, d / 2 + 0.00145)

        ps = [
            add(p, local(i, j))
            for i, j in [
                (a, t),
                (0.5 * (a + b), t - v),
                (b, t + v * 0.45),
                (0.4 * a + 0.6 * b, t + v),
            ]
        ]
        face(
            rand.choice([heart, ash, oak, oak]), ps[::-1] if top or vertical else ps, u(0.85, 1.04)
        )


def write(path, title):
    data = bytearray()
    access = []
    views = []
    primitives = []
    materials = []

    def accessor(fmt, kind, values, position=False):
        while len(data) % 4:
            data.append(0)
        start = len(data)
        for v in values:
            data.extend(struct.pack("<" + fmt, *v))
        views.append(dict(buffer=0, byteOffset=start, byteLength=len(data) - start))
        a = dict(
            bufferView=len(views) - 1,
            componentType=5123 if fmt == "H" else 5126,
            count=len(values),
            type=kind,
        )
        if position:
            a.update(min=list(map(min, zip(*values))), max=list(map(max, zip(*values))))
        access.append(a)
        return len(access) - 1

    for (rgb, rough, metal), (verts, ids) in parts.items():
        attr = {
            key: accessor("3f", "VEC3", [v[i : i + 3] for v in verts], i == 0)
            for i, key in [(0, "POSITION"), (3, "NORMAL"), (6, "COLOR_0")]
        }
        primitives.append(
            dict(
                attributes=attr,
                indices=accessor("H", "SCALAR", [(i,) for i in ids]),
                material=len(materials),
            )
        )
        materials.append(
            dict(
                doubleSided=True,
                pbrMetallicRoughness=dict(roughnessFactor=rough, metallicFactor=metal),
            )
        )
    while len(data) % 4:
        data.append(0)
    doc = dict(
        asset=dict(version="2.0", generator="Iris Games", copyright="CC0-1.0"),
        scene=0,
        scenes=[dict(nodes=list(range(1 + len(sockets))))],
        nodes=[dict(mesh=0, name=title)] + sockets,
        meshes=[dict(primitives=primitives)],
        buffers=[dict(byteLength=len(data))],
        accessors=access,
        bufferViews=views,
        materials=materials,
    )
    header = json.dumps(doc, separators=(",", ":")).encode()
    header += b" " * (-len(header) % 4)
    path.write_bytes(
        struct.pack("<4sIII4s", b"glTF", 2, 28 + len(header) + len(data), len(header), b"JSON")
        + header
        + struct.pack("<I4s", len(data), b"BIN\0")
        + data
    )
