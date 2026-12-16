import { NextResponse } from "next/server";
import ExcelJS from "exceljs";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

/**
 * Listado de prendas del pedido en Excel:
 * Artículo, Talle, Cantidad, Número, Nombre atrás, Nombre adelante.
 * Nombre adelante: el que cargó el cliente; si el artículo no lleva nombre
 * distinto adelante, el mismo de atrás (va igual en los dos lados).
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "No autenticado" }, { status: 401 });

  const [{ data: order }, { data: items }, { data: requirements }, { data: sizes }] = await Promise.all([
    supabase.from("orders").select("id, order_number, team_or_group_name, contact_name").eq("id", id).single(),
    supabase.from("order_items").select("*").eq("order_id", id),
    supabase.from("order_article_requirements").select("*").eq("order_id", id).order("sort_order", { ascending: true }),
    supabase.from("sizes").select("id, label, sort_order"),
  ]);
  if (!order) return NextResponse.json({ error: "Pedido no encontrado" }, { status: 404 });

  const reqs = requirements ?? [];
  const reqIndex = new Map(reqs.map((r, i) => [r.id as string, i]));
  const reqById = new Map(reqs.map((r) => [r.id as string, r]));
  const sizeLabel = (it: { size_label: string | null; size_id: string | null }) =>
    it.size_label ?? (sizes ?? []).find((s) => s.id === it.size_id)?.label ?? "";
  const sizeOrder = (label: string) => {
    const s = (sizes ?? []).find((x) => x.label === label);
    if (s) return Number(s.sort_order) || 0;
    const n = Number(label);
    return Number.isFinite(n) ? n : 1000;
  };

  const rows = (items ?? [])
    .map((it) => {
      const req = it.requirement_id ? reqById.get(it.requirement_id) : null;
      const back = (it.individual_name ?? "").trim();
      const front = (it.front_name ?? "").trim() || (req?.requires_front_name ? "" : back);
      return {
        reqOrder: it.requirement_id ? (reqIndex.get(it.requirement_id) ?? 999) : 999,
        articulo: req?.description ?? "Otras prendas",
        talle: sizeLabel(it),
        cantidad: Number(it.quantity) || 0,
        numero: it.individual_number ?? "",
        nombreAtras: back,
        nombreAdelante: front,
      };
    })
    .sort(
      (a, b) =>
        a.reqOrder - b.reqOrder ||
        sizeOrder(a.talle) - sizeOrder(b.talle) ||
        a.talle.localeCompare(b.talle) ||
        String(a.numero).localeCompare(String(b.numero), "es", { numeric: true })
    );

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Prendas");
  ws.columns = [
    { header: "Artículo", key: "articulo", width: 32 },
    { header: "Talle", key: "talle", width: 10 },
    { header: "Cantidad", key: "cantidad", width: 10 },
    { header: "Número", key: "numero", width: 10 },
    { header: "Nombre atrás", key: "nombreAtras", width: 24 },
    { header: "Nombre adelante", key: "nombreAdelante", width: 24 },
  ];
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: "frozen", ySplit: 1 }];
  for (const r of rows) ws.addRow(r);
  const total = rows.reduce((s, r) => s + r.cantidad, 0);
  const tr = ws.addRow({ articulo: "Total", cantidad: total });
  tr.font = { bold: true };
  ws.autoFilter = { from: "A1", to: "F1" };

  const buf = await wb.xlsx.writeBuffer();
  const name = `${order.order_number}${order.team_or_group_name ? " - " + order.team_or_group_name : ""}`.replace(/[\\/:*?"<>|]+/g, " ").trim();
  return new NextResponse(Buffer.from(buf as ArrayBuffer), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="prendas.xlsx"; filename*=UTF-8''${encodeURIComponent(name + ".xlsx")}`,
    },
  });
}
