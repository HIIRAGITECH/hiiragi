import "server-only";

import type { ColKind } from "@/lib/google/sheets";
import { markupRateToPercent, markupPercentToRate, variantBusinessPrice } from "@/lib/parts/pricing";
import {
  workMenuCostPrice,
  workMenuProfit,
  workMenuSellPrice,
} from "@/lib/work-menus/pricing";
import {
  TAX_LABEL_BY_VALUE,
  TAX_VALUE_BY_LABEL,
  TRACK_TRUE,
  TRACK_FALSE,
  boolToLabel,
  cleanText,
  labelToBool,
  normCode,
  parseSheetNumber,
  parseVehicleTags,
  sameStringArray,
} from "@/lib/parts/sheet-normalize";
import type {
  PartCategory,
  PartsInventory,
  PartsInventoryVariant,
  TaxCategory,
  WorkCategory,
  WorkItemCategory,
  WorkMenuItem,
} from "@/lib/types";
import type {
  DiffField,
  ImportPlan,
  NewItem,
  SetMap,
  UpdateItem,
} from "@/lib/google/sheet-import-types";

// ============================================================
// Googleスプレッドシート「部品 / 作業メニュー」タブの列スキーマと、
// DB⇔シート⇔控え の正規化（canonical）・3者比較の中核（server-only）。
// 書き出し（sheet-export-actions）と取り込み（sheet-import-actions）の両方が使う。
// ============================================================

export const SHOW_TRUE = "出す";
export const SHOW_FALSE = "出さない";
export const CAT_SEP = " › ";
export const TRACK_LABELS = { t: TRACK_TRUE, f: TRACK_FALSE };
export const SHOW_LABELS = { t: SHOW_TRUE, f: SHOW_FALSE };

export type DropdownKey =
  | "partCatBig"
  | "partCatMid"
  | "partCatSmall"
  | "workCat"
  | "track"
  | "show"
  | "tax";

export type FieldScope = "part" | "variant" | "menu";
export type SheetCol = {
  header: string;
  kind: ColKind;
  hidden?: boolean;
  protected?: boolean; // 警告のみ保護（隠しID・計算列）
  dropdown?: DropdownKey;
  // この列が編集する canonical フィールド（DB列名）。無い＝計算/ID/表示専用。
  field?: { scope: FieldScope; key: string; label: string };
  id?: "partId" | "variantId" | "menuId";
};

// ── 部品タブ列スキーマ（カテゴリは 大/中/小 の3列。大だけで並べ替え・絞り込みしたい要望に対応）──
//   3列の組み合わせから category_id を解決する（連動プルダウンはシート標準機能では不可のため取り込み時に検証）。
export const PART_COLS: SheetCol[] = [
  { header: "カテゴリ(大)", kind: "text", dropdown: "partCatBig" },
  { header: "カテゴリ(中)", kind: "text", dropdown: "partCatMid" },
  { header: "カテゴリ(小)", kind: "text", dropdown: "partCatSmall" },
  { header: "部品名", kind: "text", field: { scope: "part", key: "name", label: "部品名" } },
  { header: "仕入れ品番", kind: "text", field: { scope: "part", key: "external_code", label: "仕入れ品番" } },
  { header: "原価", kind: "yen", field: { scope: "part", key: "cost_price", label: "原価" } },
  { header: "社内品番", kind: "text", field: { scope: "variant", key: "part_number", label: "社内品番" } },
  { header: "定価", kind: "yen", field: { scope: "variant", key: "list_price", label: "定価" } },
  { header: "掛率(%)", kind: "percent", field: { scope: "variant", key: "markup_rate", label: "掛率" } },
  { header: "業販価格", kind: "yen", protected: true },
  { header: "車種", kind: "text", field: { scope: "variant", key: "vehicle_tags", label: "車種" } },
  { header: "メーカー", kind: "text", field: { scope: "variant", key: "maker", label: "メーカー" } },
  { header: "売り方メモ", kind: "text", field: { scope: "variant", key: "note", label: "売り方メモ" } },
  { header: "在庫数", kind: "int", protected: true },
  { header: "確保数", kind: "int", protected: true },
  { header: "在庫を追跡", kind: "text", dropdown: "track", field: { scope: "part", key: "track_stock", label: "在庫を追跡" } },
  { header: "発注点", kind: "int", field: { scope: "part", key: "reorder_point", label: "発注点" } },
  { header: "仕入先", kind: "text", field: { scope: "part", key: "supplier", label: "仕入先" } },
  { header: "単位", kind: "text", field: { scope: "part", key: "unit", label: "単位" } },
  { header: "明細に出す", kind: "text", dropdown: "show", field: { scope: "part", key: "show_in_detail", label: "明細に出す" } },
  { header: "部品メモ", kind: "text", field: { scope: "part", key: "memo", label: "部品メモ" } },
  { header: "部品ID", kind: "text", hidden: true, protected: true, id: "partId" },
  { header: "売り方ID", kind: "text", hidden: true, protected: true, id: "variantId" },
  { header: "部品の更新日時", kind: "text", hidden: true, protected: true },
  { header: "売り方の更新日時", kind: "text", hidden: true, protected: true },
];

// ── 作業メニュータブ列スキーマ ──
// 紐づく部品名は現行アプリの編集画面で変更できない（updateWorkMenu が linked_part_id を常に null 化）。
// よって取り込み対象にせず、表示専用＝警告のみ保護にする（DECISIONS 2026-11-28 第2段の注記参照）。
export const MENU_COLS: SheetCol[] = [
  { header: "カテゴリ", kind: "text", dropdown: "workCat", field: { scope: "menu", key: "item_category_id", label: "カテゴリ" } },
  { header: "メニュー名", kind: "text", field: { scope: "menu", key: "work_name", label: "メニュー名" } },
  { header: "売値", kind: "yen", field: { scope: "menu", key: "default_unit_price", label: "売値" } },
  { header: "原価", kind: "yen", field: { scope: "menu", key: "labor_cost_price", label: "原価" } },
  { header: "粗利", kind: "yen", protected: true },
  { header: "掛率(%)", kind: "percent", field: { scope: "menu", key: "markup_rate", label: "掛率" } },
  { header: "税区分", kind: "text", dropdown: "tax", field: { scope: "menu", key: "tax_category", label: "税区分" } },
  { header: "紐づく部品名", kind: "text", protected: true },
  { header: "メニューID", kind: "text", hidden: true, protected: true, id: "menuId" },
  { header: "更新日時", kind: "text", hidden: true, protected: true },
];

// ============================================================
// カテゴリ索引（part_categories ＝ 最大3階層の自己参照ツリー）
// ============================================================
export type CatIndex = {
  pathById: Map<string, string>; // id → "大 › 中 › 小"
  idByPath: Map<string, string>; // 正規化パス → id
  allPaths: string[]; // ドロップダウン用（全ノードの全パス・ソート済み）
  // 階層別の名前（3列プルダウン用。重複名は1つにまとめ・ソート済み）。
  bigNames: string[]; // level 1
  midNames: string[]; // level 2
  smallNames: string[]; // level 3
  // id → 大/中/小 名（書き出し用）。
  namesById: Map<string, { l1: string; l2: string; l3: string }>;
};

function normPath(path: string): string {
  return path
    .split(/[›>\/]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .join(CAT_SEP);
}

export function buildCatIndex(cats: PartCategory[]): CatIndex {
  const byId = new Map<string, PartCategory>();
  for (const c of cats) byId.set(c.id, c);
  const pathById = new Map<string, string>();
  const namesById = new Map<string, { l1: string; l2: string; l3: string }>();
  for (const c of cats) {
    const names: string[] = [];
    const byLevel: Record<number, string> = {};
    let cur: PartCategory | undefined = c;
    let guard = 0;
    while (cur && guard++ < 5) {
      names.unshift(cur.name);
      byLevel[cur.level] = cur.name;
      cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
    }
    pathById.set(c.id, names.join(CAT_SEP));
    namesById.set(c.id, { l1: byLevel[1] ?? "", l2: byLevel[2] ?? "", l3: byLevel[3] ?? "" });
  }
  const idByPath = new Map<string, string>();
  for (const [id, path] of pathById) idByPath.set(normPath(path), id);
  const allPaths = [...pathById.values()].sort((a, b) => a.localeCompare(b, "ja"));

  const dedupSort = (level: number) =>
    [...new Set(cats.filter((c) => c.level === level).map((c) => c.name))].sort((a, b) =>
      a.localeCompare(b, "ja"),
    );

  return {
    pathById,
    idByPath,
    allPaths,
    bigNames: dedupSort(1),
    midNames: dedupSort(2),
    smallNames: dedupSort(3),
    namesById,
  };
}

// 大/中/小 の名前の組み合わせから category_id を解決する。
//   3列とも空 → カテゴリなし(null)。上が空で下だけ → エラー。存在しない組み合わせ → エラー。
export function resolvePartCategoryCols(
  big: string | null,
  mid: string | null,
  small: string | null,
  idx: CatIndex,
): { ok: true; id: string | null } | { ok: false; message: string } {
  const b = cleanText(big);
  const m = cleanText(mid);
  const s = cleanText(small);
  if (!b && !m && !s) return { ok: true, id: null };
  if (!b && (m || s)) return { ok: false, message: "カテゴリの「大」が空です（下の階層だけ入力されています）。" };
  if (b && !m && s) return { ok: false, message: "カテゴリの「中」が空です（小だけ入力されています）。" };
  const parts = [b as string];
  if (m) parts.push(m);
  if (s) parts.push(s);
  const path = parts.join(CAT_SEP);
  const id = idx.idByPath.get(normPath(path));
  if (!id) return { ok: false, message: `カテゴリ『${path}』はアプリにありません` };
  return { ok: true, id };
}

// ============================================================
// canonical 値（DB列名をキーにした正規化マップ）
//   text系: string|null / 数値: number|null / 真偽: boolean / 配列: string[] / id: string|null
// ============================================================
export type Canon = Record<string, string | number | boolean | null | string[]>;

export const PART_FIELD_LABELS: Record<string, string> = {
  name: "部品名",
  external_code: "仕入れ品番",
  cost_price: "原価",
  category_id: "カテゴリ",
  track_stock: "在庫を追跡",
  reorder_point: "発注点",
  supplier: "仕入先",
  unit: "単位",
  show_in_detail: "明細に出す",
  memo: "部品メモ",
};
export const VARIANT_FIELD_LABELS: Record<string, string> = {
  part_number: "社内品番",
  list_price: "定価",
  markup_rate: "掛率",
  vehicle_tags: "車種",
  maker: "メーカー",
  note: "売り方メモ",
};
export const MENU_FIELD_LABELS: Record<string, string> = {
  work_name: "メニュー名",
  item_category_id: "カテゴリ",
  default_unit_price: "売値",
  labor_cost_price: "原価",
  markup_rate: "掛率",
  tax_category: "税区分",
};

export function canonPartFromDb(p: PartsInventory): Canon {
  return {
    name: p.name,
    external_code: p.external_code,
    cost_price: Number(p.cost_price),
    category_id: p.category_id,
    track_stock: p.track_stock,
    reorder_point: Number(p.reorder_point),
    supplier: p.supplier,
    unit: p.unit,
    show_in_detail: p.show_in_detail,
    memo: p.memo,
  };
}
export function canonVariantFromDb(v: PartsInventoryVariant): Canon {
  return {
    part_number: v.part_number,
    list_price: v.list_price == null ? null : Number(v.list_price),
    markup_rate: v.markup_rate == null ? null : Number(v.markup_rate),
    vehicle_tags: v.vehicle_tags ?? [],
    maker: v.maker,
    note: v.note,
  };
}
export function canonMenuFromDb(m: WorkMenuItem): Canon {
  return {
    work_name: m.work_name,
    item_category_id: m.item_category_id,
    default_unit_price: Number(m.default_unit_price),
    labor_cost_price: Number(m.labor_cost_price),
    markup_rate: m.markup_rate == null ? null : Number(m.markup_rate),
    tax_category: m.tax_category,
  };
}

// canonical 値の等価判定。
export function eqVal(
  a: Canon[string] | undefined,
  b: Canon[string] | undefined,
): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return sameStringArray(
      Array.isArray(a) ? a : [],
      Array.isArray(b) ? b : [],
    );
  }
  // null と undefined は同一視
  const an = a ?? null;
  const bn = b ?? null;
  return an === bn;
}

// 表示用テキスト。
export function displayVal(key: string, v: Canon[string] | undefined, catIndex?: CatIndex, workCatName?: Map<string, string>): string {
  if (v == null) return "（空欄）";
  if (Array.isArray(v)) return v.length ? v.join("、") : "（空欄）";
  if (key === "track_stock") return v ? TRACK_TRUE : TRACK_FALSE;
  if (key === "show_in_detail") return v ? SHOW_TRUE : SHOW_FALSE;
  if (key === "tax_category") return TAX_LABEL_BY_VALUE[String(v)] ?? String(v);
  if (key === "category_id" && catIndex) return catIndex.pathById.get(String(v)) ?? String(v);
  if (key === "item_category_id" && workCatName) return workCatName.get(String(v)) ?? String(v);
  if (typeof v === "number") return v.toLocaleString("ja-JP");
  return String(v);
}

// SetMap（RPC へ渡す JSON）へ canonical を変換（vehicle_tags は配列のまま）。
export function toSet(canon: Canon, keys: string[]): SetMap {
  const out: SetMap = {};
  for (const k of keys) {
    const v = canon[k];
    out[k] = v === undefined ? null : v;
  }
  return out;
}

// ============================================================
// 旧カラム後方互換（work_menu_items）: アプリの toLegacyCompat / deriveLegacyCategory と同一ロジック。
// 取り込みで新規・更新するメニューも、画面の売値表示（旧列合計優先）がズレないよう旧列を同じ値で埋める。
// ============================================================
function deriveLegacyCategory(
  taxCategory: TaxCategory,
  categoryName: string,
): { category: WorkCategory; tax_free: boolean } {
  if (taxCategory === "shaken_non_tax") return { category: "shaken_tax_free", tax_free: true };
  if (categoryName === "車検整備") return { category: "shaken", tax_free: false };
  return { category: "normal", tax_free: false };
}

// メニューの編集可能フィールド canonical → RPC 用 set（旧互換列込み）。
export function menuSetWithLegacy(canon: Canon, workCatName: Map<string, string>): SetMap {
  const taxCategory = String(canon.tax_category) as TaxCategory;
  const catId = canon.item_category_id ? String(canon.item_category_id) : "";
  const catName = catId ? (workCatName.get(catId) ?? "") : "";
  const legacy = deriveLegacyCategory(taxCategory, catName);
  const sellUnit = Number(canon.default_unit_price);
  return {
    work_name: canon.work_name as string,
    item_category_id: canon.item_category_id ?? null,
    default_unit_price: sellUnit,
    labor_cost_price: Number(canon.labor_cost_price),
    markup_rate: canon.markup_rate ?? null,
    tax_category: taxCategory,
    // toLegacyCompat 相当
    default_labor_cost: sellUnit,
    default_parts_cost: 0,
    parts_cost_price: 0,
    category: legacy.category,
    tax_free: legacy.tax_free,
  };
}

// ============================================================
// 書き出し: canonical → シート1行（表示値）。export action から使う。
// ============================================================
export function partRowCells(
  p: PartsInventory,
  v: PartsInventoryVariant | null,
  catIndex: CatIndex,
  fmtDate: (iso: string) => string,
): (string | number | null)[] {
  const cat = p.category_id ? catIndex.namesById.get(p.category_id) : undefined;
  return [
    cat?.l1 ?? "", // カテゴリ(大)
    cat?.l2 ?? "", // カテゴリ(中)
    cat?.l3 ?? "", // カテゴリ(小)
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
    boolToLabel(p.track_stock, TRACK_TRUE, TRACK_FALSE),
    Number(p.reorder_point),
    p.supplier ?? "",
    p.unit ?? "",
    boolToLabel(p.show_in_detail, SHOW_TRUE, SHOW_FALSE),
    p.memo ?? "",
    p.id,
    v?.id ?? "",
    fmtDate(p.updated_at),
    v ? fmtDate(v.updated_at) : "",
  ];
}

// ============================================================
// 控え（_控え）スナップショット
// ============================================================
export type Snapshot = {
  exportedAt: string;
  parts: Record<string, Canon>; // partId → part canonical
  variants: Record<string, Canon>; // variantId → variant canonical
  menus: Record<string, Canon>; // menuId → menu canonical
};

// ============================================================
// 取り込み: シートの1行（ヘッダ名→セル文字列）を canonical に解釈する。
// ============================================================
export type ParsedPartRow = {
  partId: string;
  variantId: string;
  hasVariant: boolean;
  part: Canon;
  variant: Canon;
  errors: string[];
};

function colIndexByHeader(headers: string[]): Map<string, number> {
  const m = new Map<string, number>();
  headers.forEach((h, i) => m.set(h.trim(), i));
  return m;
}

function cell(row: string[], idx: number | undefined): string {
  if (idx == null) return "";
  return (row[idx] ?? "").toString();
}

export function parsePartRow(
  headers: string[],
  row: string[],
  catIndex: CatIndex,
): ParsedPartRow {
  const col = colIndexByHeader(headers);
  const g = (h: string) => cell(row, col.get(h));
  const errors: string[] = [];

  const name = cleanText(g("部品名"));
  if (!name) errors.push("部品名が空です。");

  // カテゴリ → category_id。新レイアウト（大/中/小 の3列）を優先し、
  // 旧レイアウト（「カテゴリ」1列＝パス）も読める（切替前のシート互換・未反映ガードでも使う）。
  let category_id: string | null = null;
  if (col.has("カテゴリ(大)") || col.has("カテゴリ(中)") || col.has("カテゴリ(小)")) {
    const r = resolvePartCategoryCols(g("カテゴリ(大)"), g("カテゴリ(中)"), g("カテゴリ(小)"), catIndex);
    if (r.ok) category_id = r.id;
    else errors.push(r.message);
  } else {
    const catRaw = cleanText(g("カテゴリ"));
    if (catRaw) {
      const found = catIndex.idByPath.get(normPath(catRaw));
      if (!found) errors.push(`カテゴリ『${catRaw}』はアプリにありません`);
      else category_id = found;
    }
  }

  const costNum = parseSheetNumber(g("原価"));
  const cost_price = costNum != null && costNum >= 0 ? costNum : 0;

  const trackRaw = g("在庫を追跡").trim();
  let track_stock = false;
  if (trackRaw !== "") {
    const b = labelToBool(trackRaw, TRACK_TRUE, TRACK_FALSE);
    if (b == null) errors.push(`「在庫を追跡」は「${TRACK_TRUE}／${TRACK_FALSE}」で入力してください（${trackRaw}）。`);
    else track_stock = b;
  }
  // NOT NULL。アプリの pickBool と同じく「空欄＝false（＝チェックなし）」に揃える。
  // DB 既定は true だが、フォームでは未チェック送信＝false になるため空欄→false とする。
  const showRaw = g("明細に出す").trim();
  let show_in_detail = false;
  if (showRaw !== "") {
    const b = labelToBool(showRaw, SHOW_TRUE, SHOW_FALSE);
    if (b == null) errors.push(`「明細に出す」は「${SHOW_TRUE}／${SHOW_FALSE}」で入力してください（${showRaw}）。`);
    else show_in_detail = b;
  }
  const reorderNum = parseSheetNumber(g("発注点"));
  const reorder_point = reorderNum != null && reorderNum >= 0 ? reorderNum : 0;

  const part: Canon = {
    name: name ?? "",
    external_code: cleanText(g("仕入れ品番")),
    cost_price,
    category_id,
    track_stock,
    reorder_point,
    supplier: cleanText(g("仕入先")),
    unit: cleanText(g("単位")),
    show_in_detail,
    memo: cleanText(g("部品メモ")),
  };

  const listNum = parseSheetNumber(g("定価"));
  const list_price = listNum != null && listNum >= 0 ? listNum : null;
  const markupPct = parseSheetNumber(g("掛率(%)"));
  const markup_rate = markupPct != null && markupPct >= 0 ? markupPercentToRate(markupPct) : null;
  const variant: Canon = {
    part_number: cleanText(g("社内品番")),
    list_price,
    markup_rate,
    vehicle_tags: parseVehicleTags(g("車種")),
    maker: cleanText(g("メーカー")),
    note: cleanText(g("売り方メモ")),
  };

  const variantId = g("売り方ID").trim();
  const hasVariant =
    variantId !== "" ||
    variant.part_number != null ||
    variant.list_price != null ||
    variant.markup_rate != null ||
    (variant.vehicle_tags as string[]).length > 0 ||
    variant.maker != null ||
    variant.note != null;

  return {
    partId: g("部品ID").trim(),
    variantId,
    hasVariant,
    part,
    variant,
    errors,
  };
}

export type ParsedMenuRow = {
  menuId: string;
  menu: Canon;
  errors: string[];
};

export function parseMenuRow(
  headers: string[],
  row: string[],
  workCatIdByName: Map<string, string>,
): ParsedMenuRow {
  const col = colIndexByHeader(headers);
  const g = (h: string) => cell(row, col.get(h));
  const errors: string[] = [];

  const work_name = cleanText(g("メニュー名"));
  if (!work_name) errors.push("メニュー名が空です。");

  const catName = cleanText(g("カテゴリ"));
  let item_category_id: string | null = null;
  if (catName) {
    const id = workCatIdByName.get(catName);
    if (!id) errors.push(`業務カテゴリ「${catName}」が見つかりません。`);
    else item_category_id = id;
  } else {
    errors.push("業務カテゴリが空です。");
  }

  const taxRaw = cleanText(g("税区分"));
  let tax_category: string | null = null;
  if (taxRaw && TAX_VALUE_BY_LABEL[taxRaw]) tax_category = TAX_VALUE_BY_LABEL[taxRaw];
  else errors.push(`税区分「${taxRaw ?? ""}」が不正です（課税／車検非課税）。`);

  const sell = parseSheetNumber(g("売値"));
  const cost = parseSheetNumber(g("原価"));
  const markupPct = parseSheetNumber(g("掛率(%)"));

  const menu: Canon = {
    work_name: work_name ?? "",
    item_category_id,
    default_unit_price: sell != null && sell >= 0 ? sell : 0,
    labor_cost_price: cost != null && cost >= 0 ? cost : 0,
    markup_rate: markupPct != null && markupPct >= 0 ? markupPercentToRate(markupPct) : null,
    tax_category: tax_category ?? "taxable",
  };
  return { menuId: g("メニューID").trim(), menu, errors };
}

// ============================================================
// 3者比較（列ごと）: シート / 控え(base) / アプリの今(app)
//   reflect : sheet≠base かつ app=base            → 反映（非衝突）
//   conflict: sheet≠base かつ app≠base かつ sheet≠app → 要確認
//   それ以外（sheet=base、または sheet=app）        → 何もしない
// ============================================================
type FieldResult = {
  key: string;
  label: string;
  diff: DiffField;
};

function diffFields(
  keys: string[],
  labels: Record<string, string>,
  sheet: Canon,
  base: Canon | undefined,
  app: Canon,
  disagreeKeys: Set<string>,
  ctx: { catIndex: CatIndex; workCatName: Map<string, string> },
): { reflect: FieldResult[]; conflict: FieldResult[] } {
  const reflect: FieldResult[] = [];
  const conflict: FieldResult[] = [];
  for (const key of keys) {
    const s = sheet[key];
    const b = base?.[key];
    const a = app[key];
    const sEqB = eqVal(s, b);
    const multiRow = disagreeKeys.has(key);
    if (sEqB && !multiRow) continue; // 変更なし
    const aEqB = eqVal(a, b);
    const sEqA = eqVal(s, a);
    if (sEqA && !multiRow) continue; // 既にアプリ＝シート（実質変更なし）
    const label = labels[key] ?? key;
    const df: DiffField = {
      label,
      fromText: displayVal(key, a, ctx.catIndex, ctx.workCatName),
      toText: multiRow
        ? "（行によって値が異なります）"
        : displayVal(key, s, ctx.catIndex, ctx.workCatName),
      conflict: (!aEqB && !sEqA) || multiRow,
    };
    const fr: FieldResult = { key, label, diff: df };
    if (df.conflict) conflict.push(fr);
    else reflect.push(fr);
  }
  return { reflect, conflict };
}

// ============================================================
// プラン構築
// ============================================================
export type BuildPlanInput = {
  headersPart: string[];
  rowsPart: string[][];
  headersMenu: string[];
  rowsMenu: string[][];
  base: Snapshot | null;
  parts: PartsInventory[]; // app（有効）
  variants: PartsInventoryVariant[]; // app（有効）
  menus: WorkMenuItem[]; // app（有効）
  catIndex: CatIndex;
  workCats: WorkItemCategory[];
  url: string;
  multiple: boolean;
};

export function buildPlan(input: BuildPlanInput): ImportPlan {
  const { base, catIndex } = input;
  const workCatName = new Map<string, string>();
  const workCatIdByName = new Map<string, string>();
  for (const c of input.workCats) {
    workCatName.set(c.id, c.name);
    workCatIdByName.set(c.name, c.id);
  }
  const ctx = { catIndex, workCatName };

  const appPartById = new Map<string, PartsInventory>();
  for (const p of input.parts) appPartById.set(p.id, p);
  const appVariantById = new Map<string, PartsInventoryVariant>();
  const appVariantsByPart = new Map<string, PartsInventoryVariant[]>();
  for (const v of input.variants) {
    appVariantById.set(v.id, v);
    const arr = appVariantsByPart.get(v.part_id) ?? [];
    arr.push(v);
    appVariantsByPart.set(v.part_id, arr);
  }
  const appMenuById = new Map<string, WorkMenuItem>();
  for (const m of input.menus) appMenuById.set(m.id, m);

  // 既存部品を 仕入れ品番 / 名前 で引く索引（新規行の付け先推測）。
  const partsByExt = new Map<string, PartsInventory[]>();
  const partsByName = new Map<string, PartsInventory[]>();
  for (const p of input.parts) {
    if (p.external_code) {
      const k = normCode(p.external_code);
      (partsByExt.get(k) ?? partsByExt.set(k, []).get(k)!).push(p);
    }
    const nk = normCode(p.name);
    (partsByName.get(nk) ?? partsByName.set(nk, []).get(nk)!).push(p);
  }

  const reflectUpdates: UpdateItem[] = [];
  const conflicts: UpdateItem[] = [];
  const newParts: NewItem[] = [];
  const newVariants: NewItem[] = [];
  const newMenus: NewItem[] = [];
  const ambiguous: NewItem[] = [];
  const errors: ImportPlan["errors"] = [];
  let unchangedCount = 0;

  // シートに現れた id を記録（控えとの差＝削除検知に使う）。
  const seenPartIds = new Set<string>();
  const seenVariantIds = new Set<string>();
  const seenMenuIds = new Set<string>();
  // シート行が参照する id が「アプリで削除済み」のとき ⑦ に振り分ける。
  const deletedRefs: ImportPlan["removed"] = [];
  // 汎用売り方（車種空）1枚規則のチェック用: 売り方の vehicle_tags 変更後の値。
  const updatedTags = new Map<string, string[]>();

  // ── 部品タブ ──
  const parsedParts = input.rowsPart
    .filter((r) => r.some((c) => (c ?? "").toString().trim() !== ""))
    .map((r) => parsePartRow(input.headersPart, r, catIndex));

  // 既存部品ごとに行をまとめる（部品共通項目のマージ）。
  const rowsByExistingPart = new Map<string, ParsedPartRow[]>();
  const newRows: ParsedPartRow[] = [];
  const variantIdCount = new Map<string, number>();
  for (const pr of parsedParts) {
    if (pr.variantId) variantIdCount.set(pr.variantId, (variantIdCount.get(pr.variantId) ?? 0) + 1);
  }

  for (const pr of parsedParts) {
    if (pr.partId && appPartById.has(pr.partId)) {
      (rowsByExistingPart.get(pr.partId) ?? rowsByExistingPart.set(pr.partId, []).get(pr.partId)!).push(pr);
    } else if (pr.partId && base?.parts[pr.partId]) {
      // 控えには有るがアプリの現役に無い＝アプリで削除済み。新規扱いにせず ⑦ へ。
      deletedRefs.push({ title: `部品: ${base.parts[pr.partId].name}（アプリで削除済み）` });
      seenPartIds.add(pr.partId);
    } else {
      newRows.push(pr);
    }
  }

  // 既存部品の更新（部品共通 + 各売り方）。
  for (const [partId, rows] of rowsByExistingPart) {
    seenPartIds.add(partId);
    const appPart = appPartById.get(partId)!;
    const appCanonPart = canonPartFromDb(appPart);
    const basePart = base?.parts[partId];

    // 行エラー（部品名欠落等）はまとめて要確認へ。
    for (const r of rows) for (const e of r.errors) errors.push({ title: `${appPart.name}`, message: e });

    // 部品共通フィールドのマージ（行ごとに値が違えば disagree）。
    const partKeys = Object.keys(PART_FIELD_LABELS);
    const mergedPart: Canon = {};
    const disagree = new Set<string>();
    for (const k of partKeys) {
      const vals = rows.map((r) => r.part[k]);
      const allEq = vals.every((v) => eqVal(v, vals[0]));
      mergedPart[k] = vals[0];
      if (!allEq) disagree.add(k);
    }
    const { reflect, conflict } = diffFields(partKeys, PART_FIELD_LABELS, mergedPart, basePart, appCanonPart, disagree, ctx);
    if (reflect.length + conflict.length > 0) {
      const set: SetMap = {};
      const expected: SetMap = {};
      for (const fr of [...reflect, ...conflict]) {
        set[fr.key] = (mergedPart[fr.key] ?? null) as SetMap[string];
        expected[fr.key] = (appCanonPart[fr.key] ?? null) as SetMap[string];
      }
      const item: UpdateItem = {
        key: `part:${partId}`,
        entity: "part",
        targetId: partId,
        title: `部品: ${appPart.name}`,
        fields: [...reflect, ...conflict].map((f) => f.diff),
        hasConflict: conflict.length > 0,
        set,
        expected,
      };
      (item.hasConflict ? conflicts : reflectUpdates).push(item);
    } else {
      unchangedCount += 1;
    }

    // 各売り方行。
    const variantKeys = Object.keys(VARIANT_FIELD_LABELS);
    for (const r of rows) {
      if (!r.hasVariant) continue;
      // 既存売り方か（この部品に属する variantId）。
      if (r.variantId && appVariantById.has(r.variantId) && appVariantById.get(r.variantId)!.part_id === partId && (variantIdCount.get(r.variantId) ?? 0) <= 1) {
        seenVariantIds.add(r.variantId);
        const appV = appVariantById.get(r.variantId)!;
        const appCanonV = canonVariantFromDb(appV);
        const baseV = base?.variants[r.variantId];
        const { reflect: rf, conflict: cf } = diffFields(variantKeys, VARIANT_FIELD_LABELS, r.variant, baseV, appCanonV, new Set(), ctx);
        if (rf.length + cf.length > 0) {
          const set: SetMap = {};
          const expected: SetMap = {};
          for (const fr of [...rf, ...cf]) {
            set[fr.key] = (r.variant[fr.key] ?? null) as SetMap[string];
            expected[fr.key] = (appCanonV[fr.key] ?? null) as SetMap[string];
          }
          if ("vehicle_tags" in set) updatedTags.set(r.variantId, (set.vehicle_tags as string[]) ?? []);
          const item: UpdateItem = {
            key: `variant:${r.variantId}`,
            entity: "variant",
            targetId: r.variantId,
            title: `売り方: ${appPart.name}${(r.variant.part_number as string) ? `（${r.variant.part_number}）` : ""}`,
            fields: [...rf, ...cf].map((f) => f.diff),
            hasConflict: cf.length > 0,
            set,
            expected,
          };
          (item.hasConflict ? conflicts : reflectUpdates).push(item);
        } else {
          unchangedCount += 1;
        }
      } else if (r.variantId && base?.variants[r.variantId] && !appVariantById.has(r.variantId)) {
        // 控えには有るがアプリの現役に無い売り方＝アプリで削除済み。新規扱いにせず ⑦ へ。
        deletedRefs.push({
          title: `売り方: ${base.variants[r.variantId].part_number ?? "（品番なし）"}（アプリで削除済み）`,
        });
        seenVariantIds.add(r.variantId);
      } else {
        // 売り方IDが重複（行コピー）/ 空 → この部品への売り方追加。
        newVariants.push({
          key: `newvar:${partId}:${newVariants.length}`,
          kind: "new_variant",
          title: `売り方追加 → ${appPart.name}`,
          summary: summarizeVariant(r.variant),
          needsChoice: false,
          defaultAction: "attach",
          attachPartId: partId,
          candidates: [{ partId, label: appPart.name }],
          variant: toSet(r.variant, variantKeys),
        });
      }
    }
  }

  // 新規行（partId 無し／アプリに存在しない）。
  const variantKeys = Object.keys(VARIANT_FIELD_LABELS);
  const partKeys = Object.keys(PART_FIELD_LABELS);
  for (const r of newRows) {
    if (r.errors.length > 0) {
      for (const e of r.errors) errors.push({ title: r.part.name ? String(r.part.name) : "(名称未入力の行)", message: e });
      continue;
    }
    // 付け先推測: 仕入れ品番 → 名前。
    let candidates: PartsInventory[] = [];
    const ext = r.part.external_code ? normCode(String(r.part.external_code)) : "";
    if (ext) candidates = partsByExt.get(ext) ?? [];
    if (candidates.length === 0) {
      candidates = partsByName.get(normCode(String(r.part.name))) ?? [];
    }
    if (candidates.length === 1) {
      const target = candidates[0];
      newVariants.push({
        key: `newvar:match:${target.id}:${newVariants.length}`,
        kind: "new_variant",
        title: `売り方追加 → ${target.name}`,
        summary: summarizeVariant(r.variant),
        needsChoice: false,
        defaultAction: "attach",
        attachPartId: target.id,
        candidates: [{ partId: target.id, label: target.name }],
        variant: toSet(r.variant, variantKeys),
      });
    } else if (candidates.length >= 2) {
      ambiguous.push({
        key: `amb:${newParts.length}:${ambiguous.length}`,
        kind: "new_part",
        title: `新しい行: ${r.part.name}`,
        summary: `${summarizePart(r.part)} / ${summarizeVariant(r.variant)}`,
        needsChoice: true,
        defaultAction: "new_part",
        attachPartId: null,
        candidates: candidates.map((c) => ({ partId: c.id, label: `${c.name}（${c.external_code ?? "品番なし"}）` })),
        part: toSet(r.part, partKeys),
        variant: toSet(r.variant, variantKeys),
        warning: genericWarning(r.variant),
      });
    } else {
      newParts.push({
        key: `newpart:${newParts.length}`,
        kind: "new_part",
        title: `新規部品: ${r.part.name}`,
        summary: `${summarizePart(r.part)} / ${summarizeVariant(r.variant)}`,
        needsChoice: false,
        defaultAction: "new_part",
        attachPartId: null,
        candidates: [],
        part: toSet(r.part, partKeys),
        variant: toSet(r.variant, variantKeys),
        warning: genericWarning(r.variant),
      });
    }
  }

  // ── 作業メニュータブ ──
  const menuKeys = Object.keys(MENU_FIELD_LABELS);
  const parsedMenus = input.rowsMenu
    .filter((r) => r.some((c) => (c ?? "").toString().trim() !== ""))
    .map((r) => parseMenuRow(input.headersMenu, r, workCatIdByName));

  for (const mr of parsedMenus) {
    if (mr.menuId && appMenuById.has(mr.menuId)) {
      seenMenuIds.add(mr.menuId);
      if (mr.errors.length > 0) {
        for (const e of mr.errors) errors.push({ title: String(mr.menu.work_name), message: e });
        continue;
      }
      const appMenu = appMenuById.get(mr.menuId)!;
      const appCanon = canonMenuFromDb(appMenu);
      const baseMenu = base?.menus[mr.menuId];
      const { reflect, conflict } = diffFields(menuKeys, MENU_FIELD_LABELS, mr.menu, baseMenu, appCanon, new Set(), ctx);
      if (reflect.length + conflict.length > 0) {
        // メニューは旧互換列の整合のため「項目単位」で全編集列を書き込む。
        const set = menuSetWithLegacy(mr.menu, workCatName);
        const expected: SetMap = {};
        for (const k of menuKeys) expected[k] = (appCanon[k] ?? null) as SetMap[string];
        const item: UpdateItem = {
          key: `menu:${mr.menuId}`,
          entity: "menu",
          targetId: mr.menuId,
          title: `メニュー: ${appMenu.work_name}`,
          fields: [...reflect, ...conflict].map((f) => f.diff),
          hasConflict: conflict.length > 0,
          set,
          expected,
        };
        (item.hasConflict ? conflicts : reflectUpdates).push(item);
      } else {
        unchangedCount += 1;
      }
    } else if (mr.menuId && base?.menus[mr.menuId]) {
      // 控えには有るがアプリの現役に無いメニュー＝アプリで削除済み。新規扱いにせず ⑦ へ。
      deletedRefs.push({ title: `メニュー: ${base.menus[mr.menuId].work_name}（アプリで削除済み）` });
      seenMenuIds.add(mr.menuId);
    } else {
      // メニューIDなし＝新規メニュー。
      if (mr.errors.length > 0) {
        for (const e of mr.errors) errors.push({ title: mr.menu.work_name ? String(mr.menu.work_name) : "(名称未入力のメニュー)", message: e });
        continue;
      }
      newMenus.push({
        key: `newmenu:${newMenus.length}`,
        kind: "new_menu",
        title: `新規メニュー: ${mr.menu.work_name}`,
        summary: summarizeMenu(mr.menu, workCatName),
        needsChoice: false,
        defaultAction: "new_part",
        attachPartId: null,
        candidates: [],
        menu: menuSetWithLegacy(mr.menu, workCatName),
      });
    }
  }

  // ── 汎用売り方（車種空）1枚規則（アプリ checkSingleGeneral と同じ）──
  // 取り込みで影響を受ける部品だけを対象に、反映後の有効な汎用売り方が2枚以上になるなら入力エラー。
  const affectedParts = new Set<string>();
  for (const vid of updatedTags.keys()) {
    const pid = appVariantById.get(vid)?.part_id;
    if (pid) affectedParts.add(pid);
  }
  for (const nv of newVariants) if (nv.attachPartId) affectedParts.add(nv.attachPartId);
  for (const pid of affectedParts) {
    let generic = 0;
    for (const v of appVariantsByPart.get(pid) ?? []) {
      const finalTags = updatedTags.has(v.id) ? updatedTags.get(v.id)! : v.vehicle_tags ?? [];
      if (finalTags.length === 0) generic += 1;
    }
    for (const nv of newVariants) {
      if (nv.attachPartId !== pid) continue;
      const tags = (nv.variant?.vehicle_tags as string[]) ?? [];
      if (tags.length === 0) generic += 1;
    }
    if (generic >= 2) {
      const name = appPartById.get(pid)?.name ?? pid;
      errors.push({
        title: `部品: ${name}`,
        message:
          "全車種共通（車種を指定しない）の売り方は1部品に1つまでです。車種を指定するか、重複する車種空の売り方を解消してください。",
      });
    }
  }

  // ── 削除検知（控えにあるがシートから消えた）＋ アプリで削除済みの参照（⑦） ──
  const removed: ImportPlan["removed"] = [...deletedRefs];
  if (base) {
    for (const [pid, c] of Object.entries(base.parts)) {
      if (!seenPartIds.has(pid) && appPartById.has(pid)) removed.push({ title: `部品: ${c.name}` });
    }
    for (const [vid, c] of Object.entries(base.variants)) {
      if (!seenVariantIds.has(vid) && appVariantById.has(vid)) {
        removed.push({ title: `売り方: ${c.part_number ?? "（品番なし）"}` });
      }
    }
    for (const [mid, c] of Object.entries(base.menus)) {
      if (!seenMenuIds.has(mid) && appMenuById.has(mid)) removed.push({ title: `メニュー: ${c.work_name}` });
    }
  }

  return {
    reflectUpdates,
    conflicts,
    newParts,
    newVariants,
    newMenus,
    ambiguous,
    errors,
    unchangedCount,
    removed,
    url: input.url,
    multiple: input.multiple,
  };
}

function summarizePart(c: Canon): string {
  return `${c.name}${c.external_code ? `（${c.external_code}）` : ""} 原価${Number(c.cost_price).toLocaleString("ja-JP")}`;
}
function summarizeVariant(c: Canon): string {
  const tags = (c.vehicle_tags as string[]) ?? [];
  return `品番${c.part_number ?? "—"} 定価${c.list_price != null ? Number(c.list_price).toLocaleString("ja-JP") : "—"}${tags.length ? ` 車種:${tags.join("、")}` : ""}`;
}
// 案B: 車種が入っている新規部品は汎用（車種空）の売り方を持たない＝車種不一致の受注で価格が出ない。
function genericWarning(variant: Canon): string | undefined {
  const tags = (variant.vehicle_tags as string[]) ?? [];
  return tags.length > 0
    ? "この部品は車種指定のみです。車種が一致しない受注では価格が出ません（汎用の売り方がありません）。"
    : undefined;
}

function summarizeMenu(c: Canon, workCatName: Map<string, string>): string {
  const cat = c.item_category_id ? (workCatName.get(String(c.item_category_id)) ?? "") : "";
  return `${cat ? `[${cat}] ` : ""}売値${Number(c.default_unit_price).toLocaleString("ja-JP")} 原価${Number(c.labor_cost_price).toLocaleString("ja-JP")}`;
}

// 控え（_控え タブ）の保存形式: 1行＝1件。[kind, id, json]。
//   kind='meta'  … exportedAt を 3列目に持つ
//   kind='part'|'variant'|'menu' … id と canonical JSON（1レコード＝1セル）
// 1セルに全部を JSON で入れると 5万文字上限で溢れるため、行に分割する。
export function snapshotToRows(snap: Snapshot): (string | number | null)[][] {
  const rows: (string | number | null)[][] = [["meta", "", snap.exportedAt]];
  for (const [id, c] of Object.entries(snap.parts)) rows.push(["part", id, JSON.stringify(c)]);
  for (const [id, c] of Object.entries(snap.variants)) rows.push(["variant", id, JSON.stringify(c)]);
  for (const [id, c] of Object.entries(snap.menus)) rows.push(["menu", id, JSON.stringify(c)]);
  return rows;
}

// 控えの行を Snapshot に戻す。
//   - 行が無い（タブ無し・空）                → null（＝控え無し / 読めない）
//   - 旧形式（1セル JSON）・壊れた JSON       → null（＝読めない）
//   - meta 行も有効レコードも1つも無い        → null
// null のときは「推測で進めない」＝取り込みは中止し、書き出しガードは素通り（作り直す）。
export function parseBackupRows(rows: string[][]): Snapshot | null {
  if (!rows || rows.length === 0) return null;
  const snap: Snapshot = { exportedAt: "", parts: {}, variants: {}, menus: {} };
  let sawMeta = false;
  let sawRecord = false;
  try {
    for (const r of rows) {
      const kind = (r[0] ?? "").trim();
      const id = (r[1] ?? "").trim();
      const json = r[2] ?? "";
      if (kind === "meta") {
        sawMeta = true;
        snap.exportedAt = r[2] ?? "";
      } else if (kind === "part") {
        snap.parts[id] = JSON.parse(json) as Canon;
        sawRecord = true;
      } else if (kind === "variant") {
        snap.variants[id] = JSON.parse(json) as Canon;
        sawRecord = true;
      } else if (kind === "menu") {
        snap.menus[id] = JSON.parse(json) as Canon;
        sawRecord = true;
      }
      // 未知の kind（旧形式の JSON ブロブ等）は無視する。
    }
  } catch {
    return null; // 壊れた JSON
  }
  if (!sawMeta && !sawRecord) return null; // 旧形式 / 中身なし＝読めない扱い
  return snap;
}

// 書き出し時の控えスナップショットを DB 行から作る。
export function buildSnapshot(
  parts: PartsInventory[],
  variants: PartsInventoryVariant[],
  menus: WorkMenuItem[],
  exportedAt: string,
): Snapshot {
  const snap: Snapshot = { exportedAt, parts: {}, variants: {}, menus: {} };
  for (const p of parts) snap.parts[p.id] = canonPartFromDb(p);
  for (const v of variants) snap.variants[v.id] = canonVariantFromDb(v);
  for (const m of menus) snap.menus[m.id] = canonMenuFromDb(m);
  return snap;
}

// 書き出しガード用: 現在のシート（部品/メニュー）が控えと違うか（未反映の変更件数）を数える。
// 反映対象・衝突・新規・削除の合計件数を返す（0 なら上書きしてよい）。
export function countUnapplied(plan: ImportPlan): number {
  return (
    plan.reflectUpdates.length +
    plan.conflicts.length +
    plan.newParts.length +
    plan.newVariants.length +
    plan.newMenus.length +
    plan.ambiguous.length +
    plan.errors.length +
    plan.removed.length
  );
}

export { workMenuSellPrice, workMenuCostPrice, workMenuProfit };
