import type { DesignConfig, SizeIndicatorRule } from "./types";

// Valores por defecto de un diseño nuevo, tomados del relevamiento.
// Los marcados con "SUPUESTO" no salieron del cuestionario: hay que
// confirmarlos con el taller (se editan por diseño en el panel).

export type GarmentKind = "remera" | "short";

/**
 * Elemento nuevo según su etiqueta (definido por el taller):
 *  - "escudo"/"marca": remera → frente, a la izquierda de quien usa, 3 del
 *    costado y 4,2 del hombro; short → pierna derecha, 3,4 del costado
 *    delantero (donde la cintura es más baja) y 2,6 de la base.
 *  - "duo" (o el segundo elemento): remera → derecha de quien usa, 2,1 del
 *    costado y 1,8 del hombro; short → pierna izquierda (con el número), 3,4
 *    del costado delantero y 2,2 de la base.
 */
export function elementDefaults(label: string, kind: GarmentKind, index = 0) {
  const l = label.trim().toLowerCase();
  // Sponsor: remera, frente, centrado a 7 unidades del hombro (taller, dic 2026).
  if (l.includes("sponsor") && kind !== "short")
    return { pieceKind: "frente" as const, side: "centro" as const, fromSideUnits: 0, fromShoulderTopUnits: 7, fromBaseUnits: undefined };
  const isDuo = l.includes("duo") || (!/escudo|marca/.test(l) && index > 0);
  // Short (taller, dic 2026, los valores que usa el taller): todo en los
  // costados delanteros (atrás no va nada). Escudo: pierna derecha, 3,4 del
  // costado y 2,7 de la base, 80 mm (niño 70). Duo: pierna izquierda (con el
  // número), 3,4 del costado y 2 de la base, 65 mm (niño 60).
  if (kind === "short")
    return isDuo
      ? { pieceKind: "pierna_izq" as const, side: "izquierda" as const, legSide: "delantero" as const, fromSideUnits: 3.4, fromBaseUnits: 2, fromShoulderTopUnits: 8, widthMm: { adulto: 65, nino: 60 } }
      : { pieceKind: "pierna_der" as const, side: "derecha" as const, legSide: "delantero" as const, fromSideUnits: 3.4, fromBaseUnits: 2.7, fromShoulderTopUnits: 7.3, widthMm: { adulto: 80, nino: 70 } };
  return isDuo
    ? { pieceKind: "frente" as const, side: "derecha" as const, fromSideUnits: 2.1, fromShoulderTopUnits: 1.8, fromBaseUnits: undefined }
    : { pieceKind: "frente" as const, side: "izquierda" as const, fromSideUnits: 3, fromShoulderTopUnits: 4.2, fromBaseUnits: undefined };
}

/**
 * Ubicación sugerida del indicador de talle según la pieza (taller, dic 2026).
 * Se cargan al elegir la pieza y se pueden cambiar.
 *  - Espalda: al centro, a 8 mm de arriba (el cuello).
 *  - Frente: a 25 mm del costado derecho y 60 mm de la base.
 *  - Cuello de campera (y otras piezas extra): al centro, a 10 mm de la base.
 *  - Pierna (short, pantalón): arriba, en la esquina alta de la cintura,
 *    siguiendo su pendiente, a 15 mm de la cintura y 15 mm del tiro.
 *  - Manga: al centro, a 20 mm de la base.
 */
export function indicatorDefaultsFor(key: string): Pick<SizeIndicatorRule, "target" | "posX" | "posY" | "waistAlongMm" | "waistBelowMm"> {
  if (key === "pierna_izq" || key === "pierna_der") return { target: key, waistAlongMm: 15, waistBelowMm: 15 };
  if (key === "espalda") return { target: key, posX: { from: "centro", mm: 0 }, posY: { from: "arriba", mm: 8 } };
  if (key === "frente" || key === "frente_izq" || key === "frente_der") return { target: key, posX: { from: "derecha", mm: 25 }, posY: { from: "abajo", mm: 60 } };
  if (key === "manga_izq" || key === "manga_der") return { target: key, posX: { from: "centro", mm: 0 }, posY: { from: "abajo", mm: 20 } };
  return { target: key, posX: { from: "centro", mm: 0 }, posY: { from: "abajo", mm: 10 } };
}

export function defaultDesignConfig(kind: GarmentKind = "remera"): DesignConfig {
  const c = baseConfig();
  if (kind === "short") {
    c.elements = [{ ...c.elements[0], ...elementDefaults("Escudo", "short") }];
    c.collars = { ...c.collars, enabled: false }; // el short no lleva cuello
    // Número del short: en la pierna izquierda, en el mismo lugar que el
    // escudo (que va en la derecha) pero del otro lado, arriba de la marca.
    // Número del short: pierna izquierda, costado delantero, 3,4 del costado y
    // 3,1 de la base, 90 mm de alto (niño 75) (taller, dic 2026).
    c.number = { ...c.number, pieceKinds: ["pierna_izq"], shortSide: "delantero", shortFromSideUnits: 3.4, shortFromBaseUnits: 3.1, shortHeightMm: { adulto: 90, nino: 75 } };
    // Indicador de talle del short: pierna derecha, esquina alta de la cintura.
    c.sizeIndicator = {
      ...c.sizeIndicator,
      ...indicatorDefaultsFor("pierna_der"),
      shortKind: "pierna_der",
      shortAlongWaistUnits: 1,
      shortBelowWaistUnits: 0.4,
      widthMm: 76,
      textX: 0.3,
      textY: 0.74,
      textRotation: 180, // dada vuelta
      textAlign: "centro",
      textHeightMm: 6,
    };
  }
  return c;
}

function baseConfig(): DesignConfig {
  return {
    baseSizeLabel: "L",
    background: {
      mode: "piezas", // como se trabaja hoy: el diseño se hace sobre las piezas de un talle
      filePath: null,
      widthMm: 2000, // SUPUESTO: lienzo amplio que cubre la prenda armada
      heightMm: 1100,
      scaling: "proporcional", // relevamiento: la trama se agranda en proporción
      color: "#FFFFFF",
    },
    elements: [
      {
        id: "escudo",
        label: "Escudo",
        pieceKind: "frente",
        side: "izquierda", // izquierda de quien usa la remera
        fromSideUnits: 3, // taller (nov 2026)
        fromShoulderTopUnits: 4.2, // taller (nov 2026)
        widthMm: { adulto: 90, nino: 70 }, // SUPUESTO: adulto y niño difieren
        aspect: 1,
        filePath: null,
      },
    ],
    number: {
      enabled: true,
      pieceKinds: ["espalda"],
      heightMm: { adulto: 200, nino: 170 }, // relevamiento
      frontHeightMm: { adulto: 80, nino: 70 }, // SUPUESTO
      fromShoulderTopUnits: 6.6, // taller, dic 2026
      frontFromShoulderTopUnits: 5.7, // número al frente: centrado a 5,7 del hombro (taller, dic 2026)
      frontSide: "centro",
      frontFromSideUnits: 2.5,
      shortHeightMm: { adulto: 90, nino: 75 }, // taller, dic 2026
      shortSide: "delantero", // SUPUESTO
      shortFromSideUnits: 3.4, // décimos del ancho desde el costado delantero
      shortFromBaseUnits: 3.1, // décimos del alto desde el ruedo
      style: { font: "Helvetica-Bold", fill: "#141414" },
    },
    name: {
      enabled: true,
      heightMm: 40, // relevamiento: 40 mm, se achica en proporción si no entra
      fromShoulderTopUnits: 2.4, // SUPUESTO: arriba en la espalda
      maxWidthFraction: 0.85, // SUPUESTO
      style: { font: "Helvetica-Bold", fill: "#141414" },
    },
    sizeTag: {
      enabled: true,
      pieceKinds: ["frente", "espalda", "manga_izq", "manga_der", "pierna_izq", "pierna_der"],
      corner: "derecha", // esquina de la base, contra el borde, dentro del ruedo
      marginMm: 1, // adentro de la línea: no pisa el contorno negro
      heightMm: 5, // como en el diseño de Talleres
      color: "auto",
    },
    sizeIndicator: {
      enabled: true,
      pieceKind: "frente",
      ...indicatorDefaultsFor("frente"),
      side: "izquierda", // izquierda de quien usa (taller, nov 2026)
      fromSideUnits: 0.8,
      fromBaseUnits: 2.2,
      widthMm: 22,
      artPath: null, // el arte se sube como el escudo, sin la letra
      artAspect: 3.7,
      textX: 0.7,
      textY: 0.2,
      textRotation: 90, // vertical, se lee de arriba abajo
      textAlign: "centro",
      textHeightMm: 6,
      textColor: "#FFFFFF",
    },
    collars: {
      enabled: true, // el taller: siempre van las tiras al final (se apaga si el cuello es tela de color)
      stripHeightMm: 40,
      necksPerStrip: 3, // 30 remeras → 10 tiras
      extraStrips: 0,
      color: null, // = color de fondo del diseño
      artPath: null,
      artAspect: 1,
      separatorMm: 0.5,
      separatorColor: "auto",
    },
    safeMarginMm: 10, // relevamiento
    cuffSim: { enabled: false, heightMm: 40, color: "#000000" },
  };
}
