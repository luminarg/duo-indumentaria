import { assemblyTransforms, backgroundTransform, sizeScale } from "./assembly";
import { area, areaOutside, bbox, compose, intersectionArea, offset, rectPoly, spanAtY, translate } from "./geometry";
import { baselineY, gridUnit, gridUnitY, legGridPoint, normalizeSize, placeElement, safeZoneOverflow, shoulderTop, sizeGroupOf, xFromWearerSide, yFromShoulderTop } from "./rules";
import type {
  Affine,
  AssemblyRule,
  DesignConfig,
  GarmentRequest,
  PatternPiece,
  PlacedElement,
  PlacedText,
  PrintPiece,
  PieceKind,
  Poly,
  TextStyle,
  Warning,
} from "./types";
import { isLeg, legFrontSide, pieceKey } from "./types";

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

/** Cruces de la vertical x con el contorno: el más alto por debajo del hombro es el fondo del escote. */
function neckDepth(outline: Poly, x: number, topY: number): number {
  let best = Infinity;
  for (let i = 0; i < outline.length; i++) {
    const p = outline[i], q = outline[(i + 1) % outline.length];
    if ((p.x - x) * (q.x - x) > 0 || p.x === q.x) continue;
    const y = p.y + ((x - p.x) / (q.x - p.x)) * (q.y - p.y);
    if (y > topY + 0.5 && y < best) best = y;
  }
  return Number.isFinite(best) ? best - topY : 0;
}

/**
 * Sangrado del escote (frente y espalda). Al escalar el arte del talle base a
 * otro talle, el ancho se estira con el cuerpo pero el escote crece mucho
 * menos: el agujero del cuello del arte queda más grande que el de la pieza y,
 * en el punto alto del hombro, el arte no llega a la línea del cuello (unos
 * 10-15 mm en talles grandes). Esta transformación (que se aplica DESPUÉS de
 * designToPiece) achica el arte alrededor del centro de la pieza para que su
 * escote coincida con el de la pieza: se dibuja debajo, solo para completar.
 * Devuelve null si no hace falta.
 */
export function neckBleedTransform(
  ref: NonNullable<DesignConfig["background"]["pieces"]>[PieceKind],
  base: PatternPiece,
  target: PatternPiece,
  opts: { fit?: "ajustar" | "ancho" } = {}
): Affine | null {
  if (!ref || (target.kind !== "frente" && target.kind !== "espalda")) return null;
  const flipped = rotatedVsBase(base, target);
  const tb = bbox(target.outline);
  const center = { x: (tb.minX + tb.maxX) / 2, y: (tb.minY + tb.maxY) / 2 };
  const upright = flipped ? { ...target, outline: target.outline.map((p) => ({ x: 2 * center.x - p.x, y: 2 * center.y - p.y })), shoulderPoint: undefined } : target;
  const bb = bbox(base.outline);
  const sx = (tb.maxX - tb.minX) / (bb.maxX - bb.minX);
  const topB = shoulderTop(base), topT = shoulderTop(upright);
  const sy = opts.fit === "ancho" ? sx : (tb.maxY - topT.y) / (bb.maxY - topB.y || 1);
  const cxB = (bb.minX + bb.maxX) / 2, cxT = center.x;
  const dB = Math.abs(topB.x - cxB) * sx, dT = Math.abs(topT.x - cxT);
  if (dB < 5 || dT < 5) return null;
  const fx = dT / dB;
  const depB = neckDepth(base.outline, cxB, topB.y) * sy, depT = neckDepth(upright.outline, cxT, topT.y);
  const fy = depB > 3 && depT > 3 ? depT / depB : 1;
  if (Math.abs(fx - 1) < 0.003 && Math.abs(fy - 1) < 0.003) return null;
  // En la pieza derecha: x alrededor del centro, y alrededor del punto alto del hombro.
  const u: Affine = { a: fx, b: 0, c: 0, d: fy, e: cxT * (1 - fx), f: topT.y * (1 - fy) };
  if (!flipped) return u;
  const rot: Affine = { a: -1, b: 0, c: 0, d: -1, e: 2 * center.x, f: 2 * center.y };
  return compose(compose(rot, u), rot);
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

    for (const piece of sizePieces) {
      const group = sizeGroupOf(piece.sizeLabel);
      const pieceWarnings: Warning[] = [];
      const elements: PlacedElement[] = [];
      const texts: PlacedText[] = [];
      const b = bbox(piece.outline);
      const centerX = (b.minX + b.maxX) / 2;

      for (const el of design.elements.filter((e) => e.pieceKind === piece.kind)) {
        const pl = placeElement(piece, el);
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
        const side = sideSel === "delantero" ? (legFrontSide(piece.kind) === "min" ? "izquierda" : "derecha") : sideSel;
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

      // Nombre (arriba en la espalda)
      const nm = design.name;
      if (nm.enabled && g.name && piece.kind === "espalda") {
        const y = yFromShoulderTop(piece, nm.fromShoulderTopUnits);
        const max = availableWidth(piece, y, centerX, design.safeMarginMm) * nm.maxWidthFraction;
        const text = g.name.toUpperCase();
        const fit = fitText(text, nm.style, nm.heightMm, max, measure);
        texts.push({ kind: "nombre", text, center: { x: centerX, y }, heightMm: fit.heightMm, widthMm: fit.widthMm, style: nm.style });
      }

      // Talle en la esquina: contra el borde de la base, adentro de la línea
      // (queda dentro del ruedo y no pisa el contorno).
      const tag = design.sizeTag;
      const boxes: PrintPiece["boxes"] = [];
      if (tag.enabled && tag.pieceKinds.includes(piece.kind)) {
        const color = !tag.color || tag.color === "auto" ? contrastOn(design.background.color) : tag.color;
        const style: TextStyle = { font: tag.font || DEFAULT_FONT, fill: color };
        const w = measure(piece.sizeLabel, style.font, tag.heightMm);
        // El ruedo es la base de la pieza. Si esta pieza está dibujada al revés
        // respecto del talle base (puño o ruedo arriba), va arriba y dado vuelta.
        const basePiece = base.find((p) => pieceKey(p) === pieceKey(piece));
        const flipped = !!basePiece && rotatedVsBase(basePiece, piece);
        const pb = bbox(piece.outline);
        const pc = { x: (pb.minX + pb.maxX) / 2, y: (pb.minY + pb.maxY) / 2 };
        const flip = (p: { x: number; y: number }) => ({ x: 2 * pc.x - p.x, y: 2 * pc.y - p.y });
        const placeOn = flipped ? piece.outline.map(flip) : piece.outline;
        const c0 = cornerPlacement(placeOn, w, tag.heightMm, tag.marginMm, tag.corner);
        const center = c0 && flipped ? flip(c0) : c0;
        if (center) texts.push({ kind: "talle", text: piece.sizeLabel, center, heightMm: tag.heightMm, widthMm: w, style, rotation: flipped ? 180 : 0 });
        else pieceWarnings.push({ pieceId: piece.id, message: `No entra el talle en la esquina de ${piece.kind} talle ${piece.sizeLabel}` });
      }

      // Indicador de talle tipo escudo (opcional): arte + letra del talle.
      const ind = design.sizeIndicator;
      const indOnLeg = !!ind?.enabled && !!ind.shortKind && ind.shortKind === piece.kind;
      if (ind?.enabled && (ind.pieceKind === piece.kind || indOnLeg)) {
        const u = gridUnit(piece);
        const w = ind.widthMm;
        const h = w * (ind.artAspect || 1);
        let center = { x: xFromWearerSide(piece, ind.side, ind.fromSideUnits), y: baselineY(piece) - ind.fromBaseUnits * u };
        let angle = 0;
        if (indOnLeg) {
          // Short: en la esquina alta de la cintura (tiro trasero), siguiendo
          // la línea de la cintura hacia el otro costado.
          const c0 = waistCorner(piece);
          angle = c0.angle;
          // Grilla del short: a lo largo de la cintura en décimos del ancho,
          // hacia abajo en décimos del alto.
          const along = (ind.shortAlongWaistUnits ?? 1) * u, below = (ind.shortBelowWaistUnits ?? 0.4) * gridUnitY(piece);
          center = { x: c0.top.x + c0.dir.x * along + c0.down.x * below, y: c0.top.y + c0.dir.y * along + c0.down.y * below };
        }
        // Todo lo del indicador gira junto alrededor de su centro.
        const rot = (p: { x: number; y: number }) => {
          if (!angle) return p;
          const r = (angle * Math.PI) / 180, cos = Math.cos(r), sin = Math.sin(r);
          const dx = p.x - center.x, dy = p.y - center.y;
          return { x: center.x + cos * dx - sin * dy, y: center.y + sin * dx + cos * dy };
        };
        if (ind.artPath) elements.push({ elementId: "indicador-talle", label: "Indicador de talle", center, widthMm: w, heightMm: h, filePath: ind.artPath, rotation: angle || undefined });
        else boxes.push({ center, widthMm: w, heightMm: h, strokeMm: 0.6, color: contrastOn(design.background.color) });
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
      }

      const t = c.t.get(piece.id);
      let bgT: Affine = t ? backgroundTransform(design.background, t, c.scale) : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
      let bgClip: PrintPiece["backgroundClip"] = null;
      let neckT: Affine | null = null;
      if (design.background.mode === "piezas") {
        const ref = design.background.pieces?.[pieceKey(piece)];
        const basePiece = base.find((p) => pieceKey(p) === pieceKey(piece));
        if (ref && basePiece) {
          bgT = designToPiece(ref, basePiece, piece, { fit: design.background.fit ?? "ajustar" });
          neckT = neckBleedTransform(ref, basePiece, piece, { fit: design.background.fit ?? "ajustar" });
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
      const first = prints.length;
      prints.push({
        key: `${g.orderItemId}:${piece.id}`,
        piece,
        garment: g,
        sizeGroup: group,
        backgroundTransform: bgT,
        backgroundClip: bgClip,
        ...(neckT && !solidSleeve ? { neckBleed: neckT } : {}),
        bgFile: solidSleeve ? null : (design.background.filePath ?? null),
        bgColor: solidSleeve ? design.background.sleeveColor! : (design.background.color ?? null),
        elements,
        texts,
        boxes,
        warnings: pieceWarnings,
      });
      warnings.push(...pieceWarnings);
      // Piezas que se cortan más de una vez por prenda (puños, bolsillos).
      for (let k = 2; k <= Math.min(10, piece.copies ?? 1); k++) prints.push({ ...prints[first], key: `${prints[first].key}#${k}` });
    }
  }
  return { prints, warnings, missingSizes: [...missing] };
}
