import { createClient } from "@/lib/supabase/server";
import { PageHeader } from "../../../components/ui/PageHeader";
import { MoldesManager } from "./MoldesManager";
import { ArticleComponents } from "./ArticleComponents";

export default async function MoldesPage() {
  const supabase = await createClient();
  const [{ data: models }, { data: pieces }, { data: articleTypes }] = await Promise.all([
    supabase.from("pattern_models").select("id, name, neck, base_size_label, article_type_id, active, owner_name").order("name"),
    supabase.from("pattern_pieces").select("*"),
    supabase.from("article_types").select("id, name").order("sort_order", { ascending: true }),
  ]);
  const { data: components } = await supabase
    .from("article_type_components")
    .select("id, article_type_id, name, model_id, copy_number, copy_name, sort_order")
    .order("sort_order", { ascending: true });

  const summary: Record<string, Record<string, string[]>> = {};
  for (const p of pieces ?? []) {
    summary[p.model_id] ??= {};
    (summary[p.model_id][p.size_label] ??= []).push(p.kind === "otra" && p.name ? p.name : p.kind);
  }
  // Nombres de piezas extra ya usados (capucha, puño…): se ofrecen al importar.
  const extraNames = [...new Set((pieces ?? []).filter((p) => p.kind === "otra" && p.name).map((p) => String(p.name)))];
  // Piezas extra ya guardadas de cada modelo: al volver a importar se reconocen por medida.
  const savedExtras: Record<string, { size: string; name: string; widthMm: number; heightMm: number; copies: number }[]> = {};
  for (const p of pieces ?? []) {
    if (p.kind !== "otra" || !p.name) continue;
    (savedExtras[p.model_id] ??= []).push({ size: p.size_label, name: p.name, widthMm: Number(p.width_mm), heightMm: Number(p.height_mm), copies: Number(p.copies) || 1 });
  }

  return (
    <div>
      <PageHeader
        title="Moldería"
        description="Modelos de molde por artículo. La moldería se importa desde Corel (PDF o SVG, a escala real), con uno o todos los talles."
      />
      <MoldesManager models={models ?? []} summary={summary} articleTypes={articleTypes ?? []} extraNames={extraNames} savedExtras={savedExtras} />
      <div className="mt-6">
        <ArticleComponents articleTypes={articleTypes ?? []} models={(models ?? []).map((m) => ({ id: m.id, name: m.name }))} components={components ?? []} />
      </div>
    </div>
  );
}
