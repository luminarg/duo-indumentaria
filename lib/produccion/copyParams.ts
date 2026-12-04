import type { AnchoredElement, DesignConfig } from "./types";

/**
 * Copia de un diseño a otro lo que es "del taller" y no del arte: ubicación y
 * tamaño de los elementos, número, nombre, talle, indicador de talle y sus
 * fuentes. El fondo (PDF del diseño), los colores de fondo y las tiras de
 * cuello quedan como estaban en el destino.
 *
 * Elementos: se emparejan por etiqueta (Escudo con Escudo) y si no, por orden.
 * El destino conserva su arte si ya tenía; si no, toma el del origen.
 */
export function copyLayoutParams(target: DesignConfig, source: DesignConfig): DesignConfig {
  const norm = (s: string) => s.trim().toLowerCase();
  const used = new Set<number>();
  const elements: AnchoredElement[] = source.elements.map((src, i) => {
    let j = target.elements.findIndex((t, k) => !used.has(k) && norm(t.label) === norm(src.label));
    if (j < 0 && i < target.elements.length && !used.has(i)) j = i;
    if (j < 0) return { ...src, widthMm: { ...src.widthMm } };
    used.add(j);
    const t = target.elements[j];
    return {
      ...src,
      id: t.id,
      label: t.label || src.label,
      filePath: t.filePath ?? src.filePath ?? null,
      aspect: t.filePath ? t.aspect : src.aspect,
      widthMm: { ...src.widthMm },
    };
  });
  // Los elementos del destino que no tienen par en el origen se mantienen.
  target.elements.forEach((t, k) => {
    if (!used.has(k)) elements.push(t);
  });
  return {
    ...target,
    elements,
    number: structuredClone(source.number),
    name: structuredClone(source.name),
    sizeTag: structuredClone(source.sizeTag),
    sizeIndicator: {
      ...structuredClone(source.sizeIndicator),
      // El arte del indicador: el del destino si ya tenía uno.
      artPath: target.sizeIndicator.artPath ?? source.sizeIndicator.artPath ?? null,
      artAspect: target.sizeIndicator.artPath ? target.sizeIndicator.artAspect : source.sizeIndicator.artAspect,
    },
    safeMarginMm: source.safeMarginMm,
  };
}
