"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Card } from "../../../components/ui/Card";
import { Button } from "../../../components/ui/Button";
import { Input, Select } from "../../../components/ui/Input";
import { EmptyState } from "../../../components/ui/EmptyState";
import { importSvg, type ImportedPiece } from "@/lib/produccion/vectorImport";
import { importPdf } from "@/lib/produccion/pdfImport";
import { normalizeSize } from "@/lib/produccion/rules";
import { simplify } from "@/lib/produccion/geometry";
import type { PieceKind, Poly } from "@/lib/produccion/types";
import { createPatternModel, deletePatternModel, renamePatternModel, savePatternPieces } from "../actions";
import { uploadToProduction } from "../upload";

type Model = { id: string; name: string; neck: string | null; base_size_label: string; article_type_id: string | null; active: boolean; owner_name?: string | null };

const KINDS: { value: PieceKind; label: string }[] = [
  { value: "frente", label: "Frente" },
  { value: "espalda", label: "Espalda" },
  { value: "manga_izq", label: "Manga izquierda" },
  { value: "manga_der", label: "Manga derecha" },
  { value: "pierna_izq", label: "Short: pierna izquierda" },
  { value: "frente_izq", label: "Campera: frente izquierdo" },
  { value: "frente_der", label: "Campera: frente derecho" },
  { value: "pierna_der", label: "Short: pierna derecha" },
  { value: "otra", label: "Otra pieza (con nombre) / no usar" },
];

// Piezas extra de camperas, buzos y pantalones. Se ofrecen al nombrar una
// pieza "otra"; también aparecen los nombres que ya se usaron.
const EXTRA_SUGGESTIONS = ["Capucha", "Cuello alto", "Cintura", "Puño", "Bolsillo", "Tapacierre", "Cuello"];

type SavedExtra = { size: string; name: string; widthMm: number; heightMm: number; copies: number };

// Al mostrar: el short con la pierna derecha a la izquierda y la izquierda a
// la derecha (delanteros enfrentados, como se ve armado).
const KIND_ORDER = ["frente", "frente_izq", "frente_der", "espalda", "manga_izq", "manga_der", "pierna_der", "pierna_izq", "otra"];

const pathD = (poly: Poly) => `M${poly.map((p) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" L")} Z`;

export function MoldesManager({
  models,
  summary,
  articleTypes,
  extraNames = [],
  savedExtras = {},
}: {
  models: Model[];
  summary: Record<string, Record<string, string[]>>;
  articleTypes: { id: string; name: string }[];
  extraNames?: string[];
  savedExtras?: Record<string, SavedExtra[]>;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string>(models[0]?.id ?? "");

  const onCreate = (fd: FormData) =>
    startTransition(async () => {
      setError(null);
      try {
        const { id } = await createPatternModel(fd);
        setSelected(id);
        router.refresh();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    });

  return (
    <div className="grid gap-6 lg:grid-cols-[340px_1fr]">
      <div className="flex flex-col gap-4">
        <Card>
          <form action={onCreate} className="flex flex-col gap-3">
            <h2 className="text-sm font-medium text-zinc-900">Nuevo modelo</h2>
            <Input name="name" label="Nombre" placeholder="Remera cuello redondo" required />
            <Select name="article_type_id" label="Tipo de artículo" defaultValue="">
              <option value="">—</option>
              {articleTypes.map((a) => (
                <option key={a.id} value={a.id}>{a.name}</option>
              ))}
            </Select>
            <div className="grid grid-cols-2 gap-2">
              <Select name="neck" label="Cuello" defaultValue="redondo">
                <option value="redondo">Redondo</option>
                <option value="v">V</option>
                <option value="raglan">Raglan</option>
              </Select>
              <Input name="base_size_label" label="Talle base" defaultValue="L" />
            </div>
            <Input name="owner_name" label="Moldería de un cliente (opcional)" placeholder="Vacío = moldería propia" />
            <Button type="submit" disabled={isPending}>Crear modelo</Button>
          </form>
        </Card>

        {models.length ? (
          <Card className="flex flex-col gap-1 p-2">
            {models.map((m) => {
              const sizes = Object.keys(summary[m.id] ?? {});
              return (
                <button
                  key={m.id}
                  onClick={() => setSelected(m.id)}
                  className={`rounded-md px-3 py-2 text-left text-sm ${selected === m.id ? "bg-zinc-900 text-white" : "hover:bg-zinc-100"}`}
                >
                  <div className="font-medium">
                    {m.name}
                    {m.owner_name && <span className={`ml-2 text-xs font-normal ${selected === m.id ? "text-zinc-300" : "text-amber-700"}`}>de {m.owner_name}</span>}
                  </div>
                  <div className={`text-xs ${selected === m.id ? "text-zinc-300" : "text-zinc-500"}`}>
                    {sizes.length ? `${sizes.length} talles` : "Sin piezas"} · base {m.base_size_label}
                  </div>
                </button>
              );
            })}
          </Card>
        ) : (
          <EmptyState message="Todavía no hay modelos de molde." />
        )}
        {error && <p className="text-sm text-red-600">{error}</p>}
      </div>

      {selected && models.find((m) => m.id === selected) && (
        <ModelDetail
          key={selected}
          model={models.find((m) => m.id === selected)!}
          sizes={summary[selected] ?? {}}
          suggestions={[...new Set([...EXTRA_SUGGESTIONS, ...extraNames])]}
          saved={savedExtras[selected] ?? []}
        />
      )}
    </div>
  );
}

type Row = ImportedPiece & { key: number; name?: string | null; copies?: number };

const sameSize = (a: { widthMm: number; heightMm: number }, b: { widthMm: number; heightMm: number }, tol = 0.03) =>
  Math.abs(a.widthMm - b.widthMm) <= tol * Math.max(a.widthMm, b.widthMm) + 1 &&
  Math.abs(a.heightMm - b.heightMm) <= tol * Math.max(a.heightMm, b.heightMm) + 1;

/** Puesto de una pieza extra dentro de su talle (por superficie): sirve para pasar el nombre a los otros talles. */
function extraRank(rows: Row[], r: Row) {
  return rows
    .filter((x) => x.kind === "otra" && (x.sizeLabel ?? "") === (r.sizeLabel ?? ""))
    .sort((a, b) => b.areaMm2 - a.areaMm2)
    .indexOf(r);
}

/** Al importar: las piezas extra que miden igual que una ya guardada toman su nombre y copias. */
function applySavedNames(rows: Row[], saved: SavedExtra[]): Row[] {
  if (!saved.length) return rows;
  return rows.map((r) => {
    if (r.kind !== "otra") return r;
    const sameTalle = saved.filter((x) => x.size.toUpperCase() === (r.sizeLabel ?? "").toUpperCase());
    const hit = sameTalle.find((x) => sameSize(x, r)) ?? saved.find((x) => sameSize(x, r, 0.02));
    return hit ? { ...r, name: hit.name, copies: hit.copies } : r;
  });
}

function ModelDetail({ model, sizes, suggestions, saved }: { model: Model; sizes: Record<string, string[]>; suggestions: string[]; saved: SavedExtra[] }) {
  const router = useRouter();
  const [file, setFile] = useState<File | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [fallbackSize, setFallbackSize] = useState("");
  const [notes, setNotes] = useState<string[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const onFile = async (f: File) => {
    setError(null);
    setStatus(null);
    setFile(f);
    try {
      const isPdf = f.name.toLowerCase().endsWith(".pdf") || f.type === "application/pdf";
      const res = isPdf ? await importPdf(new Uint8Array(await f.arrayBuffer())) : importSvg(await f.text());
      setRows(applySavedNames(res.pieces.map((p, i) => ({ ...p, key: i })), saved));
      // ¿Subieron un DISEÑO acá? Un solo juego de piezas, sin talles escritos
      // y con arte encima (formas ignoradas). El diseño va en el pedido.
      const sized = res.pieces.filter((p) => p.sizeLabel).length;
      const ignoredArt = res.notes.some((n) => /ignoraron/i.test(n));
      const designHint =
        res.pieces.length > 0 && res.pieces.length <= 6 && sized === 0 && ignoredArt
          ? [
              "Esto parece un DISEÑO (un solo talle con arte encima), no una moldería. El diseño se sube en el pedido o trabajo libre, sección «Diseño». Acá va el molde: solo las líneas de las piezas, con el talle escrito debajo de cada grupo.",
            ]
          : [];
      setNotes([...designHint, ...res.notes]);
      if (!res.pieces.length) setError("No se encontraron piezas cerradas en el archivo.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  // Grupos por talle (las piezas sin talle van juntas y usan el talle que se escriba).
  const groups = (() => {
    const m = new Map<string, Row[]>();
    for (const r of rows) {
      const k = r.sizeLabel ?? "";
      (m.get(k) ?? m.set(k, []).get(k)!).push(r);
    }
    const order = (k: string) => {
      if (!k) return 1000;
      const n = Number(k);
      if (Number.isFinite(n)) return n;
      const i = ["XXS", "XS", "S", "M", "L", "XL", "XXL", "XXXL", "XXXXL"].indexOf(normalizeSize(k));
      return i >= 0 ? 100 + i : 500;
    };
    return [...m.entries()].sort((a, b) => order(a[0]) - order(b[0]));
  })();

  const setRow = (key: number, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  // Nombre o copias de una pieza extra: se pasa a la pieza del mismo puesto en
  // los otros talles que todavía no tienen nombre (o tenían el mismo).
  const setExtra = (key: number, patch: { name?: string; copies?: number }) =>
    setRows((rs) => {
      const r = rs.find((x) => x.key === key);
      if (!r) return rs;
      const rank = extraRank(rs, r);
      return rs.map((x) => {
        if (x.key === key) return { ...x, ...patch };
        if (x.kind !== "otra" || (x.sizeLabel ?? "") === (r.sizeLabel ?? "") || extraRank(rs, x) !== rank) return x;
        if (patch.name !== undefined && x.name && x.name !== r.name) return x;
        return { ...x, ...patch };
      });
    });
  const renameGroup = (from: string, to: string) =>
    setRows((rs) => rs.map((r) => ((r.sizeLabel ?? "") === from ? { ...r, sizeLabel: to.trim().toUpperCase() || null } : r)));

  const onSave = () =>
    startTransition(async () => {
      setError(null);
      try {
        // Las piezas "otra" se guardan solo si tienen nombre (capucha, puño…).
        const use = rows
          .filter((r) => r.kind !== "otra" || !!r.name?.trim())
          .map((r) => ({ ...r, name: r.kind === "otra" ? r.name!.trim() : null, sizeLabel: r.sizeLabel ?? (fallbackSize.trim().toUpperCase() || null) }));
        if (use.some((r) => !r.sizeLabel)) throw new Error("Hay piezas sin talle: escribilo en su grupo.");
        const bySize = new Map<string, Row[]>();
        for (const r of use) (bySize.get(r.sizeLabel!) ?? bySize.set(r.sizeLabel!, []).get(r.sizeLabel!)!).push(r);
        for (const [size, list] of bySize) {
          const kinds = list.map((p) => (p.kind === "otra" ? `otra:${p.name!.toLowerCase()}` : p.kind));
          const dup = kinds.find((k, i) => kinds.indexOf(k) !== i);
          if (dup) {
            throw new Error(
              dup.startsWith("otra:")
                ? `En el talle ${size} hay dos piezas «${dup.slice(5)}». Si son iguales (dos puños), nombrá una sola y poné 2 copias; a la otra dejala sin nombre.`
                : `En el talle ${size} hay dos piezas con el mismo tipo.`
            );
          }
        }
        const ext = file?.name.toLowerCase().endsWith(".pdf") ? "pdf" : "svg";
        const sourcePath = file ? await uploadToProduction(`moldes/${model.id}`, file, ext) : null;
        // Contornos simplificados a 0,1 mm: las líneas punteadas o muy curvas
        // traen miles de puntos y el envío se pasa del límite del servidor.
        const payload = use.map((p) => ({
          sizeLabel: p.sizeLabel!,
          kind: p.kind,
          name: p.name,
          copies: p.kind === "otra" ? Math.max(1, Math.min(10, Math.round(p.copies ?? 1))) : 1,
          outline: simplify(p.outline, 0.1).map((q) => [Math.round(q.x * 100) / 100, Math.round(q.y * 100) / 100] as [number, number]),
          widthMm: p.widthMm,
          heightMm: p.heightMm,
          sourceFilePath: sourcePath,
        }));
        const kb = JSON.stringify(payload).length / 1024;
        if (kb > 3500) throw new Error(`La moldería es demasiado pesada para guardarla de una vez (${Math.round(kb)} KB). Importá menos talles por archivo.`);
        const res = await savePatternPieces(model.id, payload);
        if (!res.ok) throw new Error(res.error);
        setStatus(`Guardados ${bySize.size} talles (${use.length} piezas).`);
        setRows([]);
        setFile(null);
        router.refresh();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    });

  const sortedSizes = Object.entries(sizes);

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-medium text-zinc-900">{model.name}</h2>
            <button
              className="text-xs text-zinc-500 hover:text-zinc-900 hover:underline"
              onClick={() => {
                const name = prompt("Nuevo nombre de la moldería", model.name);
                if (!name || name.trim() === model.name) return;
                startTransition(async () => {
                  const r = await renamePatternModel(model.id, name);
                  if (!r.ok) alert(r.error);
                  router.refresh();
                });
              }}
            >
              Cambiar nombre
            </button>
          </div>
          <button
            className="text-xs text-red-600 hover:underline"
            onClick={() =>
              confirm("¿Borrar el modelo y todas sus piezas?") &&
              startTransition(async () => {
                await deletePatternModel(model.id);
                router.refresh();
              })
            }
          >
            Borrar modelo
          </button>
        </div>
        {sortedSizes.length ? (
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-zinc-200 text-zinc-500">
                <th className="py-2 font-medium">Talle</th>
                <th className="py-2 font-medium">Piezas</th>
              </tr>
            </thead>
            <tbody>
              {sortedSizes.map(([s, kinds]) => (
                <tr key={s} className="border-b border-zinc-100 last:border-0">
                  <td className="py-2 font-medium">{s}</td>
                  <td className="py-2 text-zinc-600">{kinds.join(", ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="text-sm text-zinc-500">Todavía no hay talles cargados.</p>
        )}
      </Card>

      <Card className="flex flex-col gap-3">
        <h2 className="text-sm font-medium text-zinc-900">Importar moldería</h2>
        <p className="text-xs text-zinc-500">
          Exportá desde Corel a PDF o SVG, a escala real (1:1). Puede ser un archivo con un talle o con todos: si debajo de cada grupo de piezas está escrito el talle, se asignan solos. Revisá talles y tipos antes de guardar.
        </p>
        <div className="grid grid-cols-2 gap-3">
          <label className="text-xs font-medium text-zinc-500">
            Archivo PDF o SVG
            <input type="file" accept=".pdf,.svg,application/pdf,image/svg+xml" className="mt-2 block w-full text-sm" onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])} />
          </label>
          {groups.some(([k]) => !k) && (
            <Input label="Talle de las piezas sin talle" value={fallbackSize} onChange={(e) => setFallbackSize(e.target.value)} placeholder="L, 10, XXL…" />
          )}
        </div>
        <datalist id="piezas-extra">
          {suggestions.map((n) => (
            <option key={n} value={n} />
          ))}
        </datalist>
        {rows.some((r) => r.kind === "otra") && (
          <p className="text-xs text-zinc-500">
            Piezas «otra»: poné el nombre (Capucha, Puño, Cintura…) y cuántas se cortan por prenda. Al nombrar una, el mismo nombre pasa a esa pieza en los otros talles. Sin nombre no se guarda. La próxima vez que importes este modelo, las que midan igual se reconocen solas.
          </p>
        )}
        {notes.map((n) => (
          <p key={n} className="text-xs text-amber-700">{n}</p>
        ))}
        {groups.map(([size, list]) => (
          <div key={size || "sin-talle"} className="flex flex-col gap-2 rounded-md border border-zinc-200 p-3">
            <div className="flex items-center gap-2">
              <span className="text-xs text-zinc-500">Talle</span>
              <input
                className="w-24 rounded-md border border-zinc-300 px-2 py-1 text-sm font-medium"
                defaultValue={size}
                placeholder={fallbackSize || "?"}
                onBlur={(e) => e.target.value.trim().toUpperCase() !== size && renameGroup(size, e.target.value)}
              />
              <span className="text-xs text-zinc-500">{list.length} piezas</span>
            </div>
            <div className="flex flex-wrap gap-3">
              {[...list].sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind)).map((p) => (
                <div key={p.key} className="flex flex-col items-center gap-1">
                  <svg viewBox={`-10 -10 ${p.widthMm + 20} ${p.heightMm + 20}`} height={90}>
                    <path d={pathD(p.outline)} fill="#f4f4f5" stroke="#111" strokeWidth={3} />
                  </svg>
                  <span className="text-[11px] text-zinc-500">
                    {p.widthMm.toFixed(1)} × {p.heightMm.toFixed(1)} mm
                  </span>
                  <select
                    className="rounded-md border border-zinc-300 px-2 py-1 text-xs"
                    value={p.kind}
                    onChange={(e) => setRow(p.key, { kind: e.target.value as PieceKind })}
                  >
                    {KINDS.map((k) => (
                      <option key={k.value} value={k.value}>{k.label}</option>
                    ))}
                  </select>
                  {p.kind === "otra" && (
                    <div className="flex items-center gap-1">
                      <input
                        list="piezas-extra"
                        className="w-28 rounded-md border border-zinc-300 px-2 py-1 text-xs"
                        placeholder="Nombre (o no usar)"
                        value={p.name ?? ""}
                        onChange={(e) => setExtra(p.key, { name: e.target.value })}
                      />
                      <input
                        type="number"
                        min={1}
                        max={10}
                        title="Cuántas se cortan por prenda"
                        className="w-12 rounded-md border border-zinc-300 px-1 py-1 text-xs"
                        value={p.copies ?? 1}
                        onChange={(e) => setExtra(p.key, { copies: Number(e.target.value) || 1 })}
                      />
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        ))}
        {status && <p className="text-sm text-green-700">{status}</p>}
        {error && <p className="text-sm text-red-600">{error}</p>}
        <Button onClick={onSave} disabled={isPending || !rows.length} className="self-start">
          Guardar moldería
        </Button>
      </Card>
    </div>
  );
}
