"use server";

import { createClient } from "@/lib/supabase/server";
import { GoogleNotConnectedError } from "@/lib/google/drive";
import {
  MANAGED_TABS,
  type CellValue,
  type Column,
  createDatedTab,
  findOrCreatePriceSheet,
  getDriveAndSheets,
  isSheetsApiDisabled,
  writeManagedTab,
  writeTableToSheet,
} from "@/lib/google/sheets";
import { markupRateToPercent, variantBusinessPrice } from "@/lib/parts/pricing";
import {
  workMenuCostPrice,
  workMenuProfit,
  workMenuSellPrice,
} from "@/lib/work-menus/pricing";
import type {
  PartCategory,
  PartsInventory,
  PartsInventoryVariant,
  WorkItemCategory,
  WorkMenuItem,
} from "@/lib/types";

// 金額表/部品マスターの Google スプレッドシート書き出し（アプリ→シートの一方向・ボタン起動）。
// このファイルの処理は **読み取り専用**（DB への insert/update/delete/rpc は一切しない）。
// 業務テーブルはログイン中ユーザーのセッション（RLS 有効の通常クライアント）で読む。

export type RefreshResult =
  | {
      ok: true;
      url: string;
      partsRows: number;
      menuRows: number;
      multiple: boolean;
    }
  | { ok: false; code: ErrorCode; message: string };

export type InventoryResult =
  | {
      ok: true;
      url: string;
      tabTitle: string;
      partsRows: number;
      totalValuation: number;
    }
  | { ok: false; code: ErrorCode; message: string };

type ErrorCode = "not_connected" | "sheets_disabled" | "invalid" | "error";

const SETTINGS_HINT =
  "先に「設定」画面で Google ドライブと連携してください。";

// ── 日時フォーマット（日本時間） ─────────────────────────────────────
function jstDateTime(iso: string | Date): string {
  const d = typeof iso === "string" ? new Date(iso) : iso;
  if (Number.isNaN(d.getTime())) return "";
  // sv-SE ロケールは "YYYY-MM-DD HH:mm" 形式になる。
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

function jstToday(): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

const TAX_LABEL: Record<string, string> = {
  taxable: "課税",
  shaken_non_tax: "車検非課税",
};

// ── カテゴリのパス解決（part_categories の自己参照ツリー） ───────────
type CatNode = { name: string; level: number; parent_id: string | null; sort_order: number };

function buildCatMap(cats: PartCategory[]): Map<string, CatNode> {
  const m = new Map<string, CatNode>();
  for (const c of cats) {
    m.set(c.id, {
      name: c.name,
      level: c.level,
      parent_id: c.parent_id,
      sort_order: c.sort_order,
    });
  }
  return m;
}

// 末端カテゴリ id から 大(1)/中(2)/小(3) の名前を得る。
function catNamesByLevel(
  id: string | null,
  map: Map<string, CatNode>,
): { l1: string; l2: string; l3: string } {
  const byLevel: Record<number, string> = {};
  let cur = id ? map.get(id) : undefined;
  let guard = 0;
  while (cur && guard++ < 5) {
    byLevel[cur.level] = cur.name;
    cur = cur.parent_id ? map.get(cur.parent_id) : undefined;
  }
  return { l1: byLevel[1] ?? "", l2: byLevel[2] ?? "", l3: byLevel[3] ?? "" };
}

// 並び替えキー: [大 sort, 中 sort, 小 sort]。未分類・欠けている階層は末尾へ。
function catSortKey(id: string | null, map: Map<string, CatNode>): number[] {
  const byLevel: Record<number, number> = {};
  let cur = id ? map.get(id) : undefined;
  let guard = 0;
  while (cur && guard++ < 5) {
    byLevel[cur.level] = cur.sort_order;
    cur = cur.parent_id ? map.get(cur.parent_id) : undefined;
  }
  const BIG = 1_000_000;
  return [byLevel[1] ?? BIG, byLevel[2] ?? BIG, byLevel[3] ?? BIG];
}

function compareNumArray(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

// ── Google エラーの共通ハンドリング ─────────────────────────────────
function toErrorResult(e: unknown): { code: ErrorCode; message: string } {
  if (e instanceof GoogleNotConnectedError) {
    return { code: "not_connected", message: SETTINGS_HINT };
  }
  if (isSheetsApiDisabled(e)) {
    return {
      code: "sheets_disabled",
      message:
        "Google スプレッドシート連携（Sheets API）が有効になっていません。少し時間をおくか、管理者にご連絡ください。",
    };
  }
  const msg = e instanceof Error ? e.message : String(e);
  return { code: "error", message: `書き出しに失敗しました: ${msg}` };
}

// ── 部品タブの行データ ───────────────────────────────────────────────
const PART_COLUMNS: Column[] = [
  { header: "カテゴリ(大)", kind: "text" },
  { header: "カテゴリ(中)", kind: "text" },
  { header: "カテゴリ(小)", kind: "text" },
  { header: "部品名", kind: "text" },
  { header: "仕入れ品番", kind: "text" },
  { header: "原価", kind: "yen" },
  { header: "社内品番", kind: "text" },
  { header: "定価", kind: "yen" },
  { header: "掛率(%)", kind: "percent" },
  { header: "業販価格", kind: "yen" },
  { header: "車種", kind: "text" },
  { header: "メーカー", kind: "text" },
  { header: "売り方メモ", kind: "text" },
  { header: "在庫数", kind: "int" },
  { header: "確保数", kind: "int" },
  { header: "在庫を追跡", kind: "text" },
  { header: "発注点", kind: "int" },
  { header: "仕入先", kind: "text" },
  { header: "単位", kind: "text" },
  { header: "明細に出す", kind: "text" },
  { header: "部品メモ", kind: "text" },
  { header: "部品ID", kind: "text", hidden: true },
  { header: "売り方ID", kind: "text", hidden: true },
  { header: "部品の更新日時", kind: "text", hidden: true },
  { header: "売り方の更新日時", kind: "text", hidden: true },
];

async function buildPartRows(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
): Promise<CellValue[][]> {
  const [partsRes, variantsRes, catsRes] = await Promise.all([
    supabase
      .from("parts_inventory")
      .select("*")
      .eq("user_id", userId)
      .is("deleted_at", null),
    supabase
      .from("parts_inventory_variants")
      .select("*")
      .eq("user_id", userId)
      .is("deleted_at", null),
    supabase
      .from("part_categories")
      .select("*")
      .eq("user_id", userId),
  ]);

  const parts = (partsRes.data ?? []) as PartsInventory[];
  const variants = (variantsRes.data ?? []) as PartsInventoryVariant[];
  const catMap = buildCatMap((catsRes.data ?? []) as PartCategory[]);

  const variantsByPart = new Map<string, PartsInventoryVariant[]>();
  for (const v of variants) {
    const arr = variantsByPart.get(v.part_id) ?? [];
    arr.push(v);
    variantsByPart.set(v.part_id, arr);
  }
  for (const arr of variantsByPart.values()) {
    arr.sort(
      (a, b) =>
        a.display_order - b.display_order ||
        a.created_at.localeCompare(b.created_at),
    );
  }

  // 並び: カテゴリ → 部品の display_order → created_at。
  const sortedParts = [...parts].sort((a, b) => {
    const c = compareNumArray(
      catSortKey(a.category_id, catMap),
      catSortKey(b.category_id, catMap),
    );
    if (c !== 0) return c;
    return (
      a.display_order - b.display_order ||
      a.created_at.localeCompare(b.created_at)
    );
  });

  const rows: CellValue[][] = [];
  for (const p of sortedParts) {
    const { l1, l2, l3 } = catNamesByLevel(p.category_id, catMap);
    const vs = variantsByPart.get(p.id) ?? [];
    const trackLabel = p.track_stock ? "する" : "しない";
    const showLabel = p.show_in_detail ? "出す" : "出さない";

    // 売り方が1件も無い有効部品も1行出す（売り方の列は空）。
    const list = vs.length > 0 ? vs : [null];
    for (const v of list) {
      rows.push([
        l1,
        l2,
        l3,
        p.name,
        p.external_code ?? "",
        Number(p.cost_price),
        v?.part_number ?? "",
        v?.list_price ?? null,
        v ? markupRateToPercent(v.markup_rate) : null,
        v ? variantBusinessPrice(v.list_price, v.markup_rate) : null,
        v ? (v.vehicle_tags ?? []).join("、") : "",
        v?.maker ?? "",
        v?.note ?? "",
        Number(p.stock_quantity),
        Number(p.reserved_quantity),
        trackLabel,
        Number(p.reorder_point),
        p.supplier ?? "",
        p.unit ?? "",
        showLabel,
        p.memo ?? "",
        p.id,
        v?.id ?? "",
        jstDateTime(p.updated_at),
        v ? jstDateTime(v.updated_at) : "",
      ]);
    }
  }
  return rows;
}

// ── 作業メニュータブの行データ ───────────────────────────────────────
const MENU_COLUMNS: Column[] = [
  { header: "カテゴリ", kind: "text" },
  { header: "メニュー名", kind: "text" },
  { header: "売値", kind: "yen" },
  { header: "原価", kind: "yen" },
  { header: "粗利", kind: "yen" },
  { header: "掛率(%)", kind: "percent" },
  { header: "税区分", kind: "text" },
  { header: "紐づく部品名", kind: "text" },
  { header: "メニューID", kind: "text", hidden: true },
  { header: "更新日時", kind: "text", hidden: true },
];

async function buildMenuRows(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
): Promise<CellValue[][]> {
  const [menusRes, catsRes, partsRes] = await Promise.all([
    supabase
      .from("work_menu_items")
      .select("*")
      .eq("user_id", userId)
      .is("deleted_at", null)
      .order("display_order", { ascending: true })
      .order("created_at", { ascending: true }),
    supabase
      .from("work_item_categories")
      .select("*")
      .eq("user_id", userId),
    supabase.from("parts_inventory").select("id, name").eq("user_id", userId),
  ]);

  const menus = (menusRes.data ?? []) as WorkMenuItem[];
  const catName = new Map<string, string>();
  for (const c of (catsRes.data ?? []) as WorkItemCategory[]) {
    catName.set(c.id, c.name);
  }
  const partName = new Map<string, string>();
  for (const p of (partsRes.data ?? []) as Pick<PartsInventory, "id" | "name">[]) {
    partName.set(p.id, p.name);
  }

  return menus.map((m) => [
    m.item_category_id ? (catName.get(m.item_category_id) ?? "") : "",
    m.work_name,
    workMenuSellPrice(m),
    workMenuCostPrice(m),
    workMenuProfit(m),
    markupRateToPercent(m.markup_rate),
    TAX_LABEL[m.tax_category] ?? m.tax_category,
    m.linked_part_id ? (partName.get(m.linked_part_id) ?? "") : "",
    m.id,
    jstDateTime(m.updated_at),
  ]);
}

// ── ① スプレッドシートを最新にする ─────────────────────────────────
export async function refreshPriceSheet(): Promise<RefreshResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return { ok: false, code: "error", message: "認証エラー: 再度ログインしてください。" };
  }

  try {
    const { drive, sheets } = await getDriveAndSheets(user.id);
    const { spreadsheetId, url, multiple } = await findOrCreatePriceSheet(
      drive,
      sheets,
    );

    // DB 読み取り（RLS 有効の通常クライアント）。
    const [partRows, menuRows] = await Promise.all([
      buildPartRows(supabase, user.id),
      buildMenuRows(supabase, user.id),
    ]);

    // 「説明」タブ。
    await writeManagedTab(sheets, spreadsheetId, {
      title: MANAGED_TABS.description,
      protect: true,
      headerLines: [
        "HIIRAGI 金額表",
        `最終更新: ${jstDateTime(new Date())}（日本時間）`,
        "",
        "【タブの説明】",
        "・部品 … 部品マスターの一覧。1行＝1つの売り方（車種別の品番・価格）。売り方が無い部品も1行出ます。",
        "・作業メニュー … 作業メニューの売値・原価・粗利・掛率の一覧。",
        "・在庫_YYYY-MM-DD … 「決算在庫を書き出す」で作られる、ある基準日の在庫スナップショット。",
        "",
        "【ご注意】",
        "・「説明」「部品」「作業メニュー」タブはアプリが管理します。手で直しても次回「スプレッドシートを最新にする」で上書きされます。",
        "・「在庫_…」タブと、ご自身で追加したタブは上書きしません。",
        "・金額の表示はアプリ画面と一致します（掛率は％表示、業販価格＝定価×掛率）。",
      ],
    });

    // 「部品」タブ。
    await writeManagedTab(sheets, spreadsheetId, {
      title: MANAGED_TABS.parts,
      columns: PART_COLUMNS,
      rows: partRows,
      freezeHeaderRow: true,
      protect: true,
    });

    // 「作業メニュー」タブ。
    await writeManagedTab(sheets, spreadsheetId, {
      title: MANAGED_TABS.workMenus,
      columns: MENU_COLUMNS,
      rows: menuRows,
      freezeHeaderRow: true,
      protect: true,
    });

    return {
      ok: true,
      url,
      partsRows: partRows.length,
      menuRows: menuRows.length,
      multiple,
    };
  } catch (e) {
    const { code, message } = toErrorResult(e);
    return { ok: false, code, message };
  }
}

// ── ② 決算在庫を書き出す（基準日を選ぶ） ───────────────────────────
const INVENTORY_COLUMNS: Column[] = [
  { header: "カテゴリ", kind: "text" },
  { header: "部品名", kind: "text" },
  { header: "仕入れ品番", kind: "text" },
  { header: "在庫を追跡", kind: "text" },
  { header: "基準日の在庫数", kind: "int" },
  { header: "原価(現在)", kind: "yen" },
  { header: "評価額", kind: "yen" },
  { header: "実地棚卸数", kind: "int" },
  { header: "メモ", kind: "text" },
  { header: "部品ID", kind: "text", hidden: true },
];

export async function exportInventorySheet(
  baseDate: string,
): Promise<InventoryResult> {
  // 入力検証: YYYY-MM-DD 形式、未来日は不可。
  if (!/^\d{4}-\d{2}-\d{2}$/.test(baseDate)) {
    return { ok: false, code: "invalid", message: "基準日の形式が不正です。" };
  }
  if (baseDate > jstToday()) {
    return { ok: false, code: "invalid", message: "未来の日付は選べません。" };
  }
  const boundary = new Date(`${baseDate}T23:59:59+09:00`);
  if (Number.isNaN(boundary.getTime())) {
    return { ok: false, code: "invalid", message: "基準日が不正です。" };
  }
  const boundaryIso = boundary.toISOString();

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return { ok: false, code: "error", message: "認証エラー: 再度ログインしてください。" };
  }

  try {
    const { drive, sheets } = await getDriveAndSheets(user.id);
    const { spreadsheetId, url } = await findOrCreatePriceSheet(drive, sheets);

    // 対象部品: 基準時刻に存在（created_at ≤ 基準時刻）かつ、未削除 or 基準時刻より後に削除。
    const { data: partsData } = await supabase
      .from("parts_inventory")
      .select("*")
      .eq("user_id", user.id)
      .lte("created_at", boundaryIso);
    const parts = ((partsData ?? []) as PartsInventory[]).filter(
      (p) => p.deleted_at === null || p.deleted_at > boundaryIso,
    );

    const { data: catsData } = await supabase
      .from("part_categories")
      .select("*")
      .eq("user_id", user.id);
    const catMap = buildCatMap((catsData ?? []) as PartCategory[]);

    // 基準日の在庫数 = in/out/adjust の符号付き quantity を created_at ≤ 基準時刻で合計。
    // 行数が多い可能性に備えて 1000 件ずつページングする。
    const qtyByPart = new Map<string, number>();
    const PAGE = 1000;
    let from = 0;
    for (;;) {
      const { data, error } = await supabase
        .from("stock_movements")
        .select("part_id, quantity")
        .eq("user_id", user.id)
        .in("movement_type", ["in", "out", "adjust"])
        .lte("created_at", boundaryIso)
        .order("created_at", { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) throw new Error(error.message);
      const chunk = (data ?? []) as { part_id: string; quantity: number }[];
      for (const mv of chunk) {
        qtyByPart.set(
          mv.part_id,
          (qtyByPart.get(mv.part_id) ?? 0) + Number(mv.quantity),
        );
      }
      if (chunk.length < PAGE) break;
      from += PAGE;
    }

    const sortedParts = [...parts].sort((a, b) => {
      const c = compareNumArray(
        catSortKey(a.category_id, catMap),
        catSortKey(b.category_id, catMap),
      );
      if (c !== 0) return c;
      return (
        a.display_order - b.display_order ||
        a.created_at.localeCompare(b.created_at)
      );
    });

    let totalValuation = 0;
    const rows: CellValue[][] = sortedParts.map((p) => {
      const { l1, l2, l3 } = catNamesByLevel(p.category_id, catMap);
      const catPath = [l1, l2, l3].filter(Boolean).join(" / ");
      const qty = qtyByPart.get(p.id) ?? 0;
      const cost = Number(p.cost_price);
      // 評価額は「追跡する」部品のみ。追跡しない部品は空欄（参考値のため）。
      const valuation = p.track_stock ? Math.round(qty * cost) : null;
      if (valuation != null) totalValuation += valuation;
      return [
        catPath,
        p.name,
        p.external_code ?? "",
        p.track_stock ? "する" : "しない",
        qty,
        cost,
        valuation,
        "", // 実地棚卸数（手書き用・空欄）
        "", // メモ（手書き用・空欄）
        p.id,
      ];
    });

    // 最下部に評価額合計（追跡する部品のみ）。
    const footer: CellValue[] = new Array(INVENTORY_COLUMNS.length).fill("");
    footer[1] = "評価額合計（追跡する部品のみ）";
    footer[6] = totalValuation;
    rows.push(footer);

    const tabBase = `在庫_${baseDate}`;
    const { title, sheetId } = await createDatedTab(sheets, spreadsheetId, tabBase);

    await writeTableToSheet(sheets, spreadsheetId, sheetId, title, {
      headerLines: [
        `決算在庫　基準日: ${baseDate} 23:59:59（日本時間）`,
        `書き出し日時: ${jstDateTime(new Date())}（日本時間）`,
        "単価は書き出し時点の原価です。「在庫を追跡」しない部品の在庫数・評価額は参考値です。",
      ],
      columns: INVENTORY_COLUMNS,
      rows,
    });

    return {
      ok: true,
      url,
      tabTitle: title,
      partsRows: sortedParts.length,
      totalValuation,
    };
  } catch (e) {
    const { code, message } = toErrorResult(e);
    return { ok: false, code, message };
  }
}
