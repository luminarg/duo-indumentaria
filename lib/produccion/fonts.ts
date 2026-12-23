import { DEFAULT_FONT } from "./build";
import type { DesignConfig } from "./types";

// Las fuentes subidas viven en Storage como "fuentes/<nombre>--<id>.ttf|otf".
// En el diseño se guarda esa ruta; "Helvetica-Bold" es la fuente por defecto.

export const FONT_FOLDER = "fuentes";

export type FontEntry = { path: string; name: string };

/** Nombre legible a partir de la ruta ("fuentes/Bebas-Neue--1234.ttf" → "Bebas Neue"). */
export function fontNameFromPath(path: string): string {
  if (!path || path === DEFAULT_FONT) return "Helvetica Bold";
  const file = path.split("/").pop() ?? path;
  const base = file.replace(/\.(ttf|otf)$/i, "").split("--")[0];
  return base.replace(/[-_]+/g, " ").trim() || file;
}

/** Nombre de archivo seguro para la fuente (sin espacios raros ni barras). */
export function fontSlug(name: string): string {
  return (
    name
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/\.(ttf|otf)$/i, "")
      .replace(/[^a-zA-Z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "fuente"
  );
}

/** Familia CSS con la que se registra la fuente para la vista previa. */
export function cssFamilyFor(path: string): string {
  return "duo-" + path.replace(/[^a-zA-Z0-9]/g, "");
}

/** Fuentes subidas que usa el diseño (sin la de por defecto). */
export function usedFonts(c: DesignConfig): string[] {
  const all = [c.number?.style?.font, c.name?.style?.font, c.sizeTag?.font, c.sizeIndicator?.font, ...(c.elements ?? []).map((e) => (e.content === "nombre" ? e.style?.font : undefined))];
  return [...new Set(all.filter((f): f is string => !!f && f !== DEFAULT_FONT))];
}

/** Dónde usa el diseño cada fuente subida (para avisar cuál falta y dónde cambiarla). */
export function fontUsages(c: DesignConfig): { path: string; where: string[] }[] {
  const out = new Map<string, string[]>();
  const add = (f: string | undefined, where: string) => {
    if (!f || f === DEFAULT_FONT) return;
    out.set(f, [...(out.get(f) ?? []), where]);
  };
  add(c.number?.style?.font, "Número");
  add(c.name?.style?.font, "Nombre");
  add(c.sizeTag?.font, "Talle para costurera");
  add(c.sizeIndicator?.font, "Indicador de talle");
  for (const e of c.elements ?? []) if (e.content === "nombre") add(e.style?.font, `Elemento "${e.label}"`);
  return [...out].map(([path, where]) => ({ path, where }));
}

/** El mismo diseño con una fuente reemplazada en todos lados. */
export function replaceFont(c: DesignConfig, from: string, to: string): DesignConfig {
  const sw = (f: string | undefined) => (f === from ? to : f);
  return {
    ...c,
    number: c.number && { ...c.number, style: { ...c.number.style, font: sw(c.number.style?.font) ?? DEFAULT_FONT } },
    name: c.name && { ...c.name, style: { ...c.name.style, font: sw(c.name.style?.font) ?? DEFAULT_FONT } },
    sizeTag: c.sizeTag && { ...c.sizeTag, font: sw(c.sizeTag.font) },
    sizeIndicator: c.sizeIndicator && { ...c.sizeIndicator, font: sw(c.sizeIndicator.font) },
    elements: (c.elements ?? []).map((e) => (e.content === "nombre" && e.style?.font === from ? { ...e, style: { ...e.style, font: to } } : e)),
  };
}

/**
 * Una fuente subida de nuevo queda con otra ruta ("--<id>" distinto). Si la
 * del diseño ya no está, se busca una subida con el mismo nombre.
 */
export function sameNameFont(path: string, list: FontEntry[]): string | null {
  if (list.some((f) => f.path === path)) return null;
  const want = fontNameFromPath(path).toLowerCase();
  return list.find((f) => fontNameFromPath(f.path).toLowerCase() === want || f.name.toLowerCase() === want)?.path ?? null;
}
