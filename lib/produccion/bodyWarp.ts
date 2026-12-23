import { apply, bbox, compose } from "./geometry";
import type { Affine, PatternPiece, Poly, Pt } from "./types";

/**
 * Deformación del arte de frente y espalda entre el talle base y otro talle.
 *
 * Una sola escala (ancho y alto de la pieza) no alcanza: en la moldería
 * graduada el escote y el hombro crecen distinto que el pecho. Con una sola
 * escala el cuello del arte queda más ancho que el de la pieza y la punta del
 * hombro no coincide: quedan franjas sin arte en el hombro.
 *
 * Acá se buscan los puntos de la pieza (punto alto del hombro, punta del
 * hombro, axila, centro, costados, ruedo) en el talle base y en el otro talle,
 * se arma una grilla con ellos y cada celda se lleva con su propia
 * transformación (triángulos). Así cada punto de la moldería cae en su lugar y
 * el arte queda continuo (las rayas se doblan apenas en las líneas de la
 * grilla, pero no se cortan).
 */

export type WarpCell = {
  /** Del talle base (coordenadas de la pieza base) a la pieza destino. */
  map: Affine;
  /** Celda en coordenadas de la pieza destino. */
  clip: Poly;
};

type Features = {
  cx: number;
  top: number; // y del punto alto del hombro
  hps: number; // distancia en x del centro al punto alto del hombro
  tip: Pt; // punta del hombro (lado derecho)
  underarm: Pt; // axila (lado derecho)
  /** y del escote en el centro (punto más bajo del cuello adelante, o atrás). */
  neckY: number | null;
  minX: number;
  maxX: number;
  maxY: number;
};

/** Puntos de la pieza (derecha, sin girar). null si no tiene forma de frente/espalda con hombro. */
export function bodyFeatures(outline: Poly): Features | null {
  const n = outline.length;
  if (n < 8) return null;
  const b = bbox(outline);
  const cx = (b.minX + b.maxX) / 2;
  const H = b.maxY - b.minY;
  // Punto alto del hombro del lado derecho: el más alto con x > centro + 5 %.
  let i0 = -1;
  for (let i = 0; i < n; i++) {
    const p = outline[i];
    if (p.x <= cx + 0.05 * (b.maxX - b.minX)) continue;
    if (i0 < 0 || p.y < outline[i0].y - 1e-6 || (Math.abs(p.y - outline[i0].y) < 0.5 && p.x < outline[i0].x)) i0 = i;
  }
  if (i0 < 0) return null;
  const hpsP = outline[i0];
  if (hpsP.y > b.minY + 0.15 * H) return null;
  // Sentido de recorrido: hacia afuera (x creciente).
  const at = (k: number) => outline[((k % n) + n) % n];
  const dir = at(i0 + 1).x > hpsP.x || (at(i0 + 1).x === hpsP.x && at(i0 - 1).x < hpsP.x) ? 1 : -1;
  // Línea del hombro: casi recta desde el punto alto hasta la punta.
  let tipK = i0;
  for (let s = 1; s < n; s++) {
    const p = at(i0 + dir * s);
    if (p.x < at(i0 + dir * (s - 1)).x - 0.3) break; // empieza la sisa (vuelve hacia adentro)
    const dx = p.x - hpsP.x, dy = p.y - hpsP.y;
    const len = Math.hypot(dx, dy);
    if (len < 1) continue;
    // Todos los puntos intermedios cerca de la cuerda.
    let ok = true;
    for (let t = 1; t < s; t++) {
      const q = at(i0 + dir * t);
      const dist = Math.abs((q.x - hpsP.x) * dy - (q.y - hpsP.y) * dx) / len;
      if (dist > 3) { ok = false; break; }
    }
    // La línea del hombro baja como mucho ~35°.
    if (!ok || dy > dx * 0.75) break;
    tipK = s;
  }
  if (tipK < 1) return null;
  const tip = at(i0 + dir * tipK);
  if (tip.x - hpsP.x < 30) return null;
  // Axila: después de la sisa (que entra), donde el costado se vuelve vertical.
  let minXSeen = tip.x;
  let passedMin = false;
  let underarm: Pt | null = null;
  for (let s = tipK + 1; s < n; s++) {
    const p = at(i0 + dir * s), q = at(i0 + dir * (s - 1));
    if (p.y > b.minY + 0.75 * H) break;
    if (p.x < minXSeen) minXSeen = p.x;
    else if (p.x > minXSeen + 3) passedMin = true;
    const dx = p.x - q.x, dy = p.y - q.y;
    if (passedMin && dy > 0 && Math.hypot(dx, dy) > 2 && Math.abs(dx) < 0.36 * dy) {
      underarm = q;
      break;
    }
  }
  if (!underarm || underarm.y < tip.y + 30) return null;
  // Escote en el centro: el primer cruce del contorno con la vertical del centro.
  let neckY: number | null = null;
  for (let i = 0; i < n; i++) {
    const p = outline[i], q = outline[(i + 1) % n];
    if ((p.x - cx) * (q.x - cx) > 0 || p.x === q.x) continue;
    const y = p.y + ((cx - p.x) / (q.x - p.x)) * (q.y - p.y);
    if (neckY === null || y < neckY) neckY = y;
  }
  if (neckY !== null && (neckY < hpsP.y + 3 || neckY > underarm.y - 3)) neckY = null;
  return { cx, top: hpsP.y, hps: hpsP.x - cx, tip, underarm, neckY, minX: b.minX, maxX: b.maxX, maxY: b.maxY };
}

/** Afín que lleva el triángulo a→b (3 puntos cada uno). */
function triAffine(a: [Pt, Pt, Pt], b: [Pt, Pt, Pt]): Affine | null {
  const [p0, p1, p2] = a, [q0, q1, q2] = b;
  const det = (p1.x - p0.x) * (p2.y - p0.y) - (p2.x - p0.x) * (p1.y - p0.y);
  if (Math.abs(det) < 1e-9) return null;
  // Resolver [a c; b d] * (p - p0) = (q - q0)
  const ux = p1.x - p0.x, uy = p1.y - p0.y, vx = p2.x - p0.x, vy = p2.y - p0.y;
  const ix = q1.x - q0.x, iy = q1.y - q0.y, jx = q2.x - q0.x, jy = q2.y - q0.y;
  const a11 = (ix * vy - jx * uy) / det;
  const a12 = (jx * ux - ix * vx) / det;
  const a21 = (iy * vy - jy * uy) / det;
  const a22 = (jy * ux - iy * vx) / det;
  // pdf-lib/geometry: x' = a x + c y + e ; y' = b x + d y + f
  const m: Affine = { a: a11, c: a12, b: a21, d: a22, e: 0, f: 0 };
  m.e = q0.x - (m.a * p0.x + m.c * p0.y);
  m.f = q0.y - (m.b * p0.x + m.d * p0.y);
  return m;
}

const near = (m: Affine, p: Pt, q: Pt) => {
  const r = apply(m, p);
  return Math.hypot(r.x - q.x, r.y - q.y) < 0.05;
};

/**
 * Celdas para llevar el arte de la pieza base a la pieza destino (las dos sin
 * girar). null si alguna de las dos no tiene la forma esperada: entonces se
 * usa la escala simple de siempre.
 */
export function bodyWarpCells(base: PatternPiece, target: { outline: Poly }): WarpCell[] | null {
  const fb = bodyFeatures(base.outline);
  const ft = bodyFeatures(target.outline);
  if (!fb || !ft) return null;
  const E = 60; // margen alrededor de la pieza (el arte de afuera no se ve)
  // Columnas (x) y filas (y) de la grilla, en el talle base y en el destino.
  const cols = (f: Features) => [f.minX - E, f.minX, f.cx - f.tip.x + f.cx, f.cx - f.hps, f.cx, f.cx + f.hps, f.tip.x, f.maxX, f.maxX + E];
  // Fila extra en el escote del centro (base del cuello) si está en los dos
  // talles y del mismo lado de la punta del hombro: así la línea del cuello del
  // arte cae sobre la del cuello de la pieza también abajo, no solo en el hombro.
  const useNeck =
    fb.neckY !== null && ft.neckY !== null && fb.neckY < fb.tip.y === ft.neckY < ft.tip.y &&
    Math.abs(fb.neckY - fb.tip.y) > 3 && Math.abs(ft.neckY - ft.tip.y) > 3;
  const rows = (f: Features) =>
    [f.top - E, f.top, f.tip.y, ...(useNeck ? [f.neckY!] : []), f.underarm.y, f.maxY, f.maxY + E].sort((a, b) => a - b);
  const cB = cols(fb), rB = rows(fb), cT = cols(ft), rT = rows(ft);
  const underRow = rB.indexOf(fb.underarm.y);
  // Columnas que se tocan (pieza rara): sin malla.
  for (let i = 1; i < cB.length; i++) if (cB[i] - cB[i - 1] < 2 || cT[i] - cT[i - 1] < 2) return null;
  for (let j = 1; j < rB.length; j++) if (rB[j] - rB[j - 1] < 2 || rT[j] - rT[j - 1] < 2) return null;
  // Desde la axila para abajo, los puntos de hombro y cuello no existen: esas
  // columnas siguen la escala del cuerpo (centro y costados).
  const bodyX = (x: number) => {
    const k = (ft.maxX - ft.minX) / (fb.maxX - fb.minX);
    return ft.cx + (x - fb.cx) * k;
  };
  const targetPt = (i: number, j: number): Pt => {
    const x = j >= underRow && i >= 2 && i <= 6 ? bodyX(cB[i]) : cT[i];
    return { x, y: rT[j] };
  };
  const cells: WarpCell[] = [];
  for (let j = 0; j < rB.length - 1; j++) {
    for (let i = 0; i < cB.length - 1; i++) {
      const b00 = { x: cB[i], y: rB[j] }, b10 = { x: cB[i + 1], y: rB[j] }, b01 = { x: cB[i], y: rB[j + 1] }, b11 = { x: cB[i + 1], y: rB[j + 1] };
      const t00 = targetPt(i, j), t10 = targetPt(i + 1, j), t01 = targetPt(i, j + 1), t11 = targetPt(i + 1, j + 1);
      const m1 = triAffine([b00, b10, b11], [t00, t10, t11]);
      if (!m1) return null;
      if (near(m1, b01, t01)) {
        cells.push({ map: m1, clip: [t00, t10, t11, t01] });
        continue;
      }
      const m2 = triAffine([b00, b11, b01], [t00, t11, t01]);
      if (!m2) return null;
      cells.push({ map: m1, clip: [t00, t10, t11] }, { map: m2, clip: [t00, t11, t01] });
    }
  }
  return cells;
}

/** Junta la transformación lienzo→pieza base con cada celda y el giro final. */
export function composeCells(toBase: Affine, cells: WarpCell[], after?: Affine): WarpCell[] {
  return cells.map((c) => ({
    map: after ? compose(compose(toBase, c.map), after) : compose(toBase, c.map),
    clip: after ? c.clip.map((p) => apply(after, p)) : c.clip,
  }));
}
