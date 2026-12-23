import { assemblyTransforms, backgroundTransform, sizeScale } from "./assembly";
import { area, areaOutside, bbox, compose, intersect, intersectionArea, offset, rectPoly, spanAtY, translate, union } from "./geometry";
import { baselineY, gridUnit, gridUnitY, halfFrontCenterSide, legDrawingSide, legGridPoint, normalizeSize, placeElement, safeZoneOverflow, shoulderTop, sizeGroupOf, xFromWearerSide, yFromShoulderTop } from "./rules";
import type {
  Affine,
  AssemblyRule,
  DesignConfig,
  GarmentRequest,
  PatternPiece,
  PlacedElement,
  PlacedText,
  PrintPiece,
  NameRule,
  PieceKind,
  Poly,
  Pt,
  TextStyle,
  Warning,
} from "./types";
import { isHalfFront, isLeg, pieceKey, pieceLabel } from "./types";
import { bodyWarpCells, composeCells, type WarpCell } from "./bodyWarp";

/** Ancho en mm de un texto con alto de mayúsculas `capHeightMm`. */
export const DEFAULT_FONT = "Helvetica-Bold";

export type TextMeasurer = (text: string, font: string, capHeightMm: number) => number;

/** Medidor aproximado (0,62 × alto por carácter) para pruebas y vista previa sin fuentes. */
export const approxMeasurer: TextMeasurer = (text, _font, h) => text.length * h * 0.62;

/** Ancho disponible para un texto centrado a la altura y, dentro de la zona segura. */
function availableWidth(piece: PatternPiece, y: number, centerX: number, marginMm: number): number {
  const inner = offset(piece.outline, -marginMm);
  const span = inner ? spanAtY(inner, y) : null;
  if (!span) return 0;
  // Centrado en centerX: el ancho lo limita el lado más cercano.
  return 2 * Math.max(0, Math.min(centerX - span[0], span[1] - centerX));
}

/** Corta el nombre en dos renglones lo más parejos posible (por palabras). */
export function splitTwoLines(text: string): [string, string] | null {
  const words = text.trim().split(/\s+/);
  if (words.length < 2) return null;
  let best: [string, string] | null = null;
  let bestDiff = Infinity;
  for (let k = 1; k < words.length; k++) {
    const a = words.slice(0, k).join(" "), b = words.slice(k).join(" ");
    const d = Math.abs(a.length - b.length);
    if (d < bestDiff) {
      bestDiff = d;
      best = [a, b];
    }
  }
  return best;
}

/**
 * Renglones de un nombre centrados en `center`: uno, o dos (con la opción y
 * si tiene dos palabras) del mismo alto, separados 20 % del alto.
 */
function nameLines(
  text: string,
  style: TextStyle,
  heightMm: number,
  maxWidth: number,
  measure: TextMeasurer,
  mode: NameRule["twoLines"],
  center: Pt
): { lines: { text: string; center: Pt; heightMm: number; widthMm: number }[]; shrunk: boolean } {
  const one = fitText(text, style, heightMm, maxWidth, measure);
  const parts = mode && mode !== "no" ? splitTwoLines(text) : null;
  if (!parts || (mode === "si_no_entra" && !one.shrunk)) return { lines: [{ text, center, heightMm: one.heightMm, widthMm: one.widthMm }], shrunk: one.shrunk };
  const f = parts.map((t) => fitText(t, style, heightMm, maxWidth, measure));
  const h = Math.min(f[0].heightMm, f[1].heightMm);
  const step = h * 1.2;
  const lines = parts.map((t, i) => {
    const w = h === f[i].heightMm ? f[i].widthMm : fitText(t, style, h, Infinity, measure).widthMm;
    return { text: t, center: { x: center.x, y: center.y + (i === 0 ? -step / 2 : step / 2) }, heightMm: h, widthMm: w };
  });
  return { lines, shrunk: h < heightMm - 1e-6 };
}

function fitText(
  text: string,
  style: TextStyle,
  heightMm: number,
  maxWidth: number,
  measure: TextMeasurer
): { heightMm: number; widthMm: number; shrunk: boolean } {
  // Separación entre letras y contorno también ocupan ancho.
  const extra = (style.letterSpacingMm ?? 0) * Math.max(0, [...text].length - 1) + (style.stroke ? 2 * (style.strokeMm ?? 0) : 0);
  const w = measure(text, style.font, heightMm) + extra;
  if (w <= maxWidth || w === 0) return { heightMm, widthMm: w, shrunk: false };
  const k = maxWidth / w;
  return { heightMm: heightMm * k, widthMm: maxWidth, shrunk: true };
}

export const DESIGN_CLIP_INSET_MM = 1.5;

/**
 * Centro de un rectángulo w × h apoyado en una esquina de la base de la
 * pieza, lo más abajo y hacia el costado posible, a `margin` mm adentro de la
 * línea. Devuelve null si no entra.
 */
export function cornerPlacement(outline: PatternPiece["outline"], w: number, h: number, margin: number, corner: "derecha" | "izquierda" | "centro") {
  const inner = offset(outline, -margin);
  if (!inner) return null;
  const ib = bbox(inner);
  for (let k = 0; k < 120; k++) {
    const yb = ib.maxY - 0.05 - k * 0.5;
    const yt = yb - h;
    if (yt < ib.minY) break;
    let left = -Infinity, right = Infinity, ok = true;
    for (const y of [yb, (yb + yt) / 2, yt]) {
      const sp = spanAtY(inner, y);
      if (!sp) { ok = false; break; }
      left = Math.max(left, sp[0]);
      right = Math.min(right, sp[1]);
    }
    if (!ok || right - left < w) continue;
    const cx = corner === "derecha" ? right - w / 2 - 0.05 : corner === "izquierda" ? left + w / 2 + 0.05 : (left + right) / 2;
    const center = { x: cx, y: (yb + yt) / 2 };
    if (areaOutside(rectPoly(center.x, center.y, w, h), inner) < 0.5) return center;
  }
  return null;
}

/**
 * Axila de una pieza de cuerpo (frente, espalda o mitad de campera) del lado
 * pedido del dibujo: donde termina hacia arriba la costura del costado (casi
 * vertical) y empieza la sisa.
 */
export function sideSeamTop(outline: Poly, side: "min" | "max"): Pt | null {
  const n = outline.length;
  if (n < 4) return null;
  const b = bbox(outline);
  const sg = side === "max" ? 1 : -1;
  let s0 = -1;
  for (let i = 0; i < n; i++) {
    const q = outline[i];
    if (q.y < b.minY + 0.6 * (b.maxY - b.minY)) continue;
    if (s0 < 0 || sg * q.x > sg * outline[s0].x) s0 = i;
  }
  if (s0 < 0) return null;
  const at = (k: number) => outline[((k % n) + n) % n];
  // Hacia arriba por el costado.
  const dir = at(s0 + 1).y < at(s0 - 1).y ? 1 : -1;
  let k = s0, travelled = 0;
  for (let step = 1; step < n; step++) {
    const p = at(s0 + dir * (step - 1)), q = at(s0 + dir * step);
    const dx = q.x - p.x, dy = q.y - p.y;
    const len = Math.hypot(dx, dy);
    if (len < 0.01) continue;
    // Se acepta si sube y es casi vertical; si dobla hacia adentro, empezó la sisa.
    if (dy < 0 && Math.abs(dx) <= 0.6 * -dy) { k = s0 + dir * step; travelled += len; continue; }
    if (travelled > 30) break;
    if (dy >= 0) break;
    k = s0 + dir * step; // el ruedo puede tener una esquina: seguir un poco
    travelled += len;
  }
  return travelled > 30 ? at(k) : null;
}

/**
 * Indicador de talle en cada pieza (para juntarlas después del corte):
 * - Frente (y cada mitad del frente de una campera): abajo al centro.
 * - Espalda: abajo a la derecha (del dibujo).
 * - Manga: en el punto lateral de la axila (esquina de la sisa), apenas abajo.
 * - El resto (cintura, puños, capucha…): abajo, contra un costado.
 */
export function indicatorEverywhere(piece: PatternPiece, side: "min" | "max", w: number, h: number, belowMm: number, margin: number) {
  const inner = offset(piece.outline, -margin);
  if (!inner) return null;
  const b = bbox(piece.outline);
  const H = b.maxY - b.minY;
  const fits = (c: Pt) => areaOutside(rectPoly(c.x, c.y, w, h), inner) < 0.5;
  // Contra el borde del lado pedido, a la altura y.
  const hug = (y: number): Pt | null => {
    let left = -Infinity, right = Infinity;
    for (const yy of [y - h / 2, y, y + h / 2]) {
      const sp = spanAtY(inner, yy);
      if (!sp) return null;
      left = Math.max(left, sp[0]);
      right = Math.min(right, sp[1]);
    }
    if (right - left < w) return null;
    return { x: side === "max" ? right - w / 2 - 0.05 : left + w / 2 + 0.05, y };
  };
  const search = (y0: number, dir: 1 | -1) => {
    for (let k = 0; k < 120; k++) {
      const c = hug(y0 + dir * k);
      if (c && fits(c)) return c;
    }
    return null;
  };
  const kind = piece.kind;
  if (kind === "frente" || isHalfFront(kind)) return cornerPlacement(piece.outline, w, h, margin, "centro");
  if (kind === "espalda") return cornerPlacement(piece.outline, w, h, margin, "derecha");
  if (kind === "manga_izq" || kind === "manga_der") {
    // La copa (más ancha) arriba o abajo según cómo esté dibujada.
    const span = (y: number) => {
      const sp = spanAtY(piece.outline, y);
      return sp ? sp[1] - sp[0] : 0;
    };
    // La punta de la copa es la punta angosta (el puño, aunque sea corto, es más ancho).
    const capTop = span(b.minY + 0.05 * H) <= span(b.maxY - 0.05 * H);
    // Esquina de la sisa (axila): el punto más afuera del lado pedido.
    const pts = piece.outline;
    const corner = pts.reduce((t, q) => ((side === "max" ? q.x > t.x : q.x < t.x) ? q : t), pts[0]);
    if (corner) return search(corner.y + (capTop ? 1 : -1) * (belowMm + h / 2), capTop ? 1 : -1);
  }
  return cornerPlacement(piece.outline, w, h, margin, side === "max" ? "derecha" : "izquierda");
}

/** Cruces de la horizontal y con el contorno: [el de más a la izquierda, el de más a la derecha]. */
function outerSpanAtY(poly: Poly, y: number): [number, number] | null {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[j], c = poly[i];
    if ((a.y - y) * (c.y - y) > 0 || a.y === c.y) continue;
    const x = a.x + ((y - a.y) / (c.y - a.y)) * (c.x - a.x);
    lo = Math.min(lo, x);
    hi = Math.max(hi, x);
  }
  return hi > lo ? [lo, hi] : null;
}

/** Cruces de la vertical x con el contorno: [arriba, abajo]. */
function edgesAtX(poly: Poly, x: number): [number, number] | null {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[j], c = poly[i];
    if ((a.x - x) * (c.x - x) > 0 || a.x === c.x) continue;
    const y = a.y + ((x - a.x) / (c.x - a.x)) * (c.y - a.y);
    lo = Math.min(lo, y);
    hi = Math.max(hi, y);
  }
  return hi > lo ? [lo, hi] : null;
}

/**
 * Indicador a tantos mm de los bordes de la pieza (medidos desde el borde del
 * arte hasta la línea de la pieza, en esa altura o en ese ancho):
 * posX desde la izquierda/derecha del dibujo o centrado; posY desde arriba o
 * desde abajo. Devuelve el centro.
 */
export function indicatorAtMm(
  outline: Poly,
  w: number,
  h: number,
  posX: { from: "izquierda" | "derecha" | "centro"; mm: number } = { from: "centro", mm: 0 },
  posY: { from: "arriba" | "abajo"; mm: number } = { from: "abajo", mm: 10 }
): Pt | null {
  const b = bbox(outline);
  let c: Pt = { x: (b.minX + b.maxX) / 2, y: posY.from === "arriba" ? b.minY + posY.mm + h / 2 : b.maxY - posY.mm - h / 2 };
  // Se ajusta x e y alternando (el borde depende de la altura y viceversa).
  for (let k = 0; k < 6; k++) {
    // Horizontal: bordes izquierdo y derecho a lo alto del arte.
    let left = -Infinity, right = Infinity;
    for (const yy of [c.y - h / 2, c.y, c.y + h / 2]) {
      const sp = outerSpanAtY(outline, yy);
      if (!sp) continue;
      left = Math.max(left, sp[0]);
      right = Math.min(right, sp[1]);
    }
    if (!Number.isFinite(left) || !Number.isFinite(right)) return null;
    // Al centro: el centro de la pieza (no se corre por el escote o la sisa).
    const x = posX.from === "izquierda" ? left + posX.mm + w / 2 : posX.from === "derecha" ? right - posX.mm - w / 2 : (b.minX + b.maxX) / 2;
    // Vertical: borde de arriba (o de abajo) a lo ancho del arte.
    let top = -Infinity, bottom = Infinity;
    for (const xx of [x - w / 2, x, x + w / 2]) {
      const e = edgesAtX(outline, xx);
      if (!e) continue;
      top = Math.max(top, e[0]);
      bottom = Math.min(bottom, e[1]);
    }
    if (!Number.isFinite(top) || !Number.isFinite(bottom)) return null;
    const y = posY.from === "arriba" ? top + posY.mm + h / 2 : bottom - posY.mm - h / 2;
    if (Math.abs(x - c.x) < 0.01 && Math.abs(y - c.y) < 0.01) break;
    c = { x, y };
  }
  return c;
}

/** Talle para costurera (texto chico) en un rincón de la base. */
function sizeTagText(
  piece: PatternPiece,
  tag: DesignConfig["sizeTag"],
  bgColor: string | null | undefined,
  measure: TextMeasurer,
  corner: "derecha" | "izquierda" | "centro",
  flipped = false,
  /** Parado contra el costado (la parte de arriba de las letras hacia el borde). */
  vertical = false
): PlacedText | null {
  const color = !tag.color || tag.color === "auto" ? contrastOn(bgColor) : tag.color;
  const style: TextStyle = { font: tag.font || DEFAULT_FONT, fill: color };
  const w = measure(piece.sizeLabel, style.font, tag.heightMm);
  const pb = bbox(piece.outline);
  const pc = { x: (pb.minX + pb.maxX) / 2, y: (pb.minY + pb.maxY) / 2 };
  const flip = (p: { x: number; y: number }) => ({ x: 2 * pc.x - p.x, y: 2 * pc.y - p.y });
  const placeOn = flipped ? piece.outline.map(flip) : piece.outline;
  const vert = vertical && corner !== "centro";
  const c0 = vert ? sideCornerPlacement(placeOn, tag.heightMm, w, tag.marginMm, corner as "derecha" | "izquierda") : cornerPlacement(placeOn, w, tag.heightMm, tag.marginMm, corner);
  if (!c0) return null;
  const rot = vert ? (corner === "derecha" ? 90 : 270) : 0;
  return { kind: "talle", text: piece.sizeLabel, center: flipped ? flip(c0) : c0, heightMm: tag.heightMm, widthMm: w, style, rotation: (rot + (flipped ? 180 : 0)) % 360 };
}

/**
 * Caja w×h contra el costado pedido, lo más abajo posible desde el rincón de
 * abajo de ese costado (la base puede subir hacia ese lado, como en la capucha).
 */
function sideCornerPlacement(outline: Poly, w: number, h: number, margin: number, side: "derecha" | "izquierda"): Pt | null {
  const inner = offset(outline, -margin);
  if (!inner) return null;
  const ib = bbox(inner);
  const W = ib.maxX - ib.minX;
  const pts = inner.filter((p) => (side === "derecha" ? p.x > ib.maxX - W / 3 : p.x < ib.minX + W / 3));
  if (!pts.length) return null;
  const corner = pts.reduce((t, q) => (q.y > t.y ? q : t));
  for (let k = 0; k < 400; k++) {
    const yb = corner.y - 0.05 - k * 0.5;
    const yt = yb - h;
    if (yt < ib.minY) break;
    let left = -Infinity, right = Infinity, ok = true;
    for (const y of [yb, (yb + yt) / 2, yt]) {
      const sp = spanAtY(inner, y);
      if (!sp) { ok = false; break; }
      left = Math.max(left, sp[0]);
      right = Math.min(right, sp[1]);
    }
    if (!ok || right - left < w) continue;
    const center = { x: side === "derecha" ? right - w / 2 - 0.05 : left + w / 2 + 0.05, y: (yb + yt) / 2 };
    if (areaOutside(rectPoly(center.x, center.y, w, h), inner) < 0.5) return center;
  }
  return null;
}

/**
 * Pieza extra con un costado recto y el otro curvo (capucha): lado del
 * costado curvo, donde su rincón de abajo queda metido respecto del ancho
 * máximo. null si los dos costados son parecidos (cintura, puño).
 */
export function curvedSideOf(outline: Poly): "derecha" | "izquierda" | null {
  const b = bbox(outline);
  const W = b.maxX - b.minX, H = b.maxY - b.minY;
  if (W <= 0 || H <= 0) return null;
  // Rincón de abajo de cada lado: el punto más bajo en el tercio de ese lado.
  const lowest = (pts: Poly) => pts.reduce((t, q) => (q.y > t.y ? q : t));
  const right = outline.filter((p) => p.x > b.maxX - W / 3);
  const left = outline.filter((p) => p.x < b.minX + W / 3);
  if (!right.length || !left.length) return null;
  const insetR = b.maxX - lowest(right).x, insetL = lowest(left).x - b.minX;
  if (Math.abs(insetR - insetL) < 0.05 * W) return null;
  return insetR > insetL ? "derecha" : "izquierda";
}

/**
 * Simulador de puño: la franja de la pieza a menos de `heightMm` de la base
 * (el ruedo de la manga o de la pierna), a todo el ancho.
 */
export function cuffBand(outline: Poly, heightMm: number, atTop = false): Poly | null {
  const b = bbox(outline);
  const y0 = atTop ? b.minY - 1 : b.maxY - heightMm;
  const y1 = atTop ? b.minY + heightMm : b.maxY + 1;
  const band: Poly = [
    { x: b.minX - 1, y: y0 },
    { x: b.maxX + 1, y: y0 },
    { x: b.maxX + 1, y: y1 },
    { x: b.minX - 1, y: y1 },
  ];
  return intersect(outline, band);
}

/**
 * Esquina alta de la cintura de una pierna de short (el tiro trasero): el
 * punto más alto, la dirección de la cintura hacia el otro costado, la
 * perpendicular hacia adentro de la pieza y el ángulo de esa línea.
 */
export function waistCorner(piece: PatternPiece) {
  const b = bbox(piece.outline);
  const top = piece.outline.reduce((t, q) => (q.y < t.y ? q : t));
  const toRight = top.x < (b.minX + b.maxX) / 2;
  // La cintura: el borde de arriba, del lado opuesto a la esquina, a ~40% del ancho.
  const xs = toRight ? top.x + 0.4 * (b.maxX - b.minX) : top.x - 0.4 * (b.maxX - b.minX);
  const sp = topAtX(piece.outline, xs);
  const far = { x: xs, y: sp ?? top.y };
  const len = Math.hypot(far.x - top.x, far.y - top.y) || 1;
  const dir = { x: (far.x - top.x) / len, y: (far.y - top.y) / len };
  // Perpendicular que apunta hacia abajo (adentro de la pieza).
  let down = { x: -dir.y, y: dir.x };
  if (down.y < 0) down = { x: -down.x, y: -down.y };
  // Ángulo para que el arte se lea de izquierda a derecha sobre la cintura.
  let angle = (Math.atan2(dir.y, dir.x) * 180) / Math.PI;
  if (angle > 90) angle -= 180;
  if (angle < -90) angle += 180;
  return { top, dir, down, angle };
}

/** Y del borde de arriba de un polígono en una X dada. */
function topAtX(poly: PatternPiece["outline"], x: number): number | null {
  let best: number | null = null;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[j], c = poly[i];
    if ((a.x <= x && x < c.x) || (c.x <= x && x < a.x)) {
      const y = a.y + ((x - a.x) * (c.y - a.y)) / (c.x - a.x);
      if (best === null || y < best) best = y;
    }
  }
  return best;
}

/** Blanco sobre fondos oscuros, casi negro sobre claros. */
export function contrastOn(bg?: string | null): string {
  if (!bg || !/^#?[0-9a-f]{6}$/i.test(bg.replace("#", "").padStart(6, "0"))) return "#141414";
  const n = parseInt(bg.replace("#", ""), 16);
  const lum = (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
  return lum < 0.5 ? "#FFFFFF" : "#141414";
}

/**
 * Modo "piezas": lienzo del diseño → pieza de otro talle.
 * Primero se lleva el arte a la pieza del talle base (deshaciendo su lugar y
 * su giro en el archivo), después se escala en proporción al ancho desde el
 * centro y el punto más alto del hombro. Así todo lo que está en el arte
 * (escudo, logos) cae en las mismas unidades de la grilla en cada talle.
 */
export function designToPiece(
  ref: NonNullable<DesignConfig["background"]["pieces"]>[PieceKind],
  base: PatternPiece,
  target: PatternPiece,
  opts: { fit?: "ajustar" | "ancho" } = {}
): Affine {
  const b = ref!.box;
  const canvasToRefLocal: Affine =
    ref!.rotation === 180 ? { a: -1, b: 0, c: 0, d: -1, e: b.maxX, f: b.maxY } : translate(-b.minX, -b.minY);
  const bb = bbox(base.outline);
  const toBase = compose(canvasToRefLocal, translate(bb.minX, bb.minY));
  // Si en la moldería esta pieza está dibujada girada 180° respecto del talle
  // base, el arte se lleva a la pieza "derecha" y después se gira con ella.
  const flipped = rotatedVsBase(base, target);
  const tb = bbox(target.outline);
  const center = { x: (tb.minX + tb.maxX) / 2, y: (tb.minY + tb.maxY) / 2 };
  const rot: Affine = { a: -1, b: 0, c: 0, d: -1, e: 2 * center.x, f: 2 * center.y };
  const upright = flipped ? { ...target, outline: target.outline.map((p) => ({ x: 2 * center.x - p.x, y: 2 * center.y - p.y })), shoulderPoint: undefined } : target;
  const sx = (tb.maxX - tb.minX) / (bb.maxX - bb.minX);
  const topB = shoulderTop(base).y;
  const topT = shoulderTop(upright).y;
  const sy = opts.fit === "ancho" ? sx : (tb.maxY - topT) / (bb.maxY - topB || 1);
  const refL = { x: (bb.minX + bb.maxX) / 2, y: topB };
  const refS = { x: (tb.minX + tb.maxX) / 2, y: topT };
  const scale: Affine = { a: sx, b: 0, c: 0, d: sy, e: refS.x - sx * refL.x, f: refS.y - sy * refL.y };
  const m = compose(toBase, scale);
  return flipped ? compose(m, rot) : m;
}

/**
 * Igual que designToPiece pero por zonas (ver bodyWarp): frente y espalda con
 * hombro reconocible en los dos talles. null si no aplica (se usa la escala
 * simple) o si es el mismo talle.
 */
export function designToPieceCells(
  ref: NonNullable<DesignConfig["background"]["pieces"]>[PieceKind],
  base: PatternPiece,
  target: PatternPiece,
  opts: { fit?: "ajustar" | "ancho" } = {}
): WarpCell[] | null {
  if (!ref || base === target || opts.fit === "ancho") return null;
  const half = isHalfFront(target.kind);
  if (target.kind !== "frente" && target.kind !== "espalda" && !half) return null;
  const b = ref.box;
  const canvasToRefLocal: Affine =
    ref.rotation === 180 ? { a: -1, b: 0, c: 0, d: -1, e: b.maxX, f: b.maxY } : translate(-b.minX, -b.minY);
  const bb = bbox(base.outline);
  const toBase = compose(canvasToRefLocal, translate(bb.minX, bb.minY));
  const flipped = rotatedVsBase(base, target);
  const tb = bbox(target.outline);
  const center = { x: (tb.minX + tb.maxX) / 2, y: (tb.minY + tb.maxY) / 2 };
  const rot: Affine = { a: -1, b: 0, c: 0, d: -1, e: 2 * center.x, f: 2 * center.y };
  const upright = flipped ? target.outline.map((p) => ({ x: 2 * center.x - p.x, y: 2 * center.y - p.y })) : target.outline;
  // Mitad de frente (campera): se completa con su espejo sobre el borde del
  // centro para reconocer cuello y hombro como en un frente entero; las celdas
  // quedan en las coordenadas de la mitad (la mitad no se mueve).
  const bOut = half ? wholeFromHalf(base.outline) : base.outline;
  const tOut = half ? wholeFromHalf(upright) : upright;
  if (!bOut || !tOut) return null;
  const cells = bodyWarpCells({ ...base, outline: bOut }, { outline: tOut });
  return cells ? composeCells(toBase, cells, flipped ? rot : undefined) : null;
}

/** Frente entero a partir de una mitad: la mitad más su espejo sobre el borde del centro (cierre). */
export function wholeFromHalf(outline: Poly): Poly | null {
  const side = halfFrontCenterSide({ outline });
  if (!side) return null;
  const b = bbox(outline);
  const edge = side === "max" ? b.maxX : b.minX;
  // Los puntos pegados al borde del centro van justo al borde (si no, quedaría una ranura).
  const snapped = outline.map((p) => (Math.abs(p.x - edge) < 3 ? { x: edge, y: p.y } : p));
  const mirror = snapped.map((p) => ({ x: 2 * edge - p.x, y: p.y }));
  return union([snapped, mirror]);
}

const flipCache = new WeakMap<PatternPiece, Map<PatternPiece, boolean>>();
/** ¿La pieza del talle está dibujada girada 180° respecto de la del talle base? (comparando formas normalizadas) */
export function rotatedVsBase(base: PatternPiece, target: PatternPiece): boolean {
  if (base === target) return false;
  let m = flipCache.get(base);
  if (!m) flipCache.set(base, (m = new Map()));
  const hit = m.get(target);
  if (hit !== undefined) return hit;
  const norm = (poly: Poly, r: boolean): Poly => {
    const q = bbox(poly);
    const w = q.maxX - q.minX || 1, h = q.maxY - q.minY || 1;
    return poly.map((p) => {
      let x = (p.x - q.minX) / w, y = (p.y - q.minY) / h;
      if (r) { x = 1 - x; y = 1 - y; }
      return { x: x * 1000, y: y * 1000 };
    });
  };
  const nb = norm(base.outline, false);
  const iou = (t: Poly) => {
    const i = intersectionArea(nb, t);
    return i / (area(nb) + area(t) - i || 1);
  };
  const res = iou(norm(target.outline, true)) > iou(norm(target.outline, false)) + 0.05;
  m.set(target, res);
  return res;
}

export type BuildInput = {
  /** Piezas del modelo, de todos los talles. */
  pieces: PatternPiece[];
  assembly: AssemblyRule[];
  design: DesignConfig;
  garments: GarmentRequest[];
  measure: TextMeasurer;
};

export type BuildResult = { prints: PrintPiece[]; warnings: Warning[]; missingSizes: string[] };

/**
 * Campera con el frente en dos mitades: el frente entero armado (las mitades
 * juntas en el cierre, la derecha de quien la usa a la izquierda del dibujo,
 * ruedos alineados) y dónde quedó cada mitad (dx, dy: de la mitad al entero).
 */
export function halfFrontLayout(sizePieces: PatternPiece[]) {
  const izq = sizePieces.find((p) => p.kind === "frente_izq");
  const der = sizePieces.find((p) => p.kind === "frente_der");
  if (!izq || !der) return null;
  const OVER = 0.25; // se pisan un poco para que la unión sea una sola pieza
  const place = (p: PatternPiece, fallback: "min" | "max") => {
    const b = bbox(p.outline);
    const side = halfFrontCenterSide(p) ?? fallback;
    // Cierre del lado "max" → va a la izquierda del dibujo (termina en x = 0).
    const dx = side === "max" ? -b.maxX + OVER : -b.minX - OVER;
    const dy = -baselineY(p);
    return { piece: p, dx, dy, minX: b.minX + dx, maxX: b.maxX + dx };
  };
  const parts = [place(der, "max"), place(izq, "min")];
  const outline = union(parts.map((h) => h.piece.outline.map((q) => ({ x: q.x + h.dx, y: q.y + h.dy }))));
  if (!outline) return null;
  const whole: PatternPiece = { id: `${izq.id}+${der.id}`, modelId: izq.modelId, sizeLabel: izq.sizeLabel, kind: "frente", outline };
  return { whole, parts };
}

/** Arma todas las piezas a imprimir de un pedido (una variante: jugador o arquero). */
export function buildPrintPieces({ pieces, assembly, design, garments, measure }: BuildInput): BuildResult {
  const bySize = new Map<string, PatternPiece[]>();
  for (const p of pieces) {
    const k = normalizeSize(p.sizeLabel);
    const list = bySize.get(k) ?? [];
    list.push(p);
    bySize.set(k, list);
  }
  const base = bySize.get(normalizeSize(design.baseSizeLabel)) ?? [];
  const prints: PrintPiece[] = [];
  const warnings: Warning[] = [];
  const missing = new Set<string>();

  // Las transformaciones dependen solo del talle: se calculan una vez por talle.
  const cache = new Map<string, { scale: number; t: ReturnType<typeof assemblyTransforms> }>();

  for (const g of garments) {
    const sizePieces = bySize.get(normalizeSize(g.sizeLabel));
    if (!sizePieces?.length) {
      missing.add(g.sizeLabel);
      continue;
    }
    let c = cache.get(g.sizeLabel);
    if (!c) {
      const scale = base.length ? sizeScale(sizePieces, base) : 1;
      c = { scale, t: assemblyTransforms(sizePieces, assembly, scale) };
      cache.set(g.sizeLabel, c);
    }

    // Indicador de talle (arte + letra) con centro y giro dados.
    const drawIndicator = (
      piece: PatternPiece,
      center: Pt,
      angle: number,
      out: { elements: PlacedElement[]; texts: PlacedText[]; boxes: PrintPiece["boxes"]; pieceWarnings: Warning[] }
    ) => {
      const ind = design.sizeIndicator;
      const { elements, texts, boxes, pieceWarnings } = out;
      const w = ind.widthMm;
      const h = w * (ind.artAspect || 1);
      // Todo lo del indicador gira junto alrededor de su centro.
      const rot = (p: { x: number; y: number }) => {
        if (!angle) return p;
        const r = (angle * Math.PI) / 180, cos = Math.cos(r), sin = Math.sin(r);
        const dx = p.x - center.x, dy = p.y - center.y;
        return { x: center.x + cos * dx - sin * dy, y: center.y + sin * dx + cos * dy };
      };
      if (ind.artPath) elements.push({ elementId: "indicador-talle", label: "Indicador de talle", center, widthMm: w, heightMm: h, filePath: ind.artPath, rotation: angle || undefined });
      else boxes.push({ center, widthMm: w, heightMm: h, strokeMm: 0.6, color: ind.boxColor || contrastOn(design.background.color) });
      const textCenter = rot({ x: center.x - w / 2 + ind.textX * w, y: center.y - h / 2 + ind.textY * h });
      const style: TextStyle = { font: ind.font || DEFAULT_FONT, fill: ind.textColor || "#FFFFFF" };
      // Si el talle es largo (2XL, 10) y hay un largo máximo, se achica la letra.
      let th = ind.textHeightMm;
      let tw = measure(piece.sizeLabel, style.font, th);
      if (ind.textMaxWidthMm && ind.textMaxWidthMm > 0 && tw > ind.textMaxWidthMm) {
        th *= ind.textMaxWidthMm / tw;
        tw = ind.textMaxWidthMm;
      }
      texts.push({ kind: "talle", text: piece.sizeLabel, center: textCenter, heightMm: th, widthMm: tw, style, rotation: (ind.textRotation ?? 0) + angle, align: ind.textAlign ?? "centro" });
      if (safeZoneOverflow(piece, center, w, h, design.safeMarginMm) > 1) {
        pieceWarnings.push({ pieceId: piece.id, message: `El indicador de talle queda a menos de ${design.safeMarginMm} mm del borde en talle ${piece.sizeLabel}` });
      }
    };

    // Elementos, número, nombre e indicadores de una pieza (o del frente
    // entero armado con las dos mitades de una campera).
    const content = (piece: PatternPiece) => {
      const group = sizeGroupOf(piece.sizeLabel);
      const pieceWarnings: Warning[] = [];
      const elements: PlacedElement[] = [];
      const texts: PlacedText[] = [];
      const b = bbox(piece.outline);
      const centerX = (b.minX + b.maxX) / 2;

      for (const el of design.elements.filter((e) => e.pieceKind === piece.kind)) {
        const pl = placeElement(piece, el);
        if (el.content === "nombre") {
          // Nombre adelante: texto en el lugar del elemento, del ancho del elemento como máximo.
          // Nombre distinto al frente si lo cargaron; si no, el mismo de atrás.
          const txt = g.frontName?.trim() || g.name?.trim();
          if (!txt) continue;
          const style = el.style ?? design.name.style;
          const h = el.textHeightMm?.[group] ?? 22;
          const maxW = Math.min(pl.widthMm, availableWidth(piece, pl.center.y, pl.center.x, design.safeMarginMm));
          const fit = nameLines(txt, style, h, maxW, measure, el.twoLines ?? design.name.twoLines, pl.center);
          for (const l of fit.lines) texts.push({ kind: "nombre", text: l.text, center: l.center, heightMm: l.heightMm, widthMm: l.widthMm, style });
          if (fit.shrunk) pieceWarnings.push({ pieceId: piece.id, message: `El nombre de adelante «${txt}» se achicó a ${fit.lines[0].heightMm.toFixed(0)} mm en talle ${piece.sizeLabel}` });
          continue;
        }
        elements.push({ elementId: el.id, label: el.label, filePath: el.filePath, ...pl });
        if (safeZoneOverflow(piece, pl.center, pl.widthMm, pl.heightMm, design.safeMarginMm) > 1) {
          pieceWarnings.push({
            pieceId: piece.id,
            message: `${el.label} queda a menos de ${design.safeMarginMm} mm del borde en ${piece.kind} talle ${piece.sizeLabel}`,
          });
        }
      }

      // Número
      const nr = design.number;
      if (nr.enabled && g.number && nr.pieceKinds.includes(piece.kind) && isLeg(piece.kind)) {
        // Short: en el delantero de la pierna, a mitad de camino entre el
        // costado (centro de la pieza) y la entrepierna.
        // Grilla 10 × 10 de la pierna: desde la base y desde un costado; el
        // número dado es el centro del número.
        const h = nr.shortHeightMm?.[group] ?? 100;
        const sideSel = nr.shortSide ?? "delantero";
        const side = sideSel === "delantero" || sideSel === "trasero" ? legDrawingSide(piece, sideSel) : sideSel;
        const { x, y } = legGridPoint(piece, side, nr.shortFromSideUnits ?? 2.5, nr.shortFromBaseUnits ?? 2.5);
        const fit = fitText(g.number, nr.style, h, availableWidth(piece, y, x, design.safeMarginMm), measure);
        texts.push({ kind: "numero", text: g.number, center: { x, y }, heightMm: fit.heightMm, widthMm: fit.widthMm, style: nr.style });
        if (fit.shrunk) pieceWarnings.push({ pieceId: piece.id, message: `El número ${g.number} del short se achicó a ${fit.heightMm.toFixed(0)} mm en talle ${piece.sizeLabel}` });
      } else if (nr.enabled && g.number && nr.pieceKinds.includes(piece.kind)) {
        const isFront = piece.kind === "frente";
        const h = (isFront ? nr.frontHeightMm : undefined)?.[group] ?? nr.heightMm[group];
        const y = yFromShoulderTop(piece, isFront ? (nr.frontFromShoulderTopUnits ?? nr.fromShoulderTopUnits) : nr.fromShoulderTopUnits);
        const x = isFront && nr.frontSide && nr.frontSide !== "centro"
          ? xFromWearerSide(piece, nr.frontSide, nr.frontFromSideUnits ?? 2.5)
          : centerX;
        const fit = fitText(g.number, nr.style, h, availableWidth(piece, y, x, design.safeMarginMm), measure);
        texts.push({ kind: "numero", text: g.number, center: { x, y }, heightMm: fit.heightMm, widthMm: fit.widthMm, style: nr.style });
        if (fit.shrunk) {
          pieceWarnings.push({ pieceId: piece.id, message: `El número ${g.number} se achicó a ${fit.heightMm.toFixed(0)} mm para entrar en talle ${piece.sizeLabel}` });
        }
      }

      // Elementos (y el número) que se pisan en la misma pieza: uno tapa al otro.
      {
        const boxesOf = [
          ...elements.map((e) => ({ label: e.label, x: e.center.x, y: e.center.y, w: e.widthMm, h: e.heightMm })),
          ...texts.filter((t) => t.kind === "numero").map((t) => ({ label: `el número ${t.text}`, x: t.center.x, y: t.center.y, w: t.widthMm, h: t.heightMm })),
        ];
        for (let i = 0; i < boxesOf.length; i++)
          for (let j = i + 1; j < boxesOf.length; j++) {
            const a = boxesOf[i], c = boxesOf[j];
            const ox = Math.min(a.x + a.w / 2, c.x + c.w / 2) - Math.max(a.x - a.w / 2, c.x - c.w / 2);
            const oy = Math.min(a.y + a.h / 2, c.y + c.h / 2) - Math.max(a.y - a.h / 2, c.y - c.h / 2);
            if (ox > 0 && oy > 0 && ox * oy > 0.15 * Math.min(a.w * a.h, c.w * c.h))
              pieceWarnings.push({ pieceId: piece.id, message: `${a.label} y ${c.label} se pisan en ${pieceLabel(piece).toLowerCase()} talle ${piece.sizeLabel} (${c.label} tapa a ${a.label})` });
          }
      }

      // Nombre (arriba en la espalda)
      const nm = design.name;
      if (nm.enabled && g.name && piece.kind === "espalda") {
        const y = yFromShoulderTop(piece, nm.fromShoulderTopUnits);
        const max = availableWidth(piece, y, centerX, design.safeMarginMm) * nm.maxWidthFraction;
        const text = g.name.toUpperCase();
        const fit = nameLines(text, nm.style, nm.heightMm, max, measure, nm.twoLines, { x: centerX, y });
        for (const l of fit.lines) texts.push({ kind: "nombre", text: l.text, center: l.center, heightMm: l.heightMm, widthMm: l.widthMm, style: nm.style });
        // En dos renglones el nombre baja: avisar si toca el número.
        const num = texts.find((t) => t.kind === "numero");
        const last = fit.lines[fit.lines.length - 1];
        if (fit.lines.length > 1 && num && last.center.y + last.heightMm / 2 > num.center.y - num.heightMm / 2)
          pieceWarnings.push({ pieceId: piece.id, message: `El nombre en dos renglones «${text}» toca el número en talle ${piece.sizeLabel}: subí el nombre o bajá el número` });
      }

      // Talle en la esquina: contra el borde de la base, adentro de la línea
      // (queda dentro del ruedo y no pisa el contorno).
      const tag = design.sizeTag;
      const boxes: PrintPiece["boxes"] = [];
      if (tag.enabled && (tag.pieceKinds.includes(piece.kind) || (piece.kind === "otra" && tag.extras !== false)) && !piece.id.includes("+")) {
        const color = !tag.color || tag.color === "auto" ? contrastOn(design.background.color) : tag.color;
        const style: TextStyle = { font: tag.font || DEFAULT_FONT, fill: color };
        const w = measure(piece.sizeLabel, style.font, tag.heightMm);
        if ((piece.kind === "manga_izq" || piece.kind === "manga_der") && tag.sleeveAt !== "puno") {
          // Manga: en el punto de la axila (lo más afuera de la manga, a un costado).
          const side = tag.corner === "izquierda" ? "min" : "max";
          const center = indicatorEverywhere(piece, side, w, tag.heightMm, 0.5, tag.marginMm);
          if (center) texts.push({ kind: "talle", text: piece.sizeLabel, center, heightMm: tag.heightMm, widthMm: w, style, rotation: 0 });
          else pieceWarnings.push({ pieceId: piece.id, message: `No entra el talle en la axila de ${piece.kind} talle ${piece.sizeLabel}` });
        } else {
          // El ruedo es la base de la pieza. Si esta pieza está dibujada al revés
          // respecto del talle base (puño o ruedo arriba), va arriba y dado vuelta.
          const basePiece = base.find((p) => pieceKey(p) === pieceKey(piece));
          const flipped = !!basePiece && rotatedVsBase(basePiece, piece);
          // Capucha (costado recto y costado curvo): en el rincón de abajo del
          // costado curvo, parado contra ese borde; en la capucha espejada, del otro lado.
          const curved = piece.kind === "otra" ? curvedSideOf(flipped ? piece.outline.map((p) => ({ x: -p.x, y: -p.y })) : piece.outline) : null;
          const tt = curved ? sizeTagText(piece, tag, design.background.color, measure, curved, flipped, true) : sizeTagText(piece, tag, design.background.color, measure, tag.corner, flipped);
          if (tt) texts.push(tt);
          else pieceWarnings.push({ pieceId: piece.id, message: `No entra el talle en la esquina de ${piece.kind} talle ${piece.sizeLabel}` });
        }
      }

      // Indicador de talle tipo escudo (opcional): arte + letra del talle, en
      // la pieza elegida (target), a tantos mm de los bordes.
      const ind = design.sizeIndicator;
      const tgt = ind?.target ?? null;
      const legacyLeg = !tgt && !!ind?.enabled && !!ind.shortKind && ind.shortKind === piece.kind;
      const legacy = !tgt && !!ind?.enabled && ind.pieceKind === piece.kind;
      if (ind?.enabled && ((tgt && tgt === pieceKey(piece)) || legacy || legacyLeg)) {
        const w = ind.widthMm, h = w * (ind.artAspect || 1);
        let center: Pt | null;
        let angle = 0;
        if (isLeg(piece.kind)) {
          // Pierna: en la esquina alta de la cintura (tiro), siguiendo la pendiente
          // de la cintura, a tantos mm de la cintura y del tiro (bordes del arte).
          const c0 = waistCorner(piece);
          angle = c0.angle;
          const along = tgt ? (ind.waistAlongMm ?? 15) + w / 2 : (ind.shortAlongWaistUnits ?? 1) * gridUnit(piece);
          const below = tgt ? (ind.waistBelowMm ?? 15) + h / 2 : (ind.shortBelowWaistUnits ?? 0.4) * gridUnitY(piece);
          center = { x: c0.top.x + c0.dir.x * along + c0.down.x * below, y: c0.top.y + c0.dir.y * along + c0.down.y * below };
        } else if (tgt) {
          center = indicatorAtMm(piece.outline, w, h, ind.posX, ind.posY);
        } else {
          const u = gridUnit(piece);
          center = { x: xFromWearerSide(piece, ind.side, ind.fromSideUnits), y: baselineY(piece) - ind.fromBaseUnits * u };
        }
        if (center) drawIndicator(piece, center, angle, { elements, texts, boxes, pieceWarnings });
        else pieceWarnings.push({ pieceId: piece.id, message: `No entra el indicador de talle en ${pieceLabel(piece).toLowerCase()} talle ${piece.sizeLabel}` });
      }

      return { elements, texts, boxes, pieceWarnings };
    };

    // Campera: el frente en dos mitades. Escudo, número, etc. se ubican en el
    // frente entero (las mitades juntas en el cierre) y cada cosa va a la
    // mitad donde cae (si cruza el cierre, a las dos).
    const halves = halfFrontLayout(sizePieces);
    const halfContent = new Map<string, ReturnType<typeof content>>();
    if (halves) {
      const whole = content(halves.whole);
      for (const h of halves.parts) {
        const inHalf = (center: { x: number }, w: number, hgt: number, rot?: number) => {
          const half = rot && Math.abs(((rot % 180) + 180) % 180 - 90) < 1 ? hgt / 2 : w / 2;
          return center.x + half > h.minX && center.x - half < h.maxX;
        };
        const mv = <T extends { center: { x: number; y: number } }>(o: T): T => ({ ...o, center: { x: o.center.x - h.dx, y: o.center.y - h.dy } });
        const pw: Warning[] = whole.pieceWarnings.map((w) => ({ ...w, pieceId: h.piece.id }));
        const els = whole.elements.filter((e) => inHalf(e.center, e.widthMm, e.heightMm, e.rotation)).map(mv);
        const txs = whole.texts.filter((t) => inHalf(t.center, t.widthMm, t.heightMm, t.rotation)).map(mv);
        const bxs = whole.boxes.filter((x) => inHalf(x.center, x.widthMm, x.heightMm)).map(mv);
        halfContent.set(h.piece.id, { elements: els, texts: txs, boxes: bxs, pieceWarnings: pw });
      }
      const across = [...whole.elements.map((e) => ({ n: e.label, c: e.center, w: e.widthMm })), ...whole.texts.map((t) => ({ n: t.kind, c: t.center, w: t.widthMm }))].filter(
        (o) => Math.abs(o.c.x) < o.w / 2
      );
      for (const o of across) warnings.push({ pieceId: halves.parts[0].piece.id, message: `${o.n} cruza el cierre de la campera en talle ${g.sizeLabel}: se imprime partido en las dos mitades.` });
    }

    for (const piece of sizePieces) {
      // Pieza que no se usa en este trabajo (cintura, puños…).
      const opt = design.pieceOptions?.[pieceKey(piece)];
      if (opt?.skip) continue;
      const group = sizeGroupOf(piece.sizeLabel);
      const { elements, texts, boxes, pieceWarnings } =
        halfContent.get(piece.id) ?? (isHalfFront(piece.kind) ? { elements: [], texts: [], boxes: [], pieceWarnings: [] } : content(piece));

      // Talle para costurera en cada mitad del frente de la campera: en su
      // rincón inferior del costado (no el del cierre).
      const tagR = design.sizeTag;
      if (isHalfFront(piece.kind) && tagR.enabled && (tagR.pieceKinds.includes("frente") || tagR.pieceKinds.includes(piece.kind))) {
        const corner = halfFrontCenterSide(piece) === "min" ? "derecha" : "izquierda";
        const tt = sizeTagText(piece, tagR, design.background.color, measure, corner);
        if (tt) texts.push(tt);
      }
      // Indicador de talle en una mitad elegida a mano.
      const indH = design.sizeIndicator;
      if (isHalfFront(piece.kind) && indH?.enabled && indH.target === piece.kind) {
        const w = indH.widthMm, h = w * (indH.artAspect || 1);
        const center = indicatorAtMm(piece.outline, w, h, indH.posX, indH.posY);
        if (center) drawIndicator(piece, center, 0, { elements, texts, boxes, pieceWarnings });
      }

      const t = c.t.get(piece.id);
      let bgT: Affine = t ? backgroundTransform(design.background, t, c.scale) : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
      let bgClip: PrintPiece["backgroundClip"] = null;
      let cellsT: WarpCell[] | null = null;
      if (design.background.mode === "piezas") {
        const ref = design.background.pieces?.[pieceKey(piece)];
        const basePiece = base.find((p) => pieceKey(p) === pieceKey(piece));
        if (ref && basePiece) {
          bgT = designToPiece(ref, basePiece, piece, { fit: design.background.fit ?? "ajustar" });
          cellsT = designToPieceCells(ref, basePiece, piece, { fit: design.background.fit ?? "ajustar" });
          // 1,5 mm hacia adentro: deja afuera la línea de la pieza dibujada en el
          // diseño (si no, aparece como un filete oscuro al escalar). Ese borde
          // cae en la costura y queda cubierto por el color de fondo.
          bgClip = offset(ref.outline, -DESIGN_CLIP_INSET_MM) ?? ref.outline;
        } else {
          bgClip = []; // sin arte para esta pieza: solo color de fondo
        }
      }
      // Mangas de color liso: sin el fondo, solo el color.
      const solidSleeve = !!design.background.sleeveColor && (piece.kind === "manga_izq" || piece.kind === "manga_der");
      if (solidSleeve) bgClip = [];
      // Pieza extra (capucha, puño…) con el diseño en un solo lienzo: no tiene
      // lugar en el armado, va del color de fondo.
      if (piece.kind === "otra" && design.background.mode !== "piezas") bgClip = [];
      // Color liso elegido para esta pieza.
      const solidColor = opt?.color || null;
      if (solidColor) bgClip = [];
      // Simulador de puño: franja de color en la base de mangas (o piernas del short).
      const cuff = design.cuffSim;
      const fills: { poly: Poly; color: string }[] = [];
      if (cuff?.enabled && cuff.heightMm > 0 && (piece.kind === "manga_izq" || piece.kind === "manga_der" || isLeg(piece.kind))) {
        // La base es la punta ancha de la manga (la copa es la angosta) o el ruedo de la pierna.
        const pb = bbox(piece.outline), H = pb.maxY - pb.minY;
        const span = (y: number) => {
          const sp = spanAtY(piece.outline, y);
          return sp ? sp[1] - sp[0] : 0;
        };
        const legBase = isLeg(piece.kind) ? base.find((p) => pieceKey(p) === pieceKey(piece)) : null;
        const baseOnTop = isLeg(piece.kind)
          ? !!legBase && rotatedVsBase(legBase, piece) // pierna dibujada al revés
          : span(pb.minY + 0.05 * H) > span(pb.maxY - 0.05 * H);
        const band = cuffBand(piece.outline, cuff.heightMm, baseOnTop);
        if (band) fills.push({ poly: band, color: cuff.color || "#000000" });
      }
      const first = prints.length;
      prints.push({
        key: `${g.orderItemId}:${piece.id}`,
        piece,
        garment: g,
        sizeGroup: group,
        backgroundTransform: bgT,
        backgroundClip: bgClip,
        ...(cellsT && !solidSleeve && !solidColor ? { backgroundCells: cellsT } : {}),
        bgFile: solidSleeve || solidColor ? null : (design.background.filePath ?? null),
        bgColor: solidColor ?? (solidSleeve ? design.background.sleeveColor! : (design.background.color ?? null)),
        elements,
        texts,
        boxes,
        ...(fills.length ? { fills } : {}),
        warnings: pieceWarnings,
      });
      warnings.push(...pieceWarnings);
      // Piezas que se cortan más de una vez por prenda (puños, bolsillos).
      for (let k = 2; k <= Math.min(10, piece.copies ?? 1); k++) prints.push({ ...prints[first], key: `${prints[first].key}#${k}` });
    }
  }
  return { prints, warnings, missingSizes: [...missing] };
}
