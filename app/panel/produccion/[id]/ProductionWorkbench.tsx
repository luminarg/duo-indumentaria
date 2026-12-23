"use client";

import { useEffect, useId, useMemo, useState, useTransition } from "react";
import { PDFDocument, StandardFonts, type PDFFont } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { Card } from "../../../components/ui/Card";
import { Button } from "../../../components/ui/Button";
import { Input, Select } from "../../../components/ui/Input";
import { approxMeasurer, buildPrintPieces, type TextMeasurer } from "@/lib/produccion/build";
import { assemblyFromRows, garmentsFromItems, normalizeConfig, pieceFromRow, type AssemblyRow, type OrderItemRow, type PatternPieceRow } from "@/lib/produccion/db";
import { capHeightRatio, exportMockupPdf, exportPiecePages, exportRollPdf, pdfMeasurer } from "@/lib/produccion/exportPdf";
import { cssFamilyFor, fontNameFromPath, fontUsages, replaceFont, sameNameFont, usedFonts, type FontEntry } from "@/lib/produccion/fonts";
import { addCollarPanel, collarStripCount, collarsApply, cuffSimApplies } from "@/lib/produccion/collars";
import { groupIntoRolls } from "@/lib/produccion/rolls";
import { sizeSheets } from "@/lib/produccion/sizeSheets";
import { BUILTIN_TEMPLATES, canvasForPieces, renderTemplate, templateDefaults, type CanvasInfo, type CustomTemplate } from "@/lib/produccion/templates";
import { templateToPdf } from "@/lib/produccion/templatePdf";
import { rasterizeTemplate } from "@/lib/produccion/templateRaster";
import { templateFromFile } from "@/lib/produccion/templateImport";
import { normalizeSize } from "@/lib/produccion/rules";
import { TemplateEditor } from "./TemplateEditor";
import { mockupLayout } from "@/lib/produccion/mockup";
import { dominantColorInPieces, pdfPagesToCanvases, pdfToPngBlob } from "@/lib/produccion/pdfRaster";
import { joinViews, renderPhotoView, type PieceRaster } from "@/lib/produccion/photoMockup";
import { bbox as polyBox } from "@/lib/produccion/geometry";
import { shoulderTop } from "@/lib/produccion/rules";
import { uploadOrderResource } from "../../pedidos/actions";
import { pdfPrimitives } from "@/lib/produccion/pdfImport";
import { detectDesignPieces } from "@/lib/produccion/designDetect";
import { DEFAULT_SETTINGS, nest, usedWidthMm } from "@/lib/produccion/nesting";
import { useFabricWidth } from "../useFabricWidth";
import { FreePieces } from "../FreePieces";
import { FabricWidthInput } from "../FabricWidthInput";
import { sampleMolds } from "@/lib/produccion/sampleMolds";
import { DEFAULT_ASSEMBLY } from "@/lib/produccion/assembly";
import type { AnchoredElement, DesignConfig, PieceKind, PrintPiece, RollLayout, TextAlign, TextStyle, TextRotation, WearerSide } from "@/lib/produccion/types";
import Link from "next/link";
import { elementDefaults, indicatorDefaultsFor, type GarmentKind } from "@/lib/produccion/defaults";
import { cn } from "@/lib/cn";
import { isHalfFront, isLeg, pieceKey, pieceLabel } from "@/lib/produccion/types";
import { copyLayoutParams } from "@/lib/produccion/copyParams";
import { GROUP_LABEL, ctxKey, findDesign, itemGroup, orderContexts, type GroupKey } from "@/lib/produccion/contexts";
import { deleteDesignTemplate, deleteProductionFont, listDesignTemplates, listProductionFonts, saveDesignTemplate, saveDesign, saveJob, saveJobLayout, saveLayout, signedProductionUrls } from "../actions";
import { downloadProductionFiles, uploadFont, uploadToProduction } from "../upload";
import { PiecePreview, type FontInfo } from "../Previews";
import { RollEditor } from "../RollEditor";
import { validateLayout } from "@/lib/produccion/rollEdit";

const SAMPLE = "prueba";
/** Sección de mockup en producción: oculta (pedido del taller, dic 2026). */
const SHOW_MOCKUP = false;
/** Clave del fondo generado por plantilla (no es un archivo en Storage). */
const TEMPLATE_KEY = "plantilla:generada";
const ADULT_ORDER = ["XXS", "XS", "S", "M", "L", "XL", "2XL", "XXL", "3XL", "XXXL", "4XL", "5XL"];
const MM_PER_PT = 25.4 / 72;

function sizeSortKey(label: string): number {
  const n = Number(label);
  if (Number.isFinite(n)) return n;
  const i = ADULT_ORDER.indexOf(label.toUpperCase());
  return i >= 0 ? 100 + i : 200;
}

type Requirement = { id: string; description: string; article_type_id: string | null };
type Model = { id: string; name: string; neck: string | null; base_size_label: string; article_type_id: string | null };
type DesignRow = { id: string; requirement_id: string | null; component_id?: string | null; model_id: string | null; variant: string; version: number; config: unknown; created_at: string; size_group?: string | null };
type ComponentRow = { id: string; article_type_id: string; name: string; model_id: string | null; copy_number: boolean; copy_name: boolean; sort_order: number };
type LayoutRow = { id: string; linear_meters: number; piece_count: number; pdf_path: string | null; created_at: string; requirement_id?: string | null; component_id?: string | null; variant?: string | null; size_group?: string | null };

export function ProductionWorkbench(props: {
  orderId: string;
  orderStatus: string;
  items: OrderItemRow[];
  sizeLabels: Record<string, string>;
  requirements: Requirement[];
  models: Model[];
  pieces: PatternPieceRow[];
  assembly: (AssemblyRow & { model_id: string })[];
  designs: DesignRow[];
  layouts: LayoutRow[];
  components?: ComponentRow[];
  /** Prendas de este pedido que ya salieron en rollos con otros pedidos. */
  sharedCoverage?: { requirement_id: string | null; component_id: string | null; variant: string; size_group?: string | null }[];
  /** Trabajo libre (escalado para un tercero): sin pedido, sin artículos ni estados. */
  job?: { id: string; onModelChange?: (modelId: string) => void };
}) {
  const job = props.job;
  const { orderId, items, sizeLabels, requirements, models, designs, layouts } = props;
  // Prendas del artículo (combo). Sin prendas cargadas = una sola prenda ("").
  const componentsFor = (reqId: string): ComponentRow[] => {
    const req = requirements.find((r) => r.id === reqId);
    return (props.components ?? []).filter((c) => req?.article_type_id && c.article_type_id === req.article_type_id).sort((a, b) => a.sort_order - b.sort_order);
  };
  // Diseño guardado y molde sugerido para un artículo + prenda + variante (+
  // grupo de talles). Un grupo sin diseño propio arranca del de todos los talles.
  // Short: el molde tiene piernas y no tiene frente (cambia los valores por defecto).
  const garmentKindOf = (mid: string): GarmentKind => {
    const kinds = props.pieces.filter((p) => p.model_id === mid).map((p) => p.kind);
    return kinds.some((k) => k === "pierna_izq" || k === "pierna_der") && !kinds.includes("frente") ? "short" : "remera";
  };
  const contextFor = (reqId: string, compId: string, v: "jugador" | "arquero", g: GroupKey = "") => {
    const saved = findDesign(designs, reqId, compId, v, g) ?? (g ? findDesign(designs, reqId, compId, v, "") : null);
    const req = requirements.find((r) => r.id === reqId);
    const comp = componentsFor(reqId).find((c) => c.id === compId);
    const match = models.find((m) => req?.article_type_id && m.article_type_id === req.article_type_id);
    const modelId = saved?.model_id ?? comp?.model_id ?? match?.id ?? models[0]?.id ?? SAMPLE;
    const base = models.find((m) => m.id === modelId)?.base_size_label;
    return { modelId, config: normalizeConfig(saved?.config, base, garmentKindOf(modelId)) };
  };

  const firstReq = requirements[0]?.id ?? "";
  const firstComp = componentsFor(firstReq)[0]?.id ?? "";
  const [requirementId, setRequirementId] = useState<string>(firstReq);
  const [componentId, setComponentId] = useState<string>(firstComp);
  const [variant, setVariant] = useState<"jugador" | "arquero">("jugador");
  // Grupo de talles: "" = todos juntos; niños o adultos = cada uno con su PDF base.
  const [sizeGroup, setSizeGroup] = useState<GroupKey>(() => {
    const d = designs.find((x) => (x.requirement_id ?? "") === firstReq && (x.component_id ?? "") === firstComp && x.variant === "jugador");
    return ((d?.size_group as GroupKey) ?? "") || "";
  });
  const [modelId, setModelId] = useState<string>(() => contextFor(firstReq, firstComp, "jugador", sizeGroup).modelId);
  const [config, setConfig] = useState<DesignConfig>(() => contextFor(firstReq, firstComp, "jugador", sizeGroup).config);
  const [layout, setLayout] = useState<RollLayout | null>(null);
  // Largo de cada paño (página del PDF) y del rollo de tela/papel, en metros.
  const [panoM, setPanoM] = useState(5);
  const [rolloM, setRolloM] = useState(0);
  // Cómo sale el PDF: un paño por página, o todos uno al lado del otro (como en Corel).
  const [pdfLayout, setPdfLayout] = useState<"lado" | "paginas">("lado");
  const [gapCm, setGapCm] = useState(50);
  const [fabricMm, setFabricMm] = useFabricWidth();
  const rollSettings = useMemo(() => ({ ...DEFAULT_SETTINGS, rollWidthMm: fabricMm }), [fabricMm]);
  const [sheetSize, setSheetSize] = useState("");
  // Piezas sueltas (bandera, cuello, reposición) que se suman al rollo.
  const [extra, setExtra] = useState<{ prints: PrintPiece[]; files: Record<string, Uint8Array> }>({ prints: [], files: {} });

  const selectContext = (reqId: string, compId: string, v: "jugador" | "arquero", g: GroupKey = "") => {
    const comps = componentsFor(reqId);
    const cid = comps.some((c) => c.id === compId) ? compId : (comps[0]?.id ?? "");
    const c = contextFor(reqId, cid, v, g);
    // Artículo todavía sin diseño guardado: arranca con la ubicación, tamaños y
    // fuentes del que se estaba viendo (si es la misma clase de prenda).
    const hasOwn = !!findDesign(designs, reqId, cid, v, g) || (!!g && !!findDesign(designs, reqId, cid, v, ""));
    if (!hasOwn && garmentKindOf(c.modelId) === garmentKindOf(modelId)) {
      c.config = copyLayoutParams(c.config, config);
      setMessage("Este artículo no tenía diseño guardado: arranca con la ubicación, tamaños y fuentes del anterior. Cargá su PDF base, revisá y guardá.");
    }
    setRequirementId(reqId);
    setComponentId(cid);
    setVariant(v);
    setSizeGroup(g);
    setModelId(c.modelId);
    setConfig(c.config);
    setLayout(null);
  };

  // Diseños guardados de otros artículos del pedido (para copiar sus parámetros).
  const copySources = useMemo(() => {
    const latest = new Map<string, DesignRow>();
    for (const d of designs) {
      const k = ctxKey(d.requirement_id ?? "", d.component_id ?? "", d.variant, (d.size_group ?? "") as GroupKey);
      const prev = latest.get(k);
      if (!prev || d.version > prev.version) latest.set(k, d);
    }
    return [...latest.entries()].map(([key, d]) => {
      const req = requirements.find((r) => r.id === (d.requirement_id ?? ""));
      const comp = (props.components ?? []).find((c) => c.id === (d.component_id ?? ""));
      const g = (d.size_group ?? "") as GroupKey;
      const label = [req?.description ?? "Prendas", comp?.name, d.variant === "arquero" ? "arquero" : null, g ? GROUP_LABEL[g] : null].filter(Boolean).join(" · ");
      return { key, label, design: d };
    });
  }, [designs, requirements, props.components]);
  const copyFrom = (key: string) => {
    const src = copySources.find((x) => x.key === key);
    if (!src) return;
    const mid = src.design.model_id ?? modelId;
    const base = models.find((m) => m.id === mid)?.base_size_label;
    const srcConfig = normalizeConfig(src.design.config, base, garmentKindOf(mid));
    setConfig((c) => copyLayoutParams(c, srcConfig));
    setLayout(null);
    setMessage(`Copié ubicación, tamaños y fuentes de «${src.label}». Revisá y guardá el diseño.`);
  };

  // Fuentes: la biblioteca (lista) y los bytes de las que usa el diseño.
  const [fontList, setFontList] = useState<FontEntry[]>([]);
  const [fontBytes, setFontBytes] = useState<Record<string, Uint8Array>>({});
  const [fontInfo, setFontInfo] = useState<FontInfo>({});
  // fontsLoaded: solo si la lista vino bien (si falla no se avisa de fuentes faltantes).
  const [fontsLoaded, setFontsLoaded] = useState(false);
  useEffect(() => {
    listProductionFonts()
      .then((l) => {
        setFontList(l);
        setFontsLoaded(true);
      })
      .catch(() => setFontList([]));
  }, []);
  // Fuente borrada y vuelta a subir: el diseño apunta a la ruta vieja; se
  // enlaza sola con la nueva del mismo nombre (queda guardado al guardar).
  useEffect(() => {
    if (!fontsLoaded) return;
    const relink = fontUsages(config)
      .map((u) => ({ from: u.path, to: sameNameFont(u.path, fontList) }))
      .filter((r): r is { from: string; to: string } => !!r.to);
    if (!relink.length) return;
    update((c) => relink.reduce((acc, r) => replaceFont(acc, r.from, r.to), c));
    setMessage(`Se volvió a enlazar la fuente ${relink.map((r) => `"${fontNameFromPath(r.to)}"`).join(", ")} (estaba subida de nuevo). Guardá el diseño para que quede.`);
  }, [fontsLoaded, fontList, config]);
  const neededFonts = usedFonts(config).join("|");
  useEffect(() => {
    const missing = neededFonts.split("|").filter((f) => f && !fontBytes[f]);
    if (!missing.length) return;
    let alive = true;
    downloadProductionFiles(missing).then((got) => {
      if (alive && Object.keys(got).length) setFontBytes((b) => ({ ...b, ...got }));
    });
    return () => {
      alive = false;
    };
  }, [neededFonts, fontBytes]);

  // Medidor con las métricas reales de cada fuente (mismo cálculo que el PDF)
  // y registro de las fuentes en el navegador para la vista previa.
  const [measure, setMeasure] = useState<TextMeasurer>(() => approxMeasurer);
  useEffect(() => {
    let alive = true;
    (async () => {
      const doc = await PDFDocument.create();
      doc.registerFontkit(fontkit);
      const helvetica = await doc.embedFont(StandardFonts.HelveticaBold);
      const embedded: Record<string, PDFFont> = { "Helvetica-Bold": helvetica };
      const info: FontInfo = {};
      for (const [path, bytes] of Object.entries(fontBytes)) {
        try {
          embedded[path] = await doc.embedFont(bytes);
          const family = cssFamilyFor(path);
          if (typeof FontFace !== "undefined") {
            const face = new FontFace(family, bytes.slice().buffer);
            await face.load();
            document.fonts.add(face);
          }
          info[path] = { family, capRatio: capHeightRatio(embedded[path]) };
        } catch {
          // Fuente dañada o no soportada: se mide y dibuja con Helvetica.
        }
      }
      if (!alive) return;
      setMeasure(() => pdfMeasurer(embedded, helvetica));
      setFontInfo(info);
    })();
    return () => {
      alive = false;
    };
  }, [fontBytes]);

  const [assets, setAssets] = useState<Record<string, Uint8Array>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const pieces = useMemo(() => {
    if (modelId === SAMPLE) return sampleMolds();
    return props.pieces.filter((p) => p.model_id === modelId).map(pieceFromRow);
  }, [modelId, props.pieces]);
  const assembly = useMemo(
    () => (modelId === SAMPLE ? DEFAULT_ASSEMBLY : assemblyFromRows(props.assembly.filter((a) => a.model_id === modelId))),
    [modelId, props.assembly]
  );

  const component = componentsFor(requirementId).find((c) => c.id === componentId) ?? null;
  // Plantillas: lienzo de la prenda armada en el talle base, formas e imagen de vista previa.
  const [customTemplates, setCustomTemplates] = useState<CustomTemplate[]>([]);
  useEffect(() => {
    listDesignTemplates().then(setCustomTemplates).catch(() => setCustomTemplates([]));
  }, []);
  const baseLabel = useMemo(() => {
    const has = (l?: string | null) => !!l && pieces.some((p) => normalizeSize(p.sizeLabel) === normalizeSize(l));
    const modelBase = models.find((m) => m.id === modelId)?.base_size_label;
    if (has(config.baseSizeLabel)) return config.baseSizeLabel;
    if (has(modelBase)) return modelBase!;
    return pieces[0]?.sizeLabel ?? config.baseSizeLabel;
  }, [pieces, config.baseSizeLabel, models, modelId]);
  const canvas: CanvasInfo = useMemo(
    () => canvasForPieces(pieces.filter((p) => normalizeSize(p.sizeLabel) === normalizeSize(baseLabel)), assembly),
    [pieces, baseLabel, assembly]
  );
  const tpl = config.background.template ?? null;
  const tplShapes = useMemo(() => (tpl ? renderTemplate(tpl, canvas, customTemplates) : null), [tpl, canvas, customTemplates]);
  const [tplImage, setTplImage] = useState<{ href: string; widthMm: number; heightMm: number } | null>(null);
  useEffect(() => {
    let alive = true;
    Promise.resolve().then(() => {
      if (!alive) return;
      setTplImage(tplShapes ? { href: rasterizeTemplate(tplShapes, canvas.widthMm, canvas.heightMm), widthMm: canvas.widthMm, heightMm: canvas.heightMm } : null);
    });
    return () => {
      alive = false;
    };
  }, [tplShapes, canvas]);
  // Con plantilla, el fondo es un lienzo continuo generado por el sistema.
  const designConfig: DesignConfig = useMemo(
    () =>
      tpl
        ? {
            ...config,
            baseSizeLabel: baseLabel,
            background: {
              ...config.background,
              mode: "lienzo",
              pieces: undefined,
              filePath: TEMPLATE_KEY,
              widthMm: canvas.widthMm,
              heightMm: canvas.heightMm,
              color: tpl.colors[0] ?? config.background.color,
            },
          }
        : config,
    [config, tpl, baseLabel, canvas]
  );

  const onTemplateUpload = (file: File, name: string) =>
    run("Leyendo plantilla…", async () => {
      const isPdf = /\.pdf$/i.test(file.name) || file.type === "application/pdf";
      const t = await templateFromFile(name, isPdf ? { pdf: new Uint8Array(await file.arrayBuffer()) } : { svg: await file.text() });
      const { id } = await saveDesignTemplate(t);
      const saved = { ...t, id };
      setCustomTemplates((list) => [...list, saved]);
      const keep = config.background.template?.colors ?? [];
      update((c) => ({
        ...c,
        background: {
          ...c.background,
          template: { id: `custom:${id}`, params: { ajuste: "cubrir", zoom: 100, subir: 0 }, colors: Array.from({ length: Math.max(1, t.slots) }, (_, i) => keep[i] ?? ["#0F2C5C", "#1EA7E1", "#FFFFFF", "#C8102E"][i]) },
        },
      }));
      setMessage(`Plantilla «${t.name}» guardada: ${t.shapes.length} formas, ${t.slots} ${t.slots === 1 ? "color" : "colores"} para cambiar.`);
    });
  const onTemplateDelete = (id: string) =>
    run("Borrando plantilla…", async () => {
      await deleteDesignTemplate(id);
      setCustomTemplates((list) => list.filter((t) => t.id !== id));
      if (config.background.template?.id === `custom:${id}`) {
        const def = BUILTIN_TEMPLATES[0];
        update((c) => ({ ...c, background: { ...c.background, template: { id: def.id, params: templateDefaults(def), colors: [...def.defaultColors] } } }));
      }
    });

  // Grupos de talles que tiene el artículo elegido (para ofrecer separarlos).
  const groupsPresent = useMemo(() => {
    const its = (requirementId ? items.filter((i) => i.requirement_id === requirementId) : items).filter((i) => (i.variant === "arquero" ? "arquero" : "jugador") === variant);
    return [...new Set(its.map((i) => itemGroup(i, sizeLabels)))];
  }, [items, requirementId, variant, sizeLabels]);

  const garments = useMemo(() => {
    const byReq = requirementId ? items.filter((i) => i.requirement_id === requirementId) : items;
    const filtered = sizeGroup ? byReq.filter((i) => itemGroup(i, sizeLabels) === sizeGroup) : byReq;
    return garmentsFromItems(filtered, sizeLabels)
      .filter((g) => g.variant === variant)
      // En un combo, cada prenda lleva solo los datos que corresponden (el short: número, sin nombre).
      .map((g) => (component ? { ...g, name: component.copy_name ? g.name : null, number: component.copy_number ? g.number : null } : g));
  }, [items, requirementId, sizeLabels, variant, component, sizeGroup]);

  const build = useMemo(
    () => buildPrintPieces({ pieces, assembly, design: designConfig, garments, measure }),
    [pieces, assembly, designConfig, garments, measure]
  );

  // Talles que tiene la moldería (para bajar uno suelto, esté o no en el pedido).
  const moldSizes = useMemo(() => [...new Set(pieces.map((p) => p.sizeLabel))].sort((a, b) => sizeSortKey(a) - sizeSortKey(b)), [pieces]);

  const countBySize = useMemo(() => {
    const m = new Map<string, number>();
    for (const g of garments) m.set(g.sizeLabel, (m.get(g.sizeLabel) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => sizeSortKey(a[0]) - sizeSortKey(b[0]));
  }, [garments]);

  const previewBySize = useMemo(() => {
    const out: { size: string; prints: typeof build.prints }[] = [];
    for (const [size] of countBySize) {
      const g = garments.find((x) => x.sizeLabel === size && (x.name || x.number)) ?? garments.find((x) => x.sizeLabel === size);
      if (!g) continue;
      // Short: la pierna derecha a la izquierda de la pantalla y la izquierda a
      // la derecha (los delanteros enfrentados, como se ve armado).
      // Las piezas extra (capucha, puños…) van al final, una de cada una.
      const ORDER = ["frente", "frente_der", "frente_izq", "espalda", "pierna_der", "pierna_izq", "otra"];
      const prints = build.prints
        .filter((p) => p.garment.orderItemId === g.orderItemId && !p.key.includes("#") && (p.piece.kind === "frente" || p.piece.kind === "espalda" || isLeg(p.piece.kind) || isHalfFront(p.piece.kind) || p.piece.kind === "otra"))
        .sort((a, b) => ORDER.indexOf(a.piece.kind) - ORDER.indexOf(b.piece.kind));
      if (prints.length) out.push({ size, prints });
    }
    return out;
  }, [countBySize, garments, build]);

  const update = (fn: (c: DesignConfig) => DesignConfig) => {
    setConfig((c) => fn(structuredClone(c)));
    setLayout(null);
  };

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    setMessage(null);
    try {
      await new Promise((r) => setTimeout(r, 20)); // deja que se vea el estado "trabajando"
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  async function readPdf(file: File) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const doc = await PDFDocument.load(bytes);
    const { width, height } = doc.getPage(0).getSize();
    return { bytes, widthMm: width * MM_PER_PT, heightMm: height * MM_PER_PT };
  }

  const onBackground = (file: File) =>
    run("Subiendo diseño…", async () => {
      const pdf = await readPdf(file);
      const path = await uploadToProduction(`disenos/${orderId}`, file, "pdf");
      setAssets((a) => ({ ...a, [path]: pdf.bytes }));
      if (config.background.mode === "piezas") {
        // Buscar las piezas dibujadas y sobre qué talle está hecho el diseño.
        const { prim } = await pdfPrimitives(pdf.bytes);
        const det = detectDesignPieces(prim, pieces);
        // El color que predomina en el fondo del arte (mirando la imagen, no
        // los trazos: sirve con degradés, imágenes y transparencias). Es el
        // fondo de las piezas y el de las tiras de cuello.
        const seen = await dominantColorInPieces(pdf.bytes, Object.values(det.pieces).map((r) => r!.outline)).catch(() => null);
        const dominant = seen ?? det.dominantColor;
        update((c) => ({
          ...c,
          baseSizeLabel: det.baseSizeLabel ?? c.baseSizeLabel,
          // El escudo y los logos ya vienen en el diseño: quedan solo los elementos con archivo propio.
          elements: det.baseSizeLabel ? c.elements.filter((e) => e.filePath) : c.elements,
          background: {
            ...c.background,
            filePath: path,
            widthMm: pdf.widthMm,
            heightMm: pdf.heightMm,
            pieces: det.pieces,
            color: dominant ?? c.background.color,
          },
        }));
        const found = Object.keys(det.pieces).length;
        if (det.baseSizeLabel) {
          setMessage(
            `Diseño hecho sobre el talle ${det.baseSizeLabel}: se reconocieron ${found} piezas.` +
              (dominant ? ` Color de fondo (el que predomina en el arte): ${dominant}.` : "") +
              (det.notes.length ? ` ${det.notes.join(" ")}` : "")
          );
        } else {
          setError(det.notes.join(" "));
        }
        return;
      }
      update((c) => ({ ...c, background: { ...c.background, filePath: path, widthMm: pdf.widthMm, heightMm: pdf.heightMm } }));
      setMessage(`Fondo cargado: ${pdf.widthMm.toFixed(0)} × ${pdf.heightMm.toFixed(0)} mm`);
    });

  const onElementFile = (idx: number, file: File) =>
    run("Subiendo arte…", async () => {
      const pdf = await readPdf(file);
      const path = await uploadToProduction(`disenos/${orderId}`, file, "pdf");
      setAssets((a) => ({ ...a, [path]: pdf.bytes }));
      update((c) => {
        c.elements[idx] = { ...c.elements[idx], filePath: path, aspect: pdf.heightMm / pdf.widthMm };
        return c;
      });
    });

  const onIndicatorFile = (file: File) =>
    run("Subiendo indicador…", async () => {
      const pdf = await readPdf(file);
      const path = await uploadToProduction(`disenos/${orderId}`, file, "pdf");
      setAssets((a) => ({ ...a, [path]: pdf.bytes }));
      update((c) => ({ ...c, sizeIndicator: { ...c.sizeIndicator, artPath: path, artAspect: pdf.heightMm / pdf.widthMm, widthMm: Math.round(pdf.widthMm) } }));
      setMessage(`Indicador cargado: ${pdf.widthMm.toFixed(0)} × ${pdf.heightMm.toFixed(0)} mm. La letra del talle se agrega sola.`);
    });

  const onCollarFile = (file: File) =>
    run("Subiendo arte del cuello…", async () => {
      const pdf = await readPdf(file);
      const path = await uploadToProduction(`disenos/${orderId}`, file, "pdf");
      setAssets((a) => ({ ...a, [path]: pdf.bytes }));
      update((c) => ({ ...c, collars: { ...c.collars, artPath: path, artAspect: pdf.heightMm / pdf.widthMm } }));
      setMessage("Arte del cuello cargado: se repite a lo largo de cada tira, al alto de la tira.");
    });

  const onFontFile = async (file: File): Promise<string | null> => {
    let path: string | null = null;
    await run("Subiendo fuente…", async () => {
      if (!/\.(ttf|otf)$/i.test(file.name)) throw new Error("La fuente tiene que ser .ttf u .otf");
      const bytes = new Uint8Array(await file.arrayBuffer());
      // Se valida antes de subir: si pdf-lib no la puede embeber, no sirve para el rollo.
      const test = await PDFDocument.create();
      test.registerFontkit(fontkit);
      await test.embedFont(bytes).catch(() => {
        throw new Error("No se pudo leer la fuente. Probá con otro archivo .ttf u .otf.");
      });
      path = await uploadFont(file);
      const p = path;
      setFontBytes((b) => ({ ...b, [p]: bytes }));
      setFontList(await listProductionFonts());
      setMessage(`Fuente cargada: ${file.name}`);
    });
    return path;
  };
  const onFontDelete = async (path: string): Promise<boolean> => {
    const name = fontList.find((f) => f.path === path)?.name ?? path;
    if (!window.confirm(`¿Borrar la fuente "${name}"? Los diseños que la usen pasan a Helvetica Bold.`)) return false;
    let ok = false;
    await run("Borrando la fuente…", async () => {
      await deleteProductionFont(path);
      setFontList(await listProductionFonts());
      setMessage(`Fuente borrada: ${name}`);
      ok = true;
    });
    return ok;
  };

  const onSaveDesign = () =>
    startTransition(async () => {
      setError(null);
      try {
        if (job) {
          await saveJob({ id: job.id, modelId: modelId === SAMPLE ? null : modelId, design: { variant, config } });
          setMessage("Diseño del trabajo guardado.");
          return;
        }
        const { version } = await saveDesign({
          orderId,
          requirementId: requirementId || null,
          componentId: componentId || null,
          modelId: modelId === SAMPLE ? null : modelId,
          variant,
          sizeGroup: sizeGroup || null,
          config,
        });
        setMessage(
          `Diseño guardado${sizeGroup ? ` para ${GROUP_LABEL[sizeGroup]}` : ""} (versión ${version}). Ya se puede usar en el rollo con varios pedidos.`
        );
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    });

  const onNest = () =>
    run("Armando el rollo…", async () => {
      if (!build.prints.length) throw new Error("No hay piezas para armar: revisá talles y moldes.");
      if (!(panoM >= 1)) throw new Error("El largo del paño tiene que ser de al menos 1 m.");
      const roll = nest([...build.prints, ...extra.prints], { ...rollSettings, maxSegmentLengthMm: panoM * 1000 });
      // Campera, buzo y pantalón no llevan tiras de cuello.
      setLayout(collarsApply(pieces) ? addCollarPanel(roll, config.collars, garments.length, designConfig.background.color) : roll);
    });

  async function makePdfBytes(l: RollLayout, sheetMode = true) {
    const problems = validateLayout(l);
    if (problems.length) throw new Error(`Hay ${problems.length} pieza(s) en rojo en el rollo: corregilas antes de exportar (${problems[0].message})`);
    const a = await collectExportAssets();
    const { bytes } = await exportRollPdf(
      l,
      designConfig.background,
      a,
      sheetMode && pdfLayout === "lado" && l.segments.length > 1 ? { sideBySide: { gapMm: gapCm * 10 } } : {}
    );
    return bytes;
  }

  /** Fondo, elementos, fuentes y plantilla que necesita el diseño para exportar. */
  async function collectExportAssets() {
    const paths = [config.background.filePath, config.sizeIndicator.artPath, config.collars.artPath, ...config.elements.map((e) => e.filePath)].filter(Boolean) as string[];
    const missing = paths.filter((p) => !assets[p]);
    const downloaded = missing.length ? await downloadProductionFiles(missing) : {};
    const all = { ...assets, ...downloaded };
    if (missing.length) setAssets(all);
    const elements: Record<string, Uint8Array> = {};
    for (const e of config.elements) if (e.filePath && all[e.filePath]) elements[e.filePath] = all[e.filePath];
    for (const p of [config.sizeIndicator.artPath, config.collars.artPath]) if (p && all[p]) elements[p] = all[p];
    let bg = config.background.filePath ? all[config.background.filePath] : null;
    const backgrounds: Record<string, Uint8Array> = {};
    if (tplShapes) {
      bg = await templateToPdf(tplShapes, canvas.widthMm, canvas.heightMm);
      backgrounds[TEMPLATE_KEY] = bg;
    }
    const fonts: Record<string, Uint8Array> = {};
    const wanted = usedFonts(config);
    const missingFonts = wanted.filter((f) => !fontBytes[f]);
    const gotFonts = missingFonts.length ? await downloadProductionFiles(missingFonts) : {};
    const lost: string[] = [];
    for (const f of wanted) {
      const b = fontBytes[f] ?? gotFonts[f];
      if (b) fonts[f] = b;
      else {
        // Subida de nuevo con otro nombre de archivo: se usa esa.
        const again = sameNameFont(f, fontList);
        const nb = again ? fontBytes[again] ?? (await downloadProductionFiles([again]))[again] : undefined;
        if (nb) fonts[f] = nb;
        else lost.push(f); // borrada o sin bajar: ese texto sale en Helvetica Bold
      }
    }
    if (lost.length) {
      const uses = fontUsages(config).filter((u) => lost.includes(u.path));
      setMessage(`Ojo: no está la fuente ${uses.map((u) => `"${fontNameFromPath(u.path)}" (${u.where.join(", ")})`).join(" y ")}. Esos textos salen en Helvetica Bold; elegí otra fuente o subila de nuevo.`);
    }
    return { background: bg, elements, fonts, backgrounds: { ...backgrounds, ...extra.files } };
  }

  // Mockup plano (frente y espalda) de una prenda del pedido.
  const [mockGarment, setMockGarment] = useState<string>("");
  const [mockup, setMockup] = useState<{ png: Blob; url: string; pdf: Uint8Array | null; name: string } | null>(null);
  const [mockStyle, setMockStyle] = useState<"duo" | "foto" | "plano">("duo");
  // Cuello y puños, cada uno por separado: como viene del diseño u otro color.
  const [neckTrim, setNeckTrim] = useState<{ mode: "diseno" | "color"; color: string }>({ mode: "diseno", color: "#C9A646" });
  const [cuffTrim, setCuffTrim] = useState<{ mode: "diseno" | "color"; color: string }>({ mode: "diseno", color: "#C9A646" });
  // Colores que trae el diseño, para elegirlos con un toque.
  const designColors = useMemo(() => {
    const bg = designConfig.background;
    const list = [bg.color, bg.sleeveColor, config.collars.color, ...(bg.template?.colors ?? [])].filter((c): c is string => !!c && /^#[0-9a-f]{6}$/i.test(c));
    return [...new Set(list.map((c) => c.toUpperCase()))];
  }, [designConfig.background, config.collars.color]);
  const onMockup = () =>
    run("Armando el mockup…", async () => {
      const g = garments.find((x) => x.orderItemId === mockGarment) ?? garments[0];
      if (!g) throw new Error("No hay prendas para mostrar.");
      const one = buildPrintPieces({ pieces, assembly, design: designConfig, garments: [g], measure }).prints;
      const isShort = !one.some((p) => p.piece.kind === "frente") && one.some((p) => isLeg(p.piece.kind));
      if (!isShort && !one.some((p) => p.piece.kind === "frente")) throw new Error("El molde no tiene frente en ese talle.");
      const exportAssets = await collectExportAssets();
      let png: Blob;
      let pdf: Uint8Array | null = null;
      if (mockStyle !== "plano" && !isShort) {
        // Foto: cada pieza con su arte → sobre la plantilla de remera (frente y espalda).
        const MARGIN = 120, PPM = 4;
        const pagesPdf = await exportPiecePages(one, designConfig.background, exportAssets, { marginMm: MARGIN, bleedMm: MARGIN - 5 });
        // Sangrado grande: la foto tiene el escote más alto y la sisa algo distinta
        // que el molde; ahí se ve la continuación del arte y no el color de fondo.
        const canvases = await pdfPagesToCanvases(pagesPdf, PPM / (72 / 25.4));
        const rasters: PieceRaster[] = one.map((p, i) => {
          const b = polyBox(p.piece.outline);
          return {
            kind: p.piece.kind,
            image: canvases[i],
            pxPerMm: PPM,
            originMm: { x: b.minX - MARGIN, y: b.minY - MARGIN },
            outline: p.piece.outline,
            top: shoulderTop(p.piece),
            bgColor: p.bgColor ?? designConfig.background.color ?? "#FFFFFF",
          };
        });
        // Cuello "del diseño": el color de los cuellos del rollo (o el fondo).
        // Puños "del diseño": sin pintar, sigue el arte de la manga.
        const neckFromDesign = config.collars.color || designConfig.background.color || null;
        const opts = {
          trimColor: neckTrim.mode === "color" ? neckTrim.color : neckFromDesign,
          cuffColor: cuffTrim.mode === "color" ? cuffTrim.color : null,
        };
        // Remera Duo (foto de la marca) o la de TroutGraph. Escote V: sólo hay foto Duo.
        const isV = (models.find((m) => m.id === modelId)?.neck ?? "").trim().toLowerCase() === "v";
        const duoPhoto = mockStyle === "duo" || isV;
        const base = isV ? "/mockups/remera_duo_v" : duoPhoto ? "/mockups/remera_duo" : "/mockups/remera";
        const front = await renderPhotoView(`${base}/frente`, rasters, opts);
        const back = await renderPhotoView(`${base}/espalda`, rasters, opts);
        const joined = joinViews([front, back], { crop: duoPhoto ? [0, 20, 1364, 1500] : [300, 170, 1420, 1700] });
        png = await new Promise<Blob>((res, rej) => joined.toBlob((b) => (b ? res(b) : rej(new Error("No se pudo generar la imagen"))), "image/png"));
      } else {
        const m = mockupLayout(one);
        pdf = await exportMockupPdf(m, designConfig.background, exportAssets, { title: `Mockup ${g.name ?? ""} ${g.number ?? ""}`.trim() });
        png = await pdfToPngBlob(pdf, 2400);
      }
      if (mockup) URL.revokeObjectURL(mockup.url);
      const name = `mockup-${orderId.slice(0, 8)}-${g.sizeLabel}${g.number ? "-" + g.number : ""}`;
      setMockup({ png, url: URL.createObjectURL(png), pdf, name });
      setMessage(isShort ? "Mockup del short listo (piernas planas: todavía no hay foto de short)." : "Mockup listo: frente y espalda con el diseño real.");
    });
  const onSaveMockup = () =>
    run("Guardando el mockup en el pedido…", async () => {
      if (!mockup) return;
      const fd = new FormData();
      fd.set("file", new File([mockup.png], `${mockup.name}.png`, { type: "image/png" }));
      fd.set("resource_type", "mockup");
      await uploadOrderResource(orderId, fd);
      setMessage("Mockup guardado en los recursos del pedido.");
    });
  async function makePdf(l: RollLayout) {
    return new Blob([(await makePdfBytes(l)) as BlobPart], { type: "application/pdf" });
  }

  const saveBlob = (blob: Blob, name: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  // Diseño escalado sin acomodar en rollo: una página por talle con su juego de piezas.
  const onDownloadBySize = () =>
    run("Generando PDF por talle…", async () => {
      // Un talle suelto (aunque no esté en el pedido) o todos los del pedido.
      const prints = sheetSize
        ? buildPrintPieces({ pieces, assembly, design: designConfig, garments: [{ orderItemId: "talle", sizeLabel: sheetSize, name: null, number: null, variant }], measure }).prints
        : build.prints;
      if (!prints.length) throw new Error(sheetSize ? `No hay moldes del talle ${sheetSize}.` : "No hay piezas: revisá talles y moldes.");
      const sheets = sizeSheets(prints, rollSettings);
      const out = await PDFDocument.create();
      out.setTitle("Diseño escalado por talle");
      for (const sh of sheets) {
        const src = await PDFDocument.load(await makePdfBytes(sh.layout, false));
        const pages = await out.copyPages(src, src.getPageIndices());
        pages.forEach((pg) => out.addPage(pg));
      }
      saveBlob(new Blob([(await out.save()) as BlobPart], { type: "application/pdf" }), sheetSize ? `talle-${sheetSize}-${orderId.slice(0, 8)}.pdf` : `talles-${orderId.slice(0, 8)}.pdf`);
      setMessage(`PDF por talle: ${sheets.map((x) => x.size).join(", ")} (una página por talle, sin nombres ni números).`);
    });

  const onDownload = () =>
    run("Generando PDF…", async () => {
      if (!layout) return;
      saveBlob(await makePdf(layout), `rollo-${orderId.slice(0, 8)}.pdf`);
    });

  // Todas las prendas del pedido (artículo × prenda × variante × grupo de
  // talles, si se separó) que llevan rollo.
  const allContexts = useMemo(
    () => orderContexts(requirements, items, props.components ?? [], designs, sizeLabels),
    [requirements, items, props.components, designs, sizeLabels]
  );
  const [savedKeys, setSavedKeys] = useState<Set<string>>(
    () =>
      new Set([
        ...layouts.filter((l) => l.variant).map((l) => ctxKey(l.requirement_id ?? "", l.component_id ?? "", l.variant!, l.size_group)),
        ...(props.sharedCoverage ?? []).map((l) => ctxKey(l.requirement_id ?? "", l.component_id ?? "", l.variant, l.size_group)),
      ])
  );
  const pendingRolls = allContexts.filter((c) => !savedKeys.has(c.key));

  const onSaveRoll = () =>
    run("Guardando rollo…", async () => {
      if (!layout) return;
      const blob = await makePdf(layout);
      const path = await uploadToProduction(`rollos/${orderId}`, blob, "pdf");
      if (job) {
        await saveJobLayout({ jobId: job.id, pdfPath: path, lengthMm: layout.lengthMm, pieceCount: layout.placed.length });
        setMessage(`Rollo guardado: ${(layout.lengthMm / 1000).toFixed(2)} m lineales.`);
        return;
      }
      const key = ctxKey(requirementId, componentId, variant, sizeGroup);
      // Si este rollo es de todos los talles, cubre también los grupos.
      const missing = pendingRolls.filter((c) => c.key !== key && !(!sizeGroup && c.baseKey === key));
      await saveLayout({
        orderId,
        pdfPath: path,
        lengthMm: layout.lengthMm,
        pieceCount: layout.placed.length,
        advanceStatus: missing.length === 0,
        requirementId: requirementId || null,
        componentId: componentId || null,
        variant,
        sizeGroup: sizeGroup || null,
      });
      setSavedKeys((s) => new Set([...s, key]));
      setMessage(
        `Rollo guardado: ${(layout.lengthMm / 1000).toFixed(2)} m lineales. ` +
          (missing.length ? `Faltan rollos de: ${missing.map((m) => m.label).join(", ")}.` : "Están todas las prendas: el pedido pasó a Sublimación / estampado.")
      );
    });

  const openLayout = async (path: string) => {
    const urls = await signedProductionUrls([path]);
    if (urls[path]) window.open(urls[path], "_blank");
  };

  const missingPieces = modelId !== SAMPLE && pieces.length === 0;

  return (
    <div className="flex flex-col gap-6">
      {modelId === SAMPLE && (
        <p className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          Usando <b>moldes de prueba</b>: sirven para revisar reglas y armado, no para imprimir. Cargá la moldería real en Producción → Moldería.
        </p>
      )}

      <Card className="grid gap-4 md:grid-cols-6">
        {!job && (
        <Select label="Artículo del pedido" value={requirementId} onChange={(e) => selectContext(e.target.value, componentId, variant)}>
          {requirements.map((r) => (
            <option key={r.id} value={r.id}>
              {r.description}
            </option>
          ))}
          <option value="">Todas las prendas</option>
        </Select>
        )}
        {!job && componentsFor(requirementId).length > 0 && (
          <Select label="Prenda" value={componentId} onChange={(e) => selectContext(requirementId, e.target.value, variant)}>
            {componentsFor(requirementId).map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </Select>
        )}
        <Select label="Variante" value={variant} onChange={(e) => selectContext(requirementId, componentId, e.target.value as "jugador" | "arquero", "")}>
          <option value="jugador">Jugadores</option>
          <option value="arquero">Arquero</option>
        </Select>
        {!job && (groupsPresent.length > 1 || sizeGroup) && (
          <Select
            label="Talles"
            value={sizeGroup}
            onChange={(e) => selectContext(requirementId, componentId, variant, e.target.value as GroupKey)}
            hint={sizeGroup ? "Diseño y PDF base solo de este grupo" : "Niños y adultos con un solo PDF base"}
          >
            <option value="">Todos juntos</option>
            {groupsPresent.includes("nino") && <option value="nino">Solo niños (PDF base propio)</option>}
            {groupsPresent.includes("adulto") && <option value="adulto">Solo adultos (PDF base propio)</option>}
          </Select>
        )}
        <Select label="Molde" value={modelId} onChange={(e) => { setModelId(e.target.value); setLayout(null); job?.onModelChange?.(e.target.value); }}>
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
          <option value={SAMPLE}>Moldes de prueba</option>
        </Select>
        {!job && copySources.some((x) => x.key !== ctxKey(requirementId, componentId, variant, sizeGroup)) && (
          <Select
            label="Copiar parámetros de"
            value=""
            onChange={(e) => e.target.value && copyFrom(e.target.value)}
            hint="Ubicación y tamaño de elementos, número, nombre, talle y fuentes. No toca el PDF base."
          >
            <option value="">Elegí un artículo…</option>
            {copySources
              .filter((x) => x.key !== ctxKey(requirementId, componentId, variant, sizeGroup))
              .map((x) => (
                <option key={x.key} value={x.key}>
                  {x.label}
                </option>
              ))}
          </Select>
        )}
        <div className="flex flex-col gap-1 text-xs text-zinc-500">
          <span className="font-medium">Prendas</span>
          <span className="text-sm text-zinc-900">
            {garments.length} · {countBySize.map(([s, n]) => `${s}×${n}`).join("  ") || "—"}
          </span>
        </div>
      </Card>

      {(busy || message || error) && (
        <div className="flex flex-col gap-1" aria-live="polite">
          {busy && <p className="rounded-md bg-zinc-100 px-4 py-3 text-sm text-zinc-700">{busy}</p>}
          {message && <p className="rounded-md bg-green-50 px-4 py-3 text-sm text-green-800">{message}</p>}
          {error && <p className="rounded-md bg-red-50 px-4 py-3 text-sm text-red-700">{error}</p>}
        </div>
      )}

      {fontsLoaded &&
        fontUsages(config)
          .filter((u) => !fontList.some((f) => f.path === u.path))
          .map((u) => (
            <div key={u.path} className="flex flex-wrap items-center gap-2 rounded-md bg-amber-50 px-4 py-3 text-sm text-amber-900">
              <span>
                La fuente &quot;{fontNameFromPath(u.path)}&quot; ya no está (se borró). La usa: {u.where.join(", ")}. Hasta que elijas otra, esos textos salen en Helvetica Bold.
              </span>
              <button type="button" className="rounded border border-amber-400 px-2 py-0.5 text-xs hover:bg-amber-100" onClick={() => update((c) => replaceFont(c, u.path, "Helvetica-Bold"))}>
                Pasar a Helvetica Bold
              </button>
            </div>
          ))}

      {missingPieces && <p className="text-sm text-red-600">Este molde todavía no tiene piezas cargadas.</p>}
      {build.missingSizes.length > 0 && (
        <p className="text-sm text-red-600">Faltan piezas del molde para los talles: {build.missingSizes.join(", ")}.</p>
      )}

      <div className="grid gap-6 lg:grid-cols-[380px_1fr]">
        <DesignForm config={config} update={update} onBackground={onBackground} onElementFile={onElementFile} onIndicatorFile={onIndicatorFile} fonts={fontList} onFontFile={onFontFile} onFontDelete={onFontDelete} onCollarFile={onCollarFile} garmentCount={garments.length} collarsOk={collarsApply(pieces)} cuffOk={cuffSimApplies(pieces)} hasLegs={pieces.some((p) => isLeg(p.kind))} hasExtras={pieces.some((p) => p.kind === "otra")} garmentKind={garmentKindOf(modelId)}
          pieceKinds={[...new Map(pieces.map((p) => [pieceKey(p), { key: pieceKey(p), label: pieceLabel(p) }])).values()]}
          template={{ canvas, custom: customTemplates, onUpload: onTemplateUpload, onDelete: onTemplateDelete }} />

        <div className="flex flex-col gap-4">
          <Card>
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-sm font-medium text-zinc-900">Vista previa por talle</h2>
              <span className="text-xs text-zinc-500">Grilla de 10 unidades · celeste = zona segura de {config.safeMarginMm} mm</span>
            </div>
            {previewBySize.length ? (
              <div className="flex flex-wrap gap-6">
                {previewBySize.map(({ size, prints }) => {
                  // Grande: el cuerpo (frente —las dos mitades enfrentadas en la
                  // campera—, espalda, piernas). Chico, abajo: el resto (cintura,
                  // puños, cuello…), a la misma escala achicada.
                  const main = prints.filter((p) => p.piece.kind !== "otra");
                  const extras = prints.filter((p) => p.piece.kind === "otra");
                  const MAIN_PX = 230;
                  const mainH = Math.max(1, ...main.map((p) => { const bb = polyBox(p.piece.outline); return bb.maxY - bb.minY + 40; }));
                  const pxPerMm = MAIN_PX / mainH;
                  const hFor = (p: PrintPiece, k = 1, pad = 20) => { const bb = polyBox(p.piece.outline); return Math.max(36, (bb.maxY - bb.minY + 2 * pad) * pxPerMm * k); };
                  const der = main.find((p) => p.piece.kind === "frente_der"), izq = main.find((p) => p.piece.kind === "frente_izq");
                  const common = { fontInfo, bgImage: tplImage, safeMarginMm: config.safeMarginMm, contourMm: DEFAULT_SETTINGS.contourMm, bgColor: config.background.color };
                  return (
                    <div key={size} className="flex flex-col gap-3 rounded-md border border-zinc-200 p-3">
                      <div className="flex flex-wrap items-end gap-4">
                        {der && izq && (
                          <figure className="flex flex-col items-center gap-1">
                            <div className="flex items-end">
                              <PiecePreview print={der} {...common} pad={3} caption={false} height={hFor(der, 1, 3)} />
                              <PiecePreview print={izq} {...common} pad={3} caption={false} height={hFor(izq, 1, 3)} />
                            </div>
                            <figcaption className="text-xs text-zinc-500">Frente (der. · izq.) · {size}</figcaption>
                          </figure>
                        )}
                        {main
                          .filter((p) => p !== der && p !== izq)
                          .map((p) => (
                            <PiecePreview key={p.key} print={p} {...common} height={hFor(p)} />
                          ))}
                      </div>
                      {extras.length > 0 && (
                        <div className="flex flex-wrap items-end gap-3 border-t border-zinc-100 pt-2">
                          {extras.map((p) => (
                            <PiecePreview key={p.key} print={p} {...common} showGrid={false} height={hFor(p, 0.55)} />
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="text-sm text-zinc-500">No hay prendas de esta variante en el pedido.</p>
            )}
            {build.warnings.length > 0 && (
              <ul className="mt-4 list-disc pl-5 text-sm text-amber-700">
                {[...new Set(build.warnings.map((w) => w.message))].map((m) => (
                  <li key={m}>{m}</li>
                ))}
              </ul>
            )}
          </Card>

          {/* Mockup: el taller lo pidió fuera de producción (dic 2026). El código queda por si vuelve. */}
          {SHOW_MOCKUP && (
          <Card className="flex flex-col gap-3">
            <div className="flex flex-wrap items-end gap-3">
              <h2 className="mr-auto text-sm font-medium text-zinc-900">Mockup (frente y espalda)</h2>
              <div className="w-64">
                <Select label="Prenda" value={mockGarment || garments[0]?.orderItemId || ""} onChange={(e) => setMockGarment(e.target.value)}>
                  {garments.map((g) => (
                    <option key={g.orderItemId} value={g.orderItemId}>
                      {g.sizeLabel}
                      {g.name ? ` · ${g.name}` : ""}
                      {g.number ? ` · ${g.number}` : ""}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="w-40">
                <Select label="Estilo" value={mockStyle} onChange={(e) => setMockStyle(e.target.value as "duo" | "foto" | "plano")}>
                  <option value="duo">Foto (remera Duo)</option>
                  <option value="foto">Foto (remera TroutGraph)</option>
                  <option value="plano">Plano (piezas armadas)</option>
                </Select>
              </div>
              {mockStyle !== "plano" && (
                <>
                  <TrimPicker label="Cuello" fromDesign="Como el diseño" value={neckTrim} onChange={setNeckTrim} swatches={designColors} />
                  <TrimPicker label="Puños" fromDesign="Como la manga" value={cuffTrim} onChange={setCuffTrim} swatches={designColors} />
                </>
              )}
              <Button variant="secondary" onClick={onMockup} disabled={!!busy || !garments.length || modelId === SAMPLE}>
                Generar mockup
              </Button>
            </div>
            {mockup && (
              <div className="flex flex-col gap-2">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={mockup.url} alt="Mockup de la prenda" className="w-full rounded border border-zinc-200" />
                <div className="flex flex-wrap gap-2">
                  <Button variant="secondary" onClick={() => saveBlob(mockup.png, `${mockup.name}.png`)}>Descargar PNG</Button>
                  {mockup.pdf && (
                    <Button variant="secondary" onClick={() => saveBlob(new Blob([mockup.pdf as BlobPart], { type: "application/pdf" }), `${mockup.name}.pdf`)}>
                      Descargar PDF
                    </Button>
                  )}
                  {!job && (
                    <Button onClick={onSaveMockup} disabled={!!busy}>
                      Guardar en el pedido
                    </Button>
                  )}
                </div>
                <p className="text-xs text-zinc-500">
                  Es la misma prenda que va al rollo (mismo arte, número y nombre).
                  {mockStyle === "foto" ? " Foto de remera: mockup de TroutGraph (uso comercial permitido; agradecen el crédito)." : mockStyle === "duo" ? " Foto de remera de Duo." : " Vista plana: las mangas se muestran por la mitad, como apoyada en la mesa."}
                </p>
              </div>
            )}
          </Card>
          )}

          <FreePieces prints={build.prints} usableWidthMm={fabricMm - 2 * DEFAULT_SETTINGS.edgeMarginMm} onChange={(x) => { setExtra(x); setLayout(null); }} />

          <Card>
            {!job && allContexts.length > 1 && (
              <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg bg-sky-50 px-3 py-2 text-xs text-sky-900">
                Este pedido tiene {allContexts.length} artículos/prendas. Para armar un solo rollo con todos (cada uno con su diseño guardado):
                <Link href={`/panel/produccion/rollo-combinado?pedido=${orderId}`} className="font-semibold underline">
                  Rollo con todos los artículos
                </Link>
              </div>
            )}
            <div className="hint-float mb-3 flex flex-wrap items-end gap-x-3 gap-y-6 pb-4">
              <h2 className="mr-auto self-center text-sm font-medium text-zinc-900">Rollo</h2>
              <div className="w-32">
                <FabricWidthInput mm={fabricMm} onChange={(v) => { setFabricMm(v); setLayout(null); }} />
              </div>
              <div className="w-28">
                <Num label="Paños de (m)" step={0.5} value={panoM} onChange={(n) => { setPanoM(n); setLayout(null); }} hint={panoM > 5.5 ? "Más de 5,5 m no entra en un JPG de 300 dpi" : undefined} />
              </div>
              <div className="w-48">
                <Select label="PDF" value={pdfLayout} onChange={(e) => setPdfLayout(e.target.value as "lado" | "paginas")}>
                  <option value="lado">Paños uno al lado del otro</option>
                  <option value="paginas">Una página por paño</option>
                </Select>
              </div>
              {pdfLayout === "lado" && (
                <div className="w-28">
                  <Num label="Separación (cm)" step={5} value={gapCm} onChange={(n) => setGapCm(Math.max(0, n))} />
                </div>
              )}
              <div className="w-32">
                <Num label="Rollo de (m)" step={1} value={rolloM} onChange={(n) => { setRolloM(n); }} hint="0 = sin límite" />
              </div>
              <Button variant="secondary" onClick={onSaveDesign} disabled={isPending}>Guardar diseño</Button>
              <Button variant="secondary" onClick={onNest} disabled={!!busy || !build.prints.length}>Armar rollo</Button>
              <Button variant="secondary" onClick={onDownload} disabled={!!busy || !layout}>Descargar rollo</Button>
              <div className="w-36">
                <Select label="PDF por talle" value={sheetSize} onChange={(e) => setSheetSize(e.target.value)}>
                  <option value="">Todos los del pedido</option>
                  {moldSizes.map((sz) => (
                    <option key={sz} value={sz}>Solo {sz}</option>
                  ))}
                </Select>
              </div>
              <Button variant="secondary" onClick={onDownloadBySize} disabled={!!busy || (!sheetSize && !build.prints.length)}>Bajar talles</Button>
              <Button onClick={onSaveRoll} disabled={!!busy || !layout || modelId === SAMPLE}>Guardar rollo</Button>
            </div>
            {!job && allContexts.length > 1 && (
              <p className="text-xs text-zinc-500">
                {pendingRolls.length
                  ? `Rollos pendientes: ${pendingRolls.map((c) => c.label).join(" · ")}. El pedido pasa a sublimación cuando estén todos.`
                  : "Todas las prendas tienen su rollo guardado."}
              </p>
            )}
            {layout && (
              <div className="mt-3 flex flex-col gap-3">
                <p className="text-sm text-zinc-700">
                  <b>{(layout.lengthMm / 1000).toFixed(2)} m lineales</b> en {layout.settings.rollWidthMm} mm · ancho máximo usado{" "}
                  <b>{(usedWidthMm(layout) / 10).toFixed(1)} cm</b> · {layout.placed.length} piezas ·{" "}
                  {layout.segments.length} {layout.segments.length === 1 ? "paño" : "paños"} de hasta {panoM} m ({pdfLayout === "lado" ? `en el PDF van uno al lado del otro, separados ${gapCm} cm` : "una página del PDF por paño"}; ninguna pieza queda partida)
                </p>
                <ul className="text-xs text-zinc-600">
                  {layout.segments.map((sg, i) => (
                    <li key={i}>
                      Paño {i + 1}: {((sg.endMm - sg.startMm) / 1000).toFixed(2)} m{sg.collars ? " (cuellos)" : ""}
                    </li>
                  ))}
                </ul>
                {rolloM > 0 &&
                  (() => {
                    const g = groupIntoRolls(layout, rolloM * 1000);
                    return (
                      <div className="text-sm text-zinc-700">
                        {g.rolls.length === 1 ? (
                          <p>Entra en un rollo de {rolloM} m (sobran {(rolloM - g.rolls[0].lengthMm / 1000).toFixed(2)} m).</p>
                        ) : (
                          <p className="text-amber-700">
                            No entra en un rollo de {rolloM} m: hacen falta {g.rolls.length} rollos.
                          </p>
                        )}
                        {g.rolls.length > 1 && (
                          <ul className="text-xs">
                            {g.rolls.map((rl) => (
                              <li key={rl.index}>
                                Rollo {rl.index}: paños {rl.firstPano}–{rl.lastPano} · {(rl.lengthMm / 1000).toFixed(2)} m
                              </li>
                            ))}
                          </ul>
                        )}
                        {g.tooLong.length > 0 && <p className="text-red-600">Los paños {g.tooLong.join(", ")} son más largos que el rollo: bajá el largo del paño.</p>}
                      </div>
                    );
                  })()}
                <div className="max-h-[700px] overflow-y-auto">
                  <RollEditor layout={layout} onChange={setLayout} />
                </div>
              </div>
            )}
          </Card>

          {layouts.length > 0 && (
            <Card>
              <h2 className="mb-2 text-sm font-medium text-zinc-900">Rollos guardados</h2>
              <ul className="flex flex-col gap-1 text-sm">
                {layouts.map((l) => (
                  <li key={l.id} className="flex items-center gap-3">
                    <span className="text-zinc-500">{new Date(l.created_at).toLocaleString("es-AR")}</span>
                    <span>{Number(l.linear_meters).toFixed(2)} m · {l.piece_count} piezas</span>
                    {l.pdf_path && (
                      <button className="text-zinc-900 underline" onClick={() => openLayout(l.pdf_path!)}>
                        Abrir PDF
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Color, contorno (silueta) y separación entre letras de un texto (número o
 * nombre). El contorno va hacia afuera de la letra.
 */
function TextStyleControls({ style, onChange }: { style: TextStyle; onChange: (s: Partial<TextStyle>) => void }) {
  const hasStroke = !!style.stroke && (style.strokeMm ?? 0) > 0;
  return (
    <div className="col-span-2 grid grid-cols-2 gap-2 rounded-lg bg-zinc-50 p-2">
      <label className="flex items-center gap-2 text-xs text-zinc-600">
        Color
        <input type="color" value={style.fill || "#FFFFFF"} onChange={(e) => onChange({ fill: e.target.value.toUpperCase() })} className="h-7 w-10 rounded border border-zinc-300" />
      </label>
      <label className="flex items-center gap-2 text-xs text-zinc-600">
        <input type="checkbox" checked={hasStroke} onChange={(e) => onChange(e.target.checked ? { stroke: style.stroke || "#000000", strokeMm: style.strokeMm || 1.5 } : { stroke: null, strokeMm: 0 })} />
        Contorno
        {hasStroke && <input type="color" value={style.stroke!} onChange={(e) => onChange({ stroke: e.target.value.toUpperCase() })} className="h-7 w-10 rounded border border-zinc-300" />}
      </label>
      {hasStroke && <Num label="Grosor del contorno (mm)" step={0.1} value={style.strokeMm ?? 1.5} onChange={(n) => onChange({ strokeMm: Math.max(0, n) })} />}
      <Num label="Separación entre letras (mm)" step={0.5} value={style.letterSpacingMm ?? 0} onChange={(n) => onChange({ letterSpacingMm: n })} hint="Negativo = más juntas" />
    </div>
  );
}

type Trim = { mode: "diseno" | "color"; color: string };

/** Cuello o puños del mockup: como viene del diseño, u otro color (con los colores del diseño a mano). */
function TrimPicker({ label, fromDesign, value, onChange, swatches }: { label: string; fromDesign: string; value: Trim; onChange: (t: Trim) => void; swatches: string[] }) {
  return (
    <div className="flex items-end gap-2">
      <div className="w-40">
        <Select label={label} value={value.mode} onChange={(e) => onChange({ ...value, mode: e.target.value as Trim["mode"] })}>
          <option value="diseno">{fromDesign}</option>
          <option value="color">Otro color</option>
        </Select>
      </div>
      {value.mode === "color" && (
        <div className="flex items-center gap-1 pb-1.5">
          <input type="color" value={value.color} onChange={(e) => onChange({ ...value, color: e.target.value.toUpperCase() })} className="h-7 w-10 rounded border border-zinc-300" title="Elegir color" />
          {swatches.map((c) => (
            <button
              key={c}
              type="button"
              title={`Color del diseño ${c}`}
              onClick={() => onChange({ mode: "color", color: c })}
              className={cn("h-6 w-6 rounded border", value.color === c ? "border-zinc-900 ring-2 ring-zinc-900/20" : "border-zinc-300")}
              style={{ backgroundColor: c }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function Num({ label, value, onChange, step = 1, hint }: { label: string; value: number; onChange: (n: number) => void; step?: number; hint?: string }) {
  return (
    <Input
      label={label}
      hint={hint}
      type="number"
      step={step}
      value={Number.isFinite(value) ? value : ""}
      onChange={(e) => onChange(Number(e.target.value))}
    />
  );
}

const PIECE_OPTIONS: { value: PieceKind; label: string }[] = [
  { value: "frente", label: "Frente" },
  { value: "espalda", label: "Espalda" },
  { value: "manga_izq", label: "Manga izquierda" },
  { value: "manga_der", label: "Manga derecha" },
  { value: "pierna_izq", label: "Short: pierna izquierda" },
  { value: "pierna_der", label: "Short: pierna derecha" },
];

const SIDE_OPTIONS: { value: WearerSide; label: string }[] = [
  { value: "izquierda", label: "Izquierda de quien la usa" },
  { value: "derecha", label: "Derecha de quien la usa" },
  { value: "centro", label: "Centrado" },
];

function DesignForm({
  config,
  update,
  onBackground,
  onElementFile,
  onIndicatorFile,
  fonts,
  onFontFile,
  onFontDelete,
  onCollarFile,
  garmentCount,
  template,
  hasLegs,
  hasExtras,
  garmentKind,
  pieceKinds = [],
  collarsOk = true,
  cuffOk = false,
}: {
  config: DesignConfig;
  update: (fn: (c: DesignConfig) => DesignConfig) => void;
  onBackground: (f: File) => void;
  onElementFile: (idx: number, f: File) => void;
  onIndicatorFile: (f: File) => void;
  fonts: FontEntry[];
  onFontFile: (f: File) => Promise<string | null>;
  onFontDelete: (path: string) => Promise<boolean>;
  onCollarFile: (f: File) => void;
  garmentCount: number;
  hasLegs: boolean;
  hasExtras: boolean;
  garmentKind: GarmentKind;
  pieceKinds?: { key: string; label: string }[];
  collarsOk?: boolean;
  cuffOk?: boolean;
  template: { canvas: CanvasInfo; custom: CustomTemplate[]; onUpload: (f: File, name: string) => void; onDelete: (id: string) => void };
}) {
  const fontSelect = (label: string, value: string | undefined, set: (font: string) => void) => (
    <FontSelect label={label} value={value} fonts={fonts} onChange={set} onUpload={async (f) => { const p = await onFontFile(f); if (p) set(p); }} onDelete={async (p) => { if (await onFontDelete(p)) set("Helvetica-Bold"); }} />
  );
  // Elementos recién agregados: mientras no se toque su ubicación, la
  // etiqueta decide dónde va (escudo/marca o duo, en remera o short).
  const [autoEls, setAutoEls] = useState<Set<string>>(new Set());
  const setEl = (i: number, patch: Partial<AnchoredElement>) => {
    const el = config.elements[i];
    const positional = ["pieceKind", "side", "legSide", "fromSideUnits", "fromShoulderTopUnits", "fromBaseUnits", "widthMm"].some((k) => k in patch);
    // Al pasar a una pierna se mide desde el costado delantero (lo que muestra el selector).
    if (patch.pieceKind && isLeg(patch.pieceKind) && !el.legSide && !patch.legSide) patch = { ...patch, legSide: el.side === "centro" ? "centro" : "delantero" };
    if (positional && autoEls.has(el.id)) setAutoEls((s) => { const n = new Set(s); n.delete(el.id); return n; });
    const auto = !positional && patch.label !== undefined && autoEls.has(el.id) ? elementDefaults(patch.label, garmentKind, i) : {};
    update((c) => {
      c.elements[i] = { ...c.elements[i], ...patch, ...auto };
      return c;
    });
  };
  // Sponsor (remera): en el frente, centrado a 7 unidades del hombro.
  const addSponsor = () => {
    const id = crypto.randomUUID();
    update((c) => ({
      ...c,
      elements: [...c.elements, { id, label: "Sponsor", ...elementDefaults("Sponsor", garmentKind, c.elements.length), widthMm: { adulto: 180, nino: 140 }, aspect: 0.4, filePath: null }],
    }));
  };
  const addElement = () => {
    const id = crypto.randomUUID();
    const i = config.elements.length;
    const label = i === 0 ? "Escudo" : "Duo";
    setAutoEls((s) => new Set(s).add(id));
    update((c) => ({
      ...c,
      elements: [...c.elements, { id, label, widthMm: { adulto: i === 0 ? 90 : 60, nino: i === 0 ? 70 : 50 }, ...elementDefaults(label, garmentKind, i), aspect: 1, filePath: null }],
    }));
  };

  // Nombre al frente (opcional): el de adelante si el pedido lo trae distinto,
  // si no el mismo de atrás. Por defecto en el pecho, del lado derecho de quien la usa.
  const addFrontName = () => {
    const id = crypto.randomUUID();
    update((c) => ({
      ...c,
      elements: [
        ...c.elements,
        {
          id,
          label: "Nombre al frente",
          pieceKind: "frente",
          side: "derecha",
          fromSideUnits: 3,
          fromShoulderTopUnits: 2.6,
          widthMm: { adulto: 90, nino: 70 },
          aspect: 0.3,
          filePath: null,
          content: "nombre",
          style: { ...c.name.style },
          textHeightMm: { adulto: 20, nino: 15 },
        },
      ],
    }));
  };

  return (
    <div className="flex flex-col gap-4">
      <Card className="flex flex-col gap-3">
        <h2 className="text-sm font-medium text-zinc-900">Diseño</h2>
        <Select
          label="Tipo de diseño"
          value={config.background.template ? "plantilla" : config.background.mode}
          onChange={(e) => {
            const v = e.target.value;
            if (v === "plantilla") {
              const def = BUILTIN_TEMPLATES.find((t) => t.id === "rayas_verticales") ?? BUILTIN_TEMPLATES[0];
              update((c) => ({
                ...c,
                background: { ...c.background, template: { id: def.id, params: templateDefaults(def), colors: [...def.defaultColors] }, sleeveColor: null, scaling: "proporcional" },
              }));
              return;
            }
            update((c) => ({ ...c, background: { ...c.background, mode: v as "piezas" | "lienzo", pieces: undefined, filePath: null, template: null, sleeveColor: null } }));
          }}
        >
          <option value="piezas">Diseño sobre las piezas de un talle (Corel)</option>
          <option value="lienzo">Fondo continuo (rayas, trama) para recortar (Corel)</option>
          <option value="plantilla">Plantilla del sistema (sin Corel)</option>
        </Select>
        {config.background.template && (
          <TemplateEditor
            spec={config.background.template}
            onChange={(spec) => update((c) => ({ ...c, background: { ...c.background, template: spec } }))}
            canvas={template.canvas}
            custom={template.custom}
            onUpload={template.onUpload}
            onDeleteCustom={template.onDelete}
            sleeveColor={config.background.sleeveColor}
            onSleeveColor={(sc) => update((c) => ({ ...c, background: { ...c.background, sleeveColor: sc } }))}
          />
        )}
        {!config.background.template && (
        <label className="text-xs font-medium text-zinc-500">
          {config.background.mode === "piezas"
            ? "PDF de Corel con las piezas ya diseñadas, a escala real"
            : `PDF del fondo, dibujado sobre el talle ${config.baseSizeLabel}`}
          <input type="file" accept="application/pdf" className="mt-1 block w-full text-sm" onChange={(e) => e.target.files?.[0] && onBackground(e.target.files[0])} />
        </label>
        )}
        {config.background.filePath && config.background.mode === "piezas" && (
          <p className="text-xs text-zinc-500">
            Hecho sobre el talle {config.baseSizeLabel}. Piezas reconocidas: {Object.keys(config.background.pieces ?? {}).map((k) => PIECE_OPTIONS.find((o) => o.value === k)?.label.toLowerCase() ?? k.replace(/^otra:/, "")).join(", ") || "ninguna"}. Cada talle toma el arte de su pieza, escalado en proporción.
          </p>
        )}
        {config.background.filePath && config.background.mode === "lienzo" && (
          <p className="text-xs text-zinc-500">
            Lienzo de {config.background.widthMm.toFixed(0)} × {config.background.heightMm.toFixed(0)} mm. Su borde inferior, al centro, va en la línea de base del frente.
          </p>
        )}
        {!config.background.template && config.background.mode === "piezas" && (
          <Select
            label="Llevar el diseño a cada talle"
            value={config.background.fit ?? "ajustar"}
            onChange={(e) => update((c) => ({ ...c, background: { ...c.background, fit: e.target.value as "ajustar" | "ancho" } }))}
          >
            <option value="ajustar">Ajustar al ancho y al largo de cada pieza (recomendado)</option>
            <option value="ancho">Proporcional por el ancho (no deforma)</option>
          </Select>
        )}
        {!config.background.template && config.background.mode === "piezas" && (
          <p className="text-xs text-zinc-500">
            {(config.background.fit ?? "ajustar") === "ajustar"
              ? "El arte cubre cada pieza entera. Lo que venga dibujado en el diseño (escudo, logos) se estira un poco en los talles extremos: cargalos aparte en «Escudo y elementos» y quedan perfectos."
              : "No deforma nada, pero los talles no crecen igual a lo largo: puede faltar arte abajo en talles chicos o cortarse en los grandes."}
          </p>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Select
            label="Al cambiar de talle"
            value={config.background.scaling}
            onChange={(e) => update((c) => ({ ...c, background: { ...c.background, scaling: e.target.value as "proporcional" | "fijo" } }))}
          >
            <option value="proporcional">Se agranda en proporción</option>
            <option value="fijo">Mantiene el tamaño</option>
          </Select>
          {!config.background.template && <Input
            label="Color de fondo"
            type="color"
            value={config.background.color || "#ffffff"}
            onChange={(e) => update((c) => ({ ...c, background: { ...c.background, color: e.target.value } }))}
          />}
        </div>
      </Card>

      <Card className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-medium text-zinc-900">Escudo y elementos</h2>
          <div className="flex gap-1">
            {garmentKind === "remera" && (
              <Button size="sm" variant="ghost" onClick={addSponsor}>
                + Sponsor
              </Button>
            )}
            {!config.elements.some((e) => e.content === "nombre") && (
              <Button size="sm" variant="ghost" onClick={addFrontName}>
                + Nombre al frente
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={addElement}>
              + Agregar elemento
            </Button>
          </div>
        </div>
        {config.elements.map((el, i) => (
          <div key={el.id} className="flex flex-col gap-2 rounded-md border border-zinc-200 p-3">
            <div className="grid grid-cols-2 gap-2">
              <Input label="Nombre" value={el.label} onChange={(e) => setEl(i, { label: e.target.value })} />
              <Select
                label="Qué va"
                value={el.content ?? "arte"}
                onChange={(e) => {
                  const content = e.target.value as "arte" | "nombre";
                  setEl(i, content === "nombre"
                    ? { content, label: el.label || "Nombre adelante", style: el.style ?? { ...config.name.style }, textHeightMm: el.textHeightMm ?? { nino: 16, adulto: 22 } }
                    : { content });
                }}
              >
                <option value="arte">Arte (PDF)</option>
                <option value="nombre">Nombre adelante</option>
              </Select>
              <Select label="Pieza" value={el.pieceKind} onChange={(e) => setEl(i, { pieceKind: e.target.value as PieceKind })}>
                {PIECE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </Select>
            </div>
            {isLeg(el.pieceKind) ? (
              <>
                <Select label="Medido desde" value={el.legSide ?? "delantero"} onChange={(e) => setEl(i, { legSide: e.target.value as "delantero" | "trasero" | "centro", side: e.target.value === "centro" ? "centro" : el.side === "centro" ? "derecha" : el.side })}>
                  <option value="delantero">Costado delantero (cintura más baja)</option>
                  <option value="trasero">Costado trasero (cintura más alta)</option>
                  <option value="centro">Al medio</option>
                </Select>
                <p className="text-xs text-zinc-500">La parte más baja de la cintura es el delantero: si queda a la izquierda de la pieza, es la pierna izquierda. Grilla de 10 × 10: 1 unidad = 1/10 del ancho y 1/10 del alto. Los números dan el centro del elemento.</p>
              </>
            ) : (
              <Select label="Lado" value={el.side} onChange={(e) => setEl(i, { side: e.target.value as WearerSide })}>
                {SIDE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </Select>
            )}
            <div className="grid grid-cols-2 gap-2">
              {(isLeg(el.pieceKind) ? (el.legSide ?? "delantero") !== "centro" : el.side !== "centro") && (
                <Num label={isLeg(el.pieceKind) ? "Unidades desde el costado (1/10 del ancho)" : "Unidades desde el costado"} step={0.1} value={el.fromSideUnits} onChange={(n) => setEl(i, { fromSideUnits: n })} />
              )}
              {isLeg(el.pieceKind) ? (
                <Num label="Unidades desde la base (1/10 del alto)" step={0.1} value={el.fromBaseUnits ?? 10 - el.fromShoulderTopUnits} onChange={(n) => setEl(i, { fromBaseUnits: n })} />
              ) : (
                <Num label="Unidades desde el hombro" step={0.1} value={el.fromShoulderTopUnits} onChange={(n) => setEl(i, { fromShoulderTopUnits: n })} />
              )}
              <Num label={el.content === "nombre" ? "Ancho máximo adulto (mm)" : "Ancho adulto (mm)"} value={el.widthMm.adulto} onChange={(n) => setEl(i, { widthMm: { ...el.widthMm, adulto: n } })} />
              <Num label={el.content === "nombre" ? "Ancho máximo niño (mm)" : "Ancho niño (mm)"} value={el.widthMm.nino} onChange={(n) => setEl(i, { widthMm: { ...el.widthMm, nino: n } })} />
              {el.content === "nombre" && (
                <>
                  <Num label="Alto de la letra adulto (mm)" value={el.textHeightMm?.adulto ?? 22} onChange={(n) => setEl(i, { textHeightMm: { nino: el.textHeightMm?.nino ?? 16, adulto: n } })} />
                  <Num label="Alto de la letra niño (mm)" value={el.textHeightMm?.nino ?? 16} onChange={(n) => setEl(i, { textHeightMm: { adulto: el.textHeightMm?.adulto ?? 22, nino: n } })} />
                  <Select label="Nombres de dos palabras en dos renglones" value={el.twoLines ?? config.name.twoLines ?? "no"} onChange={(e) => setEl(i, { twoLines: e.target.value as "no" | "si_no_entra" | "siempre" })}>
                    <option value="no">No, siempre en un renglón</option>
                    <option value="si_no_entra">Solo si en un renglón se achica</option>
                    <option value="siempre">Siempre (todos los nombres compuestos)</option>
                  </Select>
                  {fontSelect("Fuente", el.style?.font ?? config.name.style.font, (font) => setEl(i, { style: { ...(el.style ?? config.name.style), font } }))}
                  <TextStyleControls style={el.style ?? config.name.style} onChange={(st) => setEl(i, { style: { ...(el.style ?? config.name.style), ...st } })} />
                </>
              )}
            </div>
            {el.content === "nombre" ? (
              <p className="text-xs text-zinc-500">Si el pedido trae «nombre distinto al frente», va ese; si no, el mismo nombre de atrás. Si no entra en el ancho, se achica.</p>
            ) : (
              <label className="text-xs font-medium text-zinc-500">
                PDF del arte {el.filePath ? "(cargado)" : ""}
                <input type="file" accept="application/pdf" className="mt-1 block w-full text-sm" onChange={(e) => e.target.files?.[0] && onElementFile(i, e.target.files[0])} />
              </label>
            )}
            <button className="self-start text-xs text-red-600 hover:underline" onClick={() => update((c) => ({ ...c, elements: c.elements.filter((_, j) => j !== i) }))}>
              Quitar
            </button>
          </div>
        ))}
      </Card>

      <Card className="flex flex-col gap-3">
        <label className="flex items-center gap-2 text-sm font-medium text-zinc-900">
          <input type="checkbox" checked={config.number.enabled} onChange={(e) => update((c) => ({ ...c, number: { ...c.number, enabled: e.target.checked } }))} />
          Número
        </label>
        {config.number.enabled && (
          <div className="grid grid-cols-2 gap-2">
            <Num label="Alto adulto (mm)" value={config.number.heightMm.adulto} onChange={(n) => update((c) => ({ ...c, number: { ...c.number, heightMm: { ...c.number.heightMm, adulto: n } } }))} />
            <Num label="Alto niño (mm)" value={config.number.heightMm.nino} onChange={(n) => update((c) => ({ ...c, number: { ...c.number, heightMm: { ...c.number.heightMm, nino: n } } }))} />
            <Num label="Centro, unidades desde el hombro" step={0.1} value={config.number.fromShoulderTopUnits} onChange={(n) => update((c) => ({ ...c, number: { ...c.number, fromShoulderTopUnits: n } }))} />
            {fontSelect("Fuente del número", config.number.style.font, (font) => update((c) => ({ ...c, number: { ...c.number, style: { ...c.number.style, font } } })))}
            <TextStyleControls style={config.number.style} onChange={(st) => update((c) => ({ ...c, number: { ...c.number, style: { ...c.number.style, ...st } } }))} />
            <label className="flex items-end gap-2 pb-2 text-xs text-zinc-600">
              <input
                type="checkbox"
                checked={config.number.pieceKinds.includes("frente")}
                onChange={(e) =>
                  update((c) => ({
                    ...c,
                    number: {
                      ...c.number,
                      pieceKinds: [...c.number.pieceKinds.filter((k) => k !== "frente"), ...(e.target.checked ? (["frente"] as PieceKind[]) : [])],
                      // Ubicación sugerida al prenderlo: centrado a 5,7 del hombro (taller, dic 2026).
                      ...(e.target.checked && !c.number.pieceKinds.includes("frente") ? { frontSide: "centro" as const, frontFromShoulderTopUnits: 5.7 } : {}),
                    },
                  }))
                }
              />
              También en el frente
            </label>
            {hasLegs && (
              <>
                <Select
                  label="En el short"
                  value={(["pierna_izq", "pierna_der"] as const).filter((k) => config.number.pieceKinds.includes(k)).join(",") || "no"}
                  onChange={(e) =>
                    update((c) => ({
                      ...c,
                      number: {
                        ...c.number,
                        pieceKinds: [...c.number.pieceKinds.filter((k) => !isLeg(k)), ...(e.target.value === "no" ? [] : (e.target.value.split(",") as PieceKind[]))],
                      },
                    }))
                  }
                >
                  <option value="no">Sin número</option>
                  <option value="pierna_izq">Pierna izquierda</option>
                  <option value="pierna_der">Pierna derecha</option>
                  <option value="pierna_izq,pierna_der">Las dos piernas</option>
                </Select>
                <Num label="Alto en el short, adulto (mm)" value={config.number.shortHeightMm?.adulto ?? 100} onChange={(n) => update((c) => ({ ...c, number: { ...c.number, shortHeightMm: { adulto: n, nino: c.number.shortHeightMm?.nino ?? 80 } } }))} />
                <Num label="Alto en el short, niño (mm)" value={config.number.shortHeightMm?.nino ?? 80} onChange={(n) => update((c) => ({ ...c, number: { ...c.number, shortHeightMm: { adulto: c.number.shortHeightMm?.adulto ?? 100, nino: n } } }))} />
                <Select
                  label="Número en el short: costado"
                  value={config.number.shortSide ?? "delantero"}
                  onChange={(e) => update((c) => ({ ...c, number: { ...c.number, shortSide: e.target.value as NonNullable<DesignConfig["number"]["shortSide"]> } }))}
                >
                  <option value="delantero">Costado delantero de cada pierna (cintura más baja)</option>
                  <option value="trasero">Costado trasero de cada pierna (cintura más alta)</option>
                  <option value="izquierda">Borde izquierdo de la pieza</option>
                  <option value="derecha">Borde derecho de la pieza</option>
                  <option value="centro">Al medio</option>
                </Select>
                {(config.number.shortSide ?? "delantero") !== "centro" && (
                  <Num label="Centro, unidades desde el costado (1/10 del ancho)" step={0.1} value={config.number.shortFromSideUnits ?? 2.5} onChange={(n) => update((c) => ({ ...c, number: { ...c.number, shortFromSideUnits: n } }))} />
                )}
                <Num label="Centro, unidades desde la base (1/10 del alto)" step={0.1} value={config.number.shortFromBaseUnits ?? 2.5} onChange={(n) => update((c) => ({ ...c, number: { ...c.number, shortFromBaseUnits: n } }))} />
              </>
            )}
          </div>
        )}
        <label className="flex items-center gap-2 text-sm font-medium text-zinc-900">
          <input type="checkbox" checked={config.name.enabled} onChange={(e) => update((c) => ({ ...c, name: { ...c.name, enabled: e.target.checked } }))} />
          Nombre (arriba en la espalda)
        </label>
        {config.name.enabled && (
          <div className="grid grid-cols-2 gap-2">
            <Num label="Alto (mm)" value={config.name.heightMm} onChange={(n) => update((c) => ({ ...c, name: { ...c.name, heightMm: n } }))} hint="Si no entra, se achica en proporción" />
            <Num label="Centro, unidades desde el hombro" step={0.1} value={config.name.fromShoulderTopUnits} onChange={(n) => update((c) => ({ ...c, name: { ...c.name, fromShoulderTopUnits: n } }))} />
            <Select
              label="Nombres de dos palabras en dos renglones"
              value={config.name.twoLines ?? "no"}
              onChange={(e) => update((c) => ({ ...c, name: { ...c.name, twoLines: e.target.value as "no" | "si_no_entra" | "siempre" } }))}
            >
              <option value="no">No, siempre en un renglón</option>
              <option value="si_no_entra">Solo si en un renglón se achica</option>
              <option value="siempre">Siempre (todos los nombres compuestos)</option>
            </Select>
            {fontSelect("Fuente del nombre", config.name.style.font, (font) => update((c) => ({ ...c, name: { ...c.name, style: { ...c.name.style, font } } })))}
            <TextStyleControls style={config.name.style} onChange={(st) => update((c) => ({ ...c, name: { ...c.name, style: { ...c.name.style, ...st } } }))} />
          </div>
        )}
        <label className="flex items-center gap-2 text-sm font-medium text-zinc-900">
          <input type="checkbox" checked={config.sizeTag.enabled} onChange={(e) => update((c) => ({ ...c, sizeTag: { ...c.sizeTag, enabled: e.target.checked } }))} />
          Talle en el ruedo de cada pieza (para la costurera)
        </label>
        {config.sizeTag.enabled && (
          <div className="grid grid-cols-2 gap-2 pl-6">
            <p className="col-span-2 text-xs text-zinc-500">
              Frente, espalda y piezas extra: en el rincón de la base, al ras del borde (queda dentro del dobladillo). En la campera, en el rincón del costado de cada mitad.
            </p>
            <div className="col-span-2 flex flex-wrap gap-3 text-sm text-zinc-700">
              {([["frente", "Frente"], ["espalda", "Espalda"], ["manga_izq", "Mangas"], ...(hasLegs ? [["pierna_izq", "Piernas"]] : [])] as [PieceKind, string][]).map(([k, label]) => {
                const kinds: PieceKind[] = k === "manga_izq" ? ["manga_izq", "manga_der"] : k === "pierna_izq" ? ["pierna_izq", "pierna_der"] : [k];
                const on = kinds.every((x) => config.sizeTag.pieceKinds.includes(x));
                return (
                  <label key={k} className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={(e) =>
                        update((c) => ({
                          ...c,
                          sizeTag: {
                            ...c.sizeTag,
                            pieceKinds: e.target.checked ? [...new Set([...c.sizeTag.pieceKinds, ...kinds])] : c.sizeTag.pieceKinds.filter((x) => !kinds.includes(x)),
                          },
                        }))
                      }
                    />
                    {label}
                  </label>
                );
              })}
              {hasExtras && (
                <label className="flex items-center gap-1.5">
                  <input type="checkbox" checked={config.sizeTag.extras !== false} onChange={(e) => update((c) => ({ ...c, sizeTag: { ...c.sizeTag, extras: e.target.checked } }))} />
                  Piezas extra (capucha, cintura, puños…)
                </label>
              )}
            </div>
            <Select
              label="En la manga"
              value={config.sizeTag.sleeveAt ?? "axila"}
              onChange={(e) => update((c) => ({ ...c, sizeTag: { ...c.sizeTag, sleeveAt: e.target.value as "axila" | "puno" } }))}
            >
              <option value="axila">En el punto de la axila</option>
              <option value="puno">En el puño</option>
            </Select>
            <div />
            <Select label="Rincón de la base" value={config.sizeTag.corner} onChange={(e) => update((c) => ({ ...c, sizeTag: { ...c.sizeTag, corner: e.target.value as "derecha" | "izquierda" | "centro" } }))}>
              <option value="derecha">Esquina derecha</option>
              <option value="izquierda">Esquina izquierda</option>
              <option value="centro">Al centro</option>
            </Select>
            <Num label="Distancia a la línea (mm)" step={0.5} value={config.sizeTag.marginMm} onChange={(n) => update((c) => ({ ...c, sizeTag: { ...c.sizeTag, marginMm: n } }))} hint="1 mm = al ras, sin pisar el contorno" />
            <Num label="Alto (mm)" value={config.sizeTag.heightMm} onChange={(n) => update((c) => ({ ...c, sizeTag: { ...c.sizeTag, heightMm: n } }))} hint="Contra el borde, dentro del ruedo" />
            {fontSelect("Fuente", config.sizeTag.font, (font) => update((c) => ({ ...c, sizeTag: { ...c.sizeTag, font } })))}
          </div>
        )}
      </Card>

      <Card className="flex flex-col gap-3">
        <label className="flex items-center gap-2 text-sm font-medium text-zinc-900">
          <input type="checkbox" checked={config.sizeIndicator.enabled} onChange={(e) => update((c) => ({ ...c, sizeIndicator: { ...c.sizeIndicator, enabled: e.target.checked } }))} />
          Indicador de talle (opcional)
        </label>
        {config.sizeIndicator.enabled && (
          <div className="flex flex-col gap-2">
            <label className="text-xs font-medium text-zinc-500">
              PDF del indicador, sin la letra del talle {config.sizeIndicator.artPath ? "(cargado)" : ""}
              <input type="file" accept="application/pdf" className="mt-1 block w-full text-sm" onChange={(e) => e.target.files?.[0] && onIndicatorFile(e.target.files[0])} />
            </label>
            {(() => {
              const ind = config.sizeIndicator;
              const hasHalves = pieceKinds.some((k) => k.key === "frente_izq" || k.key === "frente_der");
              const options = [
                ...(hasHalves ? [{ key: "frente", label: "Frente (las dos mitades)" }] : []),
                ...pieceKinds,
              ];
              const current = ind.target ?? (hasLegs ? (ind.shortKind ?? "pierna_der") : ind.pieceKind);
              const setInd = (patch: Partial<typeof ind>) => update((c) => ({ ...c, sizeIndicator: { ...c.sizeIndicator, ...patch } }));
              const onLeg = current === "pierna_izq" || current === "pierna_der";
              const posX = ind.posX ?? indicatorDefaultsFor(current).posX ?? { from: "centro" as const, mm: 0 };
              const posY = ind.posY ?? indicatorDefaultsFor(current).posY ?? { from: "abajo" as const, mm: 10 };
              return (
                <div className="grid grid-cols-2 gap-2 rounded-lg bg-zinc-50 p-2">
                  <Select
                    label="Va en"
                    value={current}
                    onChange={(e) => setInd({ ...indicatorDefaultsFor(e.target.value), shortKind: null, allPieces: false })}
                  >
                    {options.map((o) => (
                      <option key={o.key} value={o.key}>
                        {o.label}
                      </option>
                    ))}
                  </Select>
                  <p className="self-end text-xs text-zinc-500">Al elegir la pieza se carga la ubicación sugerida; después se puede cambiar.</p>
                  {onLeg ? (
                    <>
                      <Num label="mm desde el tiro (por la cintura)" value={ind.waistAlongMm ?? 15} onChange={(n) => setInd({ target: current, waistAlongMm: n })} hint="Desde la esquina alta de la cintura; gira con su pendiente" />
                      <Num label="mm debajo de la cintura" value={ind.waistBelowMm ?? 15} onChange={(n) => setInd({ target: current, waistBelowMm: n })} hint="En paralelo a la línea de la cintura" />
                    </>
                  ) : (
                    <>
                      <Select label="Horizontal" value={posX.from} onChange={(e) => setInd({ target: current, posX: { ...posX, from: e.target.value as "izquierda" | "derecha" | "centro" } })}>
                        <option value="izquierda">Desde el borde izquierdo</option>
                        <option value="derecha">Desde el borde derecho</option>
                        <option value="centro">Al centro</option>
                      </Select>
                      {posX.from !== "centro" ? (
                        <Num label="mm desde ese borde" value={posX.mm} onChange={(n) => setInd({ target: current, posX: { ...posX, mm: n } })} />
                      ) : (
                        <div />
                      )}
                      <Select label="Vertical" value={posY.from} onChange={(e) => setInd({ target: current, posY: { ...posY, from: e.target.value as "arriba" | "abajo" } })}>
                        <option value="arriba">Desde arriba</option>
                        <option value="abajo">Desde la base (abajo)</option>
                      </Select>
                      <Num label="mm desde ese borde" value={posY.mm} onChange={(n) => setInd({ target: current, posY: { ...posY, mm: n } })} />
                      <p className="col-span-2 text-xs text-zinc-500">Los mm se miden del borde del indicador a la línea de la pieza (izquierda y derecha como se ve en el dibujo).</p>
                    </>
                  )}
                </div>
              );
            })()}
            <div className="grid grid-cols-2 gap-2">
              <Num label="Ancho (mm)" value={config.sizeIndicator.widthMm} onChange={(n) => update((c) => ({ ...c, sizeIndicator: { ...c.sizeIndicator, widthMm: n } }))} />
              <Num label="Letra: % desde la izquierda" step={1} value={Math.round(config.sizeIndicator.textX * 100)} onChange={(n) => update((c) => ({ ...c, sizeIndicator: { ...c.sizeIndicator, textX: n / 100 } }))} />
              <Num label="Letra: % desde arriba" step={1} value={Math.round(config.sizeIndicator.textY * 100)} onChange={(n) => update((c) => ({ ...c, sizeIndicator: { ...c.sizeIndicator, textY: n / 100 } }))} />
              <Select
                label="Giro de la letra"
                value={String(config.sizeIndicator.textRotation ?? 0)}
                onChange={(e) => update((c) => ({ ...c, sizeIndicator: { ...c.sizeIndicator, textRotation: Number(e.target.value) as TextRotation } }))}
              >
                <option value="0">Horizontal</option>
                <option value="90">Vertical, se lee de arriba abajo</option>
                <option value="270">Vertical, se lee de abajo arriba</option>
                <option value="180">Dada vuelta</option>
              </Select>
              <Select
                label="Alineación"
                value={config.sizeIndicator.textAlign ?? "centro"}
                onChange={(e) => update((c) => ({ ...c, sizeIndicator: { ...c.sizeIndicator, textAlign: e.target.value as TextAlign } }))}
              >
                <option value="centro">Centrada en el punto</option>
                <option value="inicio">Empieza en el punto</option>
                <option value="fin">Termina en el punto</option>
              </Select>
              <label className="flex flex-col gap-1 text-xs font-medium text-zinc-500">
                Color de la letra
                <input type="color" className="h-9 w-full rounded border border-zinc-300" value={config.sizeIndicator.textColor || "#ffffff"} onChange={(e) => update((c) => ({ ...c, sizeIndicator: { ...c.sizeIndicator, textColor: e.target.value } }))} />
              </label>
              {!config.sizeIndicator.artPath && (
                <label className="flex flex-col gap-1 text-xs font-medium text-zinc-500">
                  Color del recuadro (sin PDF)
                  <input type="color" className="h-9 w-full rounded border border-zinc-300" value={config.sizeIndicator.boxColor || "#ffffff"} onChange={(e) => update((c) => ({ ...c, sizeIndicator: { ...c.sizeIndicator, boxColor: e.target.value } }))} />
                </label>
              )}
              <Num label="Alto de la letra (mm)" value={config.sizeIndicator.textHeightMm} onChange={(n) => update((c) => ({ ...c, sizeIndicator: { ...c.sizeIndicator, textHeightMm: n } }))} />
              <Num label="Largo máx. de la letra (mm, 0 = libre)" value={config.sizeIndicator.textMaxWidthMm ?? 0} onChange={(n) => update((c) => ({ ...c, sizeIndicator: { ...c.sizeIndicator, textMaxWidthMm: n } }))} />
              {fontSelect("Fuente de la letra", config.sizeIndicator.font, (font) => update((c) => ({ ...c, sizeIndicator: { ...c.sizeIndicator, font } })))}
            </div>
          </div>
        )}
      </Card>
      {cuffOk && (
        <Card className="flex flex-col gap-3">
          <label className="flex items-center gap-2 text-sm font-medium text-zinc-900">
            <input
              type="checkbox"
              checked={!!config.cuffSim?.enabled}
              onChange={(e) => update((c) => ({ ...c, cuffSim: { heightMm: 40, color: "#000000", ...(c.cuffSim ?? {}), enabled: e.target.checked } }))}
            />
            Simulador de puño
          </label>
          {config.cuffSim?.enabled && (
            <div className="grid grid-cols-2 gap-2">
              <p className="col-span-2 text-xs text-zinc-500">Franja de color en la base de las mangas (en el short, de las piernas), a todo el ancho.</p>
              <Num label="Alto desde la base (mm)" value={config.cuffSim.heightMm} onChange={(n) => update((c) => ({ ...c, cuffSim: { ...c.cuffSim!, heightMm: n } }))} />
              <label className="flex flex-col gap-1 text-xs font-medium text-zinc-500">
                Color
                <div className="flex items-center gap-2">
                  <input type="color" className="h-9 w-14 rounded border border-zinc-300" value={config.cuffSim.color} onChange={(e) => update((c) => ({ ...c, cuffSim: { ...c.cuffSim!, color: e.target.value } }))} />
                  <input
                    className="w-24 rounded-md border border-zinc-300 px-2 py-1.5 text-sm"
                    value={config.cuffSim.color}
                    onChange={(e) => /^#[0-9a-fA-F]{6}$/.test(e.target.value) && update((c) => ({ ...c, cuffSim: { ...c.cuffSim!, color: e.target.value } }))}
                    title="Color en hexadecimal (RGB), ej. #1A2B3C"
                  />
                </div>
              </label>
            </div>
          )}
        </Card>
      )}
      {collarsOk && (
      <Card className="flex flex-col gap-3">
        <label className="flex items-center gap-2 text-sm font-medium text-zinc-900">
          <input type="checkbox" checked={config.collars.enabled} onChange={(e) => update((c) => ({ ...c, collars: { ...c.collars, enabled: e.target.checked } }))} />
          Cuellos sublimados (tiras al final del rollo)
        </label>
        {config.collars.enabled && (
          <div className="flex flex-col gap-2">
            <p className="text-xs text-zinc-500">
              {collarStripCount(garmentCount, config.collars)} tiras de {config.collars.stripHeightMm} mm a lo ancho del rollo
              ({(((collarStripCount(garmentCount, config.collars) * config.collars.stripHeightMm) / 1000)).toFixed(2)} m), sin marcas: la costurera corta a demanda.
            </p>
            <div className="grid grid-cols-2 gap-2">
              <Num label="Alto de la tira (mm)" value={config.collars.stripHeightMm} onChange={(n) => update((c) => ({ ...c, collars: { ...c.collars, stripHeightMm: n } }))} />
              <Num label="Cuellos por tira" value={config.collars.necksPerStrip} onChange={(n) => update((c) => ({ ...c, collars: { ...c.collars, necksPerStrip: n } }))} />
              <Num label="Tiras de más" value={config.collars.extraStrips} onChange={(n) => update((c) => ({ ...c, collars: { ...c.collars, extraStrips: n } }))} hint="Por si hay que rehacer" />
              <Input label="Color (vacío = fondo)" value={config.collars.color ?? ""} placeholder={config.background.color ?? "#FFFFFF"} onChange={(e) => update((c) => ({ ...c, collars: { ...c.collars, color: e.target.value || null } }))} />
              <Num label="Línea divisoria (mm)" step={0.1} value={config.collars.separatorMm} onChange={(n) => update((c) => ({ ...c, collars: { ...c.collars, separatorMm: n } }))} />
              <Input label="Color de la línea" value={config.collars.separatorColor} onChange={(e) => update((c) => ({ ...c, collars: { ...c.collars, separatorColor: e.target.value || "auto" } }))} hint="auto = contrasta" />
            </div>
            <label className="text-xs font-medium text-zinc-500">
              Arte de la tira (opcional, PDF que se repite: rayas, textura) {config.collars.artPath ? "(cargado)" : ""}
              <input type="file" accept="application/pdf" className="mt-1 block w-full text-sm" onChange={(e) => e.target.files?.[0] && onCollarFile(e.target.files[0])} />
            </label>
            {config.collars.artPath && (
              <button type="button" className="self-start text-xs text-red-600 hover:underline" onClick={() => update((c) => ({ ...c, collars: { ...c.collars, artPath: null } }))}>
                Quitar arte (queda el color liso)
              </button>
            )}
          </div>
        )}
      </Card>
      )}
      {pieceKinds.length > 0 && (
        <Card className="flex flex-col gap-2">
          <p className="text-sm font-medium text-zinc-900">Piezas de esta prenda</p>
          <p className="text-xs text-zinc-500">Destildá las que no van en este trabajo (no entran al rollo). «Color liso» imprime la pieza de un color en vez del arte.</p>
          {pieceKinds.map((pk) => {
            const opt = config.pieceOptions?.[pk.key] ?? {};
            const setOpt = (patch: { skip?: boolean; color?: string | null; noSizeIndicator?: boolean }) =>
              update((c) => ({ ...c, pieceOptions: { ...(c.pieceOptions ?? {}), [pk.key]: { ...(c.pieceOptions?.[pk.key] ?? {}), ...patch } } }));
            return (
              <div key={pk.key} className="flex flex-wrap items-center gap-2 text-sm">
                <label className="flex w-40 items-center gap-2">
                  <input type="checkbox" checked={!opt.skip} onChange={(e) => setOpt({ skip: !e.target.checked })} />
                  <span className={opt.skip ? "text-zinc-400 line-through" : "text-zinc-800"}>{pk.label}</span>
                </label>
                {!opt.skip && (
                  <>
                    <select
                      className="rounded-md border border-zinc-300 px-2 py-1 text-xs"
                      value={opt.color ? "color" : "arte"}
                      onChange={(e) => setOpt({ color: e.target.value === "color" ? (opt.color || config.background.color || "#000000") : null })}
                    >
                      <option value="arte">Arte del diseño</option>
                      <option value="color">Color liso</option>
                    </select>
                    {opt.color && (
                      <input type="color" className="h-7 w-12 rounded border border-zinc-300" value={opt.color} onChange={(e) => setOpt({ color: e.target.value })} />
                    )}

                  </>
                )}
              </div>
            );
          })}
        </Card>
      )}
    </div>
  );
}

const UPLOAD = "__subir__";

/** Selector de fuente: Helvetica Bold, las fuentes subidas, o subir una nueva. */
function FontSelect({
  label,
  value,
  fonts,
  onChange,
  onUpload,
  onDelete,
}: {
  label: string;
  value: string | undefined;
  fonts: FontEntry[];
  onChange: (font: string) => void;
  onUpload: (f: File) => void;
  onDelete: (path: string) => void;
}) {
  const inputId = "font-" + useId().replace(/:/g, "");
  const current = value || "Helvetica-Bold";
  const known = current === "Helvetica-Bold" || fonts.some((f) => f.path === current);
  return (
    <div className="flex flex-col">
      <Select
        label={label}
        value={current}
        onChange={(e) => {
          if (e.target.value === UPLOAD) document.getElementById(inputId)?.click();
          else onChange(e.target.value);
        }}
      >
        <option value="Helvetica-Bold">Helvetica Bold</option>
        {fonts.map((f) => (
          <option key={f.path} value={f.path}>
            {f.name}
          </option>
        ))}
        {!known && <option value={current}>(fuente no encontrada)</option>}
        <option value={UPLOAD}>Subir fuente .ttf / .otf…</option>
      </Select>
      <input
        id={inputId}
        type="file"
        accept=".ttf,.otf,font/ttf,font/otf"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) onUpload(f);
          e.target.value = "";
        }}
      />
      {fonts.some((f) => f.path === current) && (
        <button type="button" onClick={() => onDelete(current)} className="mt-0.5 self-start text-[11px] text-red-600 hover:underline">
          Borrar esta fuente
        </button>
      )}
    </div>
  );
}
