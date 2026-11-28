// Honeycomb: a hub, an inner ring and an outer ring. 13 stations, 28 routes.
// Hand-laid from the worked example: stations at r=130 / r=270 around (500,320),
// angles 90, 30, -30, -90, -150, 150 degrees, coordinates rounded.
// Waybill values equal the shortest path (checked by scripts/validate-maps.mjs).

const S = (id, name, x, y, label) => ({ id, name, x, y, label });
const R = (id, from, to, length, colour, pair = null) => ({ id, from, to, length, colour, pair });
const W = (id, from, to, value) => ({ id, from, to, value });

export default Object.freeze({
  id: 'honeycomb',
  name: 'Honeycomb',
  kind: 'geometric',
  viewBox: [0, 0, 1000, 640],
  players: { min: 2, max: 4, best: [2, 3] },
  wagons: 22,
  palette: [0, 1, 2, 3, 4, 5, 6, 7],
  stations: [
    S('H', 'Hub', 500, 320, 'ne'),
    S('i1', 'Inner 1', 500, 190, 'n'),
    S('i2', 'Inner 2', 613, 255, 'ne'),
    S('i3', 'Inner 3', 613, 385, 'se'),
    S('i4', 'Inner 4', 500, 450, 's'),
    S('i5', 'Inner 5', 387, 385, 'sw'),
    S('i6', 'Inner 6', 387, 255, 'nw'),
    S('o1', 'Outer 1', 500, 50, 'n'),
    S('o2', 'Outer 2', 734, 185, 'ne'),
    S('o3', 'Outer 3', 734, 455, 'se'),
    S('o4', 'Outer 4', 500, 590, 's'),
    S('o5', 'Outer 5', 266, 455, 'sw'),
    S('o6', 'Outer 6', 266, 185, 'nw'),
  ],
  routes: [
    // spokes (H-i1 and H-i4 doubled)
    R('s1', 'H', 'i1', 2, 0, 'p1'), R('s1b', 'H', 'i1', 2, 6, 'p1'),
    R('s2', 'H', 'i2', 2, 1),
    R('s3', 'H', 'i3', 2, 2),
    R('s4', 'H', 'i4', 2, 3, 'p2'), R('s4b', 'H', 'i4', 2, 7, 'p2'),
    R('s5', 'H', 'i5', 2, 4),
    R('s6', 'H', 'i6', 2, 5),
    // inner ring, grey
    R('r1', 'i1', 'i2', 2, null), R('r2', 'i2', 'i3', 2, null), R('r3', 'i3', 'i4', 2, null),
    R('r4', 'i4', 'i5', 2, null), R('r5', 'i5', 'i6', 2, null), R('r6', 'i6', 'i1', 2, null),
    // struts
    R('t1', 'i1', 'o1', 2, 6), R('t2', 'i2', 'o2', 2, 7), R('t3', 'i3', 'o3', 2, 0),
    R('t4', 'i4', 'o4', 2, 1), R('t5', 'i5', 'o5', 2, 2), R('t6', 'i6', 'o6', 2, 3),
    // outer ring (o2-o3 and o5-o6 doubled)
    R('q1', 'o1', 'o2', 4, 4),
    R('q2', 'o2', 'o3', 4, 5, 'p3'), R('q2b', 'o2', 'o3', 4, 2, 'p3'),
    R('q3', 'o3', 'o4', 4, 6),
    R('q4', 'o4', 'o5', 4, 7),
    R('q5', 'o5', 'o6', 4, 0, 'p4'), R('q5b', 'o5', 'o6', 4, 3, 'p4'),
    R('q6', 'o6', 'o1', 4, 1),
  ],
  waybills: [
    W('w1', 'o1', 'o4', 8), W('w2', 'o1', 'o3', 8), W('w3', 'i1', 'o4', 6),
    W('w4', 'o2', 'o5', 8), W('w5', 'o1', 'o2', 4), W('w6', 'i2', 'i5', 4),
    W('w7', 'o3', 'i6', 6), W('w8', 'o4', 'o6', 8), W('w9', 'o5', 'i2', 6),
    W('w10', 'o6', 'o3', 8), W('w11', 'i3', 'i6', 4), W('w12', 'o2', 'o6', 8),
    W('w13', 'i4', 'o1', 6), W('w14', 'o3', 'o5', 8),
  ],
});
