"""Generate the original CC0 Iris workshop set with Python 3, no downloads."""

import argparse
from pathlib import Path
from math import pi
from mesh import *


def strap(y):
    for side in (-1, 1):
        block((-0.09, y, side * 0.052), (1.095, 0.071, 0.015), iron, 0.005)
        block((0.466, y, side * 0.052), (0.087, 0.087, 0.015), iron, 0.003, 1, pi / 4)
        for x in (-0.55, -0.36, -0.09, 0.18, 0.44):
            stud(x, y, 0.059 * side, 0.014, side)


def hanging_ring(p, r):
    x, y, z = p
    block((x, y, z), (0.105, 0.18, 0.019), iron, 0.008)
    for h in (-0.062, 0.062):
        stud(x, y + h, z + 0.01)
    stud(x, y, z + 0.012, 0.033)
    rim((x, y - r, z + 0.043), r, 0.009)


def leaf(gate):
    # The outer edge of the hinge barrel is the vertical pivot in Worlds.
    if gate:
        for i in range(-4, 5):
            x = i * 0.148
            p = (x, 1.05, 0)
            size = (0.105, 2.1 if abs(i) == 4 else u(1.86, 2.09), 0.068)
            block(p, size, heart, 0.012, u(0.84, 1.33), rough=0.5)
            grain(p, size, True, count=32)
            for y in (0.264, 1.836):
                stud(x, y, 0.032, 0.016, 1, iron)
        for y in (0.264, 1.836):
            block((0, y, -0.066), (1.29, 0.135, 0.071), oak, 0.009, rough=0.39)
        beam((-0.57, 0.321, -0.065), (0.57, 1.778, -0.065), 0.114, 0.061, oak)
    else:
        for i in range(9):
            x = (i - 4) * 0.144
            p = (x, 1.05, 0)
            s = (0.142, 2.1, 0.087)
            block(p, s, oak, 0.004, u(0.8, 1.08))
            grain(p, s, True, count=56)
        for y in (0.21, 1.05, 1.89):
            strap(y)
        for x in (-0.53, 0.53):
            for y in (0.1, 1.99):
                stud(x, y, 0.043, 0.018, 1, iron)
    for y in (0.21, 1.89):
        lathe(
            (-0.63, y, 0),
            [
                (-0.112, 0),
                (-0.112, 0.024),
                (-0.088, 0.024),
                (-0.081, 0.018),
                (0.081, 0.018),
                (0.088, 0.024),
                (0.112, 0.024),
                (0.112, 0),
            ],
            iron,
            12,
        )
        snap("Hinge", (-0.654, y, 0))
    hanging_ring((0.486, 1.14, 0.056), 0.067)
    stud(0.486, 1.14, -0.058, 0.032, -1)


def surround():
    for s in (-1, 1):
        p = (s * 0.791, 1.17, 0)
        size = (0.219, 2.34, 0.283)
        block(p, size, heart, 0.022, u(0.93, 1.22), rough=0.47)
        grain(p, size, True, count=88)
        for y in (0.16, 2.03):
            block((s * 0.791, y, 0), (0.226, 0.072, 0.296), iron, 0.009)
            for x in (-0.063, 0.061):
                stud(s * 0.791 + x, y, 0.146, 0.012, 1, iron)
    block((0, 2.297, 0), (2.03, 0.23, 0.313), oak, 0.024, rough=0.48)
    grain((0, 2.297, 0), (2.03, 0.23, 0.313), count=93)
    for x in (-0.786, 0.786):
        rod((x, 2.292, -0.172), (x, 2.292, 0.173), 0.033, heart, 9)
    snap("Sill", (0, 0.016, 0))


def mirror():
    # The first four attachment points are ordered along the glass perimeter.
    for i, (x, y) in enumerate([(-0.48, 0.21), (0.48, 0.21), (0.48, 1.97), (-0.48, 1.97)]):
        snap("Glass" + str(i), (x, y, 0))
    slab((0, 1.09, 0), (0.969, 1.77, 0.009), glass)
    for s in (-1, 1):
        p = (s * 0.542, 1.09, 0)
        block(p, (0.131, 2.18, 0.13), heart, 0.012, rough=0.44)
        grain(p, (0.131, 2.18, 0.13), True, count=46)
        block((s * 0.488, 1.092, 0), (0.024, 1.806, 0.041), bronze, 0.003)
        y = 1.09 + s * 0.953
        block((0, y, 0), (1.252, 0.152, 0.151), oak, 0.012, rough=0.31)
        grain((0, y, 0), (1.252, 0.152, 0.151), count=63)
        for x in (-0.544, 0.544):
            stud(x, y, 0.073, 0.028, 1, iron)
            rim((x, y, 0.078), 0.034, 0.006, bronze, n=16)
        block((s * 0.539, 0.058, 0), (0.171, 0.116, 0.643), heart, 0.016, rough=0.41)
        for q in (-1, 1):
            beam((s * 0.539, 0.305, 0), (s * 0.539, 0.09, q * 0.25), 0.071, 0.074, oak)


def split_log(width, height, r):
    # Radial bark ridges wander along the length. Rings stop at the split.
    sections = 32
    radii = [r * u(0.92, 1.024) for i in range(sections + 1)]

    def point(j, t, factor=1):
        a = j * pi / sections
        radius = radii[j] * factor * (1 + t * 0.033)
        return (width * t * 0.5, height - radius * sin(a), radius * cos(a))

    for j in range(sections):
        tone = u(0.72, 1.26)
        for k in range(-4, 4):
            a, b = k / 4, (k + 1) / 4
            face(
                bark, [point(j, a), point(j, b), point(j + 1, b), point(j + 1, a)][::-1], tone, 0.21
            )
    for end in (-1, 1):
        for j in range(sections):
            for i in range(10):
                a, b = (i / 10) ** 0.81, ((i + 1) / 10) ** 0.81
                ps = [point(j, end, b), point(j + 1, end, b), point(j + 1, end, a)]
                if i:
                    ps.append(point(j, end, a))
                face(bark if i == 9 else ash, ps if end == 1 else ps[::-1], 0.91 if i % 2 else 1.04)
    face(ash, [point(0, -1), point(0, 1), point(sections, 1), point(sections, -1)], 0.95)
    grain((0, height - 0.01, 0), (width, 0.02, r * 1.94), top=True, count=110)


def sleeper(x):
    # Bark left on the round supports. Fresh cuts have a lighter heart and
    # closely spaced latewood rings, with a dark check they share at one side.
    n = 27
    radii = [u(0.141, 0.155) for _ in range(n)]

    def cut(i, z, f=1):
        a = tau * i / n
        r = f * radii[i % n] * (1 - 0.044 * z)
        return (x + cos(a) * r, 0.154 + sin(a) * r, z)

    for i in range(n):
        face(
            bark,
            [cut(i, -0.281), cut(i + 1, -0.281), cut(i + 1, 0.288), cut(i, 0.288)],
            u(0.74, 1.3),
            0.16,
        )
        for z in (-0.281, 0.288):
            for j in range(8):
                inner, outer = j / 8, (j + 1) / 8
                loop = [cut(i, z, outer), cut(i + 1, z, outer), cut(i + 1, z, inner)]
                if j:
                    loop.append(cut(i, z, inner))
                mat = bark if j == 7 or (i == 6 and j > 2) else ash
                face(mat, loop if z > 0 else loop[::-1], 0.81 if j % 2 else 1.03)


def seat(kind):
    if kind == "bench":
        for s in (-1, 1):
            sleeper(s * 0.669)
        split_log(1.93, 0.464, 0.207)
        h = 0.464
    elif kind == "stool":
        # One hewn slab on four matching sticks. Cut each foot level with the ground.
        h = 0.44
        center, size = (0, h - 0.038, 0), (0.454, 0.076, 0.367)
        block(center, size, oak, 0.01)
        grain(center, size, top=True, count=47)
        grain(center, size, count=14)
        for x in (-1, 1):
            for z in (-1, 1):
                def leg(i, y, radius):
                    a = tau * i / 12
                    inset = y * 0.1
                    return (x * (0.184 - inset) + radius * cos(a), y,
                            z * (0.148 - inset) + radius * sin(a))

                foot = [leg(i, 0, 0.03) for i in range(12)]
                joint = [leg(i, 0.39, 0.038) for i in range(12)]
                face(heart, foot)
                face(heart, joint[::-1])
                for i in range(12):
                    face(heart, [foot[i-1], joint[i-1], joint[i], foot[i]], u(1.0, 1.24))
    else:
        h = 0.771
        for s in (-1, 1):
            x = s * 0.682
            for z in (-0.313, 0.313):
                rod((x, 0.016, z), (x, 0.684, -z * 0.622), 0.058, heart, 12, 0.052)
            block((x, 0.639, 0), (0.136, 0.071, 0.776), heart, 0.013, rough=0.37)
        rod((-0.864, 0.391, 0), (0.841, 0.391, 0), 0.059, oak, 14)
        for i in range(3):
            p = (u(-0.02, 0.02), 0.721, (i - 1) * 0.288)
            size = (u(1.871, 1.936), 0.1, 0.287)
            block(p, size, oak, 0.016, u(0.86, 1.19), rough=0.42)
            grain(p, size, top=True, count=68)
            for x in (-0.682, 0.682):
                rod((x, 0.759, p[2]), (x, 0.777, p[2]), 0.014, heart, 8)
    snap("Surface", (0, h + 0.006, 0))


def barrel():
    profile = [
        (0, 0.29),
        (0.12, 0.312),
        (0.32, 0.344),
        (0.48, 0.349),
        (0.62, 0.344),
        (0.84, 0.312),
        (0.96, 0.29),
    ]
    for i in range(28):
        t = tau * i / 28
        k = u(0.76, 1.1)
        for (y, r), (h, s) in zip(profile, profile[1:]):
            vertices = [
                (a * cos(t + b), l, a * sin(t + b))
                for l, a in [(y, r), (h, s)]
                for b in (-0.110, 0.110)
            ]
            face(oak, [vertices[j] for j in (0, 2, 3, 1)], k, 0.13)
            for j in (0, 1):
                a, b = vertices[j], vertices[j + 2]
                face(
                    heart,
                    [
                        a,
                        b,
                        add(b, (-0.016 * cos(t), 0, -0.016 * sin(t))),
                        add(a, (-0.016 * cos(t), 0, -0.016 * sin(t))),
                    ],
                    0.7,
                )
    for y, r, taper in [
        (0.06, 0.308, 0.006),
        (0.256, 0.344, 0.004),
        (0.70, 0.344, -0.004),
        (0.90, 0.308, -0.006),
    ]:
        lathe(
            (0, y, 0),
            [
                (-0.026, r - taper - 0.005),
                (-0.022, r - taper),
                (0.022, r + taper),
                (0.026, r + taper - 0.005),
            ],
            iron,
            36,
        )
        for i in range(7):
            a = i * tau / 7
            rod(
                (r * cos(a), y, r * sin(a)),
                ((r + 0.005) * cos(a), y, (r + 0.005) * sin(a)),
                0.009,
                edge,
                6,
            )
    for i in range(-4, 5):
        d = 0.061
        length = sqrt(0.284**2 - (i * d) ** 2) * 2
        slab((0, 0.923, d * i), (length, 0.042, d - 0.002), heart, u(0.86, 1.2))
    lathe((0, 0, 0), [(0, 0), (0, 0.289), (0.94, 0.268), (0.958, 0.268), (0.958, 0.29)], heart, 28)
    rod((0.135, 0.94, 0.06), (0.135, 0.952, 0.06), 0.033, ash)
    snap("Lid", (0, 0.945, 0))


def chest():
    for x in (-0.47, 0.47):
        for z in (-0.24, 0.24):
            block((x, 0.048, z), (0.103, 0.096, 0.098), heart)
    for i in range(4):
        p = (0, 0.137 + i * 0.117, 0)
        s = (1.04, 0.115, 0.538)
        block(p, s, oak, 0.004, u(0.8, 1.14))
        grain(p, s, count=52)
    for y in (0.085, 0.505, 0.571):
        block((0, y, 0), (1.09, 0.047, 0.57), heart, 0.005)
    for i in range(12):

        def lid(x, k):
            return (x, 0.593 + 0.18 * sin(pi * k / 12), 0.277 * cos(pi * k / 12))

        face(oak, [lid(-0.53, i), lid(0.53, i), lid(0.53, i + 1), lid(-0.53, i + 1)], u(0.77, 1.12))
        for x in (-0.53, 0.53):
            ps = [(x, 0.593, 0), lid(x, i), lid(x, i + 1)]
            face(heart, ps if x < 0 else ps[::-1], u(0.85, 1.14))
    for x in (-0.427, 0.427):
        for s in (-1, 1):
            block((x, 0.335, s * 0.282), (0.061, 0.517, 0.02), iron)
            for i in range(5):
                stud(x, 0.121 + i * 0.103, s * 0.292, 0.011, s)
        for i in range(12):
            a = pi * (i + 0.5) / 12
            rod(
                (x, 0.593 + 0.18 * sin(a - 0.14), 0.28 * cos(a - 0.14)),
                (x, 0.593 + 0.18 * sin(a + 0.14), 0.28 * cos(a + 0.14)),
                0.022,
                iron,
                8,
            )
    hanging_ring((0, 0.476, 0.294), 0.048)
    block((0, 0.577, 0.296), (0.068, 0.123, 0.039), bronze, 0.006)


def cobble_wall():
    for i in range(5):
        widths = [0.48] * 5 if i % 2 == 0 else [0.24, 0.46, 0.51, 0.49, 0.46, 0.24]
        x = -1.2
        for w in widths:
            block(
                (x + w / 2, i * 0.264 + 0.132, u(-0.012, 0.012)),
                (w - 0.004, 0.266, u(0.412, 0.47)),
                rand.choice([slate, stone, stone]),
                0.029,
                u(0.86, 1.15),
                rough=0.52,
            )
            x += w
    for i in range(6):
        block(
            (-1 + 0.4 * i, 1.395, 0), (0.399, 0.154, 0.538), lime, 0.018, u(0.66, 0.83), rough=0.44
        )
    for s in (-1, 1):
        snap("End", (s * 1.2, 0, 0))


def stone_ring(well):
    radius = 0.85 if well else 0.637
    h = 0.221 if well else 0.155
    for i in range(4 if well else 1):
        for j in range(14):
            a = (j + i * 0.5) * tau / 14
            block(
                (radius * sin(a), h * (i + 0.5), radius * cos(a)),
                (radius * 0.442, h + 0.003, 0.313 if i == 3 else 0.268),
                stone if i != 3 else lime,
                0.025,
                u(0.72, 1.09),
                spin=a,
                rough=0.59,
            )
    if well:
        for s in (-1, 1):
            block((s * 0.93, 1.24, 0), (0.127, 2.48, 0.156), heart)
            block((s * 0.93, 1.236, 0), (0.134, 0.063, 0.17), iron)
            for sign in (-1, 1):
                beam((s * 0.93, 2.48, 0), (s * 0.93, 1.916, sign * 0.84), 0.114, 0.144)
        for side in (-1, 1):
            for j in range(5):
                slab(
                    (0, 2.545 - j * 0.124, side * (0.064 + j * 0.184)),
                    (2.42, 0.066, 0.252),
                    oak,
                    u(0.77, 1.13),
                    pitch=side * 0.593,
                )
        block((0, 2.59, 0), (2.49, 0.077, 0.165), heart)
        rod((-1.15, 1.53, 0), (1.18, 1.53, 0), 0.071, oak, 16)
        rod((1.12, 1.53, 0), (1.12, 1.24, 0), 0.028, iron, 10)
        rod((1.12, 1.24, 0), (1.33, 1.24, 0), 0.031, oak)
        for i in range(-4, 5):
            rim((i * 0.018, 1.53, 0), 0.084, 0.01, ash, (1, 0, 0), 12, 4)
        rod((0, 1.51, 0.086), (0, 0.03, 0.086), 0.009, ash, 6)
    else:
        rod((0, 0, 0), (0, 0.059, 0), 0.552, slate, 22)
        for i in range(6):
            a = i * 2.39
            rod(
                (0.45 * sin(a), 0.112, 0.45 * cos(a)),
                (-0.33 * sin(a), 0.105 + i * 0.028, -0.33 * cos(a)),
                0.044,
                bark,
                9,
            )


def monolith():
    # Irregular fractured faces rather than a scaled regular prism.
    n = 15
    radii = [u(0.78, 1.07) for _ in range(n)]
    prev = None
    for y, r, sx in [
        (0, 0.72, 0),
        (0.186, 0.79, 0),
        (0.65, 0.685, -0.042),
        (1.42, 0.582, -0.13),
        (2.43, 0.501, -0.185),
        (2.74, 0.407, -0.21),
        (2.95, 0.25, -0.17),
        (3.1, 0.066, -0.15),
    ]:
        ring = []
        for i, t in enumerate(radii):
            a = tau * i / n
            k = r * t * u(0.91, 1.09)
            ring.append((k * sin(a) + sx, y + (u(-0.071, 0.071) if y else 0), 0.601 * k * cos(a)))
        if prev:
            for i in range(n):
                mat = moss if y < 0.7 and rand.random() < 0.54 else slate
                face(mat, [prev[i - 1], prev[i], ring[i]], u(0.82, 1.18), 0.18)
                face(mat, [prev[i - 1], ring[i], ring[i - 1]], u(0.82, 1.18), 0.18)
        else:
            face(slate, ring[::-1])
        prev = ring
    face(slate, prev)


def axe():
    rod((-0.075, 0.017, 0), (0.009, 0.827, 0), 0.024, ash, 12, 0.019)
    for i in range(11):
        rim((-0.065 + i * 0.001, 0.07 + i * 0.011, 0), 0.024, 0.006, heart, (0.104, 1, 0), 10, 4)
    for side in (-1, 1):
        outline = [
            (-0.09, 0.683, 0.016),
            (-0.029, 0.671, 0.042),
            (0.089, 0.675, 0.029),
            (0.19, 0.62, 0.007),
            (0.228, 0.73, 0.001),
            (0.214, 0.812, 0.002),
            (0.101, 0.781, 0.029),
            (-0.055, 0.79, 0.029),
        ]
        for i, (x, y, z) in enumerate(outline):
            a, b, c = outline[i - 1]
            face(
                slate,
                [(a, b, c * side), (x, y, z * side), (0, 0.736, 0.058 * side)],
                u(0.85, 1.16),
                0.14,
            )
            face(stone, [(a, b, 0), (a, b, c * side), (x, y, z * side), (x, y, 0)])
    for i in range(12):
        rim((0, 0.737, -0.054 + i * 0.009), 0.074, 0.006, heart, (0, 0, 1), 12, 5)


def jug():
    lathe(
        (0, 0, 0),
        [
            (0, 0),
            (0, 0.115),
            (0.02, 0.119),
            (0.04, 0.107),
            (0.092, 0.15),
            (0.18, 0.191),
            (0.26, 0.205),
            (0.324, 0.202),
            (0.41, 0.164),
            (0.461, 0.098),
            (0.5, 0.071),
            (0.558, 0.07),
            (0.574, 0.088),
            (0.598, 0.086),
            (0.598, 0.063),
            (0.582, 0.057),
            (0.473, 0.057),
            (0.421, 0.123),
            (0.308, 0.17),
            (0.16, 0.146),
            (0.08, 0),
        ],
        clay,
        36,
        noise=0.061,
    )
    for h, r, t, m in [
        (0.26, 0.205, 0.007, bark),
        (0.283, 0.205, 0.012, linen),
        (0.305, 0.204, 0.004, bark),
        (0.487, 0.081, 0.005, bark),
    ]:
        rim((0, h, 0), r, t, m, (0, 1, 0), 36, 5)
    for i in range(28):
        a = i * tau / 28
        slab((0.217 * sin(a), 0.284, 0.217 * cos(a)), (0.011, 0.011, 0.002), bark, 1, pi / 4, a)


def bowl():
    lathe(
        (0, 0, 0),
        [
            (0, 0),
            (0, 0.074),
            (0.015, 0.078),
            (0.024, 0.1),
            (0.041, 0.125),
            (0.072, 0.148),
            (0.104, 0.159),
            (0.115, 0.151),
            (0.088, 0.138),
            (0.061, 0.115),
            (0.04, 0.081),
            (0.036, 0),
        ],
        oak,
        36,
        noise=0.14,
    )
    for y, r in [(0.067, 0.146), (0.081, 0.152)]:
        rim((0, y, 0), r, 0.003, heart, (0, 1, 0), 36, 5)


def shelter():
    # Open timber bays, tied roof and a raised sleeping platform at the rear.
    for x in (-1.68, 1.68):
        for z in (-1.31, 1.31):
            block((x, 1.21, z), (0.162, 2.42, 0.162), heart)
            block((x, 0.145, z), (0.298, 0.29, 0.298), stone, 0.027, rough=0.32)
            beam((x, 1.806, z), (x * 0.71, 2.362, z), 0.128, 0.128)
        block((x, 2.401, 0), (0.17, 0.173, 3.36), oak)
        for z in (-1.31, 0, 1.31):
            beam((x * 1.18, 2.302, z), (0, 3.58, z), 0.142, 0.142)
    for z in (-1.31, 1.31):
        block((0, 2.428, z), (3.62, 0.164, 0.16), heart)
    block((0, 3.535, 0), (0.16, 0.198, 3.63), heart)
    for s in (-1, 1):
        block((s * 0.98, 3.032, 0), (2.4, 0.123, 3.62), heart, 0.008, 1, -s * 0.566)
        for i in range(9):
            for j in range(8):
                slab(
                    (s * (0.116 + 0.22 * i), 3.676 - i * 0.14, (j - 3.5) * 0.466),
                    (0.291, 0.044, 0.46),
                    slate,
                    u(0.72, 1.16),
                    -s * 0.46,
                )
    for i in range(10):
        slab((0, 0.33 + i * 0.179, -1.312), (3.24, 0.175, 0.064), oak, u(0.77, 1.03))
    for j in range(4):
        block((0, 0.294, -0.51 - 0.18 * j), (3.18, 0.103, 0.179), heart, 0.005, u(0.91, 1.28))
    for x in (-1.45, 0, 1.45):
        block((x, 0.137, -0.79), (0.151, 0.274, 0.72), bark)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    folder = parser.parse_args().destination
    folder.mkdir(exist_ok=True, parents=True)
    items = []

    def item(name, mood, tags, fn, *args):
        slug = name.lower().replace(" ", "-")
        start(slug)
        fn(*args)
        write(folder / (slug + ".glb"), name)
        items.append(
            dict(slug=slug, title=name, mood=mood, topics=tags.split(), file=slug + ".glb")
        )

    item("Log bench", "rustic", "bench seating furniture oak wood", seat, "bench")
    item("Oak door", "rustic", "door hinged oak wood iron", leaf, False)
    item("Timber doorway", "rustic", "frame entrance door wood timber", surround)
    item("Silver mirror", "rustic", "mirror reflection bronze glass furniture", mirror)
    item("Paling gate", "rustic", "gate hinged fence wood farm", leaf, True)
    item("Woodland shelter", "rustic", "building shelter camp timber slate", shelter)
    item("Trestle table", "rustic", "table oak furniture hall wood", seat, "table")
    item("Oak stool", "rustic", "stool seating furniture wood", seat, "stool")
    item("Ironbound chest", "rustic", "chest storage trunk oak iron", chest)
    item("Oak barrel", "rustic", "barrel keg cask wood iron", barrel)
    item("Fieldstone wall", "rustic", "wall stone masonry garden", cobble_wall)
    item("Village well", "rustic", "well water building wood stone", stone_ring, True)
    item("Clay jar", "rustic", "vase pottery clay pot jar", jug)
    item("Wooden bowl", "rustic", "bowl wood dish kitchen", bowl)
    item("Standing stone", "rustic", "stone menhir megalith rock moss", monolith)
    item("Hearth ring", "rustic", "camp hearth stone firewood firepit", stone_ring, False)
    item("Flint axe", "rustic", "axe stone tool wood flint", axe)
    manifest = dict(
        slug="iris-games",
        title="Iron Age homestead",
        creator="Iris Games",
        license="CC0-1.0",
        description="Original models built in metres. Use the door or gate with the timber doorway. The mirror reflects its surroundings in Iris Worlds.",
        topics=["homestead", "iron-age"],
        items=items,
    )
    (folder / "collection.json").write_text(json.dumps(manifest, indent=2) + "\n")


if __name__ == "__main__":
    main()
