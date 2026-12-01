import "server-only";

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
  Deletion,
  DiffField,
  ImportPlan,
  NewCategory,
  NewItem,
  Reparent,
  Rename,
  SetMap,
  SplitOut,
  StockIn,
  Stocktake,
  UpdateItem,
} from "@/lib/google/sheet-import-types";

// ============================================================
// Googleスプレッドシート「部品 / 作業メニュー」タブの列スキーマと、
// DB⇔シート⇔控え の正規化（canonical）・3者比較の中核（server-only）。
// 書き出し（sheet-export-actions）と取り込み（sheet-import-actions）の両方が使う。
// ============================================================

export const SHOW_TRUE = "出す";
export const SHOW_FALSE = "出さない";
// 削除列（部品タブ・作業メニュータブ）のプルダウン選択肢。
export const DEL_VARIANT = "仕入れ品番を削除";
export const DEL_PART = "部品ごと削除";
export const DEL_MENU = "削除";
export const CAT_SEP = " › ";
export const TRACK_LABELS = { t: TRACK_TRUE, f: TRACK_FALSE };
export const SHOW_LABELS = { t: SHOW_TRUE, f: SHOW_FALSE };

// 列スキーマは pure モジュール（price-sheet-schema）に集約し、ここからは再エクスポートするだけ。
// 書き出し（sheets.ts）と検査スクリプトが同じ定義を使う＝仕様と実装のズレを防ぐ。
export { PART_COLS, MENU_COLS } from "@/lib/google/price-sheet-schema";
export type { SheetCol, DropdownKey } from "@/lib/google/price-sheet-schema";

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

// 似た名前の検出用のゆるい正規化（空白除去＋NFKC＋小文字）。カテゴリの全半角・空白違いを拾う。
function normLoose(s: string): string {
  return (s ?? "").normalize("NFKC").replace(/\s+/g, "").toLowerCase();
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

// 3列から category_id を解決。アプリに無い組み合わせはエラーにせず「作る新カテゴリのパス」を返す。
//   3列とも空 → なし(null)。階層の飛び（大が空で下だけ 等）はエラー。
export function resolvePartCategoryColsOrNew(
  big: string | null,
  mid: string | null,
  small: string | null,
  idx: CatIndex,
): { ok: true; id: string | null; newPath: string[] | null } | { ok: false; message: string } {
  const b = cleanText(big);
  const m = cleanText(mid);
  const s = cleanText(small);
  if (!b && !m && !s) return { ok: true, id: null, newPath: null };
  if (!b && (m || s)) return { ok: false, message: "カテゴリの「大」が空です（下の階層だけ入力されています）。" };
  if (b && !m && s) return { ok: false, message: "カテゴリの「中」が空です（小だけ入力されています）。" };
  const parts = [b as string];
  if (m) parts.push(m);
  if (s) parts.push(s);
  const id = idx.idByPath.get(normPath(parts.join(CAT_SEP)));
  if (id) return { ok: true, id, newPath: null };
  return { ok: true, id: null, newPath: parts };
}

// ============================================================
// canonical 値（DB列名をキーにした正規化マップ）
//   text系: string|null / 数値: number|null / 真偽: boolean / 配列: string[] / id: string|null
// ============================================================
export type Canon = Record<string, string | number | boolean | null | string[]>;

export const PART_FIELD_LABELS: Record<string, string> = {
  name: "管理名",
  display_name: "表示名",
  dimension: "寸法",
  category_id: "カテゴリ",
  track_stock: "在庫を追跡",
  reorder_point: "発注点",
  supplier: "仕入先",
  unit: "単位",
  show_in_detail: "明細に出す",
  memo: "部品メモ",
};
export const VARIANT_FIELD_LABELS: Record<string, string> = {
  part_number: "仕入れ品番",
  cost_price: "仕入れ値",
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
    display_name: p.display_name,
    dimension: p.dimension,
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
    cost_price: v.cost_price == null ? null : Number(v.cost_price),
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
    p.internal_code ?? "", // 社内品番（自動・表示専用）
    p.name, // 管理名
    p.display_name ?? "", // 表示名
    p.dimension ?? "", // 寸法
    Number(p.cost_price), // 原価（自動・表示専用）
    v?.part_number ?? "", // 仕入れ品番（2階）
    v?.cost_price ?? null, // 仕入れ値（2階）
    v?.list_price ?? null,
    v ? markupRateToPercent(v.markup_rate) : null,
    v ? variantBusinessPrice(v.list_price, v.markup_rate) : null,
    v ? (v.vehicle_tags ?? []).join("、") : "",
    v?.maker ?? "",
    v?.note ?? "",
    Number(p.stock_quantity),
    Number(p.reserved_quantity),
    "", // 棚卸数（操作列・書き出し時は常に空）
    "", // 入庫数（操作列・書き出し時は常に空）
    boolToLabel(p.track_stock, TRACK_TRUE, TRACK_FALSE),
    Number(p.reorder_point),
    p.supplier ?? "",
    p.unit ?? "",
    boolToLabel(p.show_in_detail, SHOW_TRUE, SHOW_FALSE),
    p.memo ?? "",
    "", // 削除（操作列・書き出し時は常に空）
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
  // 社内品番（名札）。空なら null。buildPlan が一致・付け替え・切り出し・採番に使う。
  internalCode: string | null;
  // カテゴリが「アプリに無い新しい組み合わせ」のとき、その名前パス（作成して付ける）。
  categoryPath: string[] | null;
  // 操作列。
  stocktake: number | null; // 棚卸数（在庫数をこの数に）
  stockin: number | null; // 入庫数（在庫数にこの数を足す）
  deleteAction: "variant" | "part" | null; // 削除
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

  // 管理名は新見出し「管理名」優先、旧見出し「部品名」も読む（切替前のシート互換）。
  const name = cleanText(g("管理名") || g("部品名"));
  if (!name) errors.push("管理名が空です。");

  // カテゴリ → category_id。新レイアウト（大/中/小 の3列）を優先し、
  // 旧レイアウト（「カテゴリ」1列＝パス）も読める（切替前のシート互換・未反映ガードでも使う）。
  let category_id: string | null = null;
  let categoryPath: string[] | null = null;
  if (col.has("カテゴリ(大)") || col.has("カテゴリ(中)") || col.has("カテゴリ(小)")) {
    const r = resolvePartCategoryColsOrNew(g("カテゴリ(大)"), g("カテゴリ(中)"), g("カテゴリ(小)"), catIndex);
    if (!r.ok) errors.push(r.message);
    else {
      category_id = r.id;
      categoryPath = r.newPath;
    }
  } else {
    const catRaw = cleanText(g("カテゴリ"));
    if (catRaw) {
      const found = catIndex.idByPath.get(normPath(catRaw));
      if (!found) errors.push(`カテゴリ『${catRaw}』はアプリにありません`);
      else category_id = found;
    }
  }

  // 段階4: 原価(1階)はシートから取り込まない（仕入れ値の最安値で自動）。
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
    display_name: cleanText(g("表示名")),
    dimension: cleanText(g("寸法")),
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
  // 段階3: 仕入れ品番(=part_number)は 2階の「仕入れ品番」列から読む。
  // 旧レイアウト（1階「仕入れ品番」＋2階「品番」）のシートでは「品番」列が part_number。
  // 新レイアウトには「品番」列が無いので、「品番」があれば旧＝そちらを、無ければ「仕入れ品番」を使う。
  const costNum = parseSheetNumber(g("仕入れ値"));
  const variant: Canon = {
    part_number: cleanText(col.has("品番") ? g("品番") : g("仕入れ品番")),
    cost_price: costNum != null && costNum >= 0 ? costNum : null,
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
    variant.cost_price != null ||
    variant.list_price != null ||
    variant.markup_rate != null ||
    (variant.vehicle_tags as string[]).length > 0 ||
    variant.maker != null ||
    variant.note != null;

  // 社内品番（名札）。空なら null。
  const internalCode = cleanText(g("社内品番"));

  // 棚卸数（在庫数をこの数に）。空なら無し。負は入力エラー。
  let stocktake: number | null = null;
  const stRaw = g("棚卸数").trim();
  if (stRaw !== "") {
    const n = parseSheetNumber(stRaw);
    if (n == null || n < 0) errors.push(`「棚卸数」は0以上の数で入力してください（${stRaw}）。`);
    else stocktake = n;
  }
  // 入庫数（在庫数に足す）。空なら無し。0以下は入力エラー。
  let stockin: number | null = null;
  const inRaw = g("入庫数").trim();
  if (inRaw !== "") {
    const n = parseSheetNumber(inRaw);
    if (n == null || n <= 0) errors.push(`「入庫数」は1以上の数で入力してください（${inRaw}）。`);
    else stockin = n;
  }
  // 削除。
  let deleteAction: "variant" | "part" | null = null;
  const delRaw = g("削除").trim();
  if (delRaw !== "") {
    if (delRaw === DEL_VARIANT) deleteAction = "variant";
    else if (delRaw === DEL_PART) deleteAction = "part";
    else errors.push(`「削除」は空か「${DEL_VARIANT}」「${DEL_PART}」で入力してください（${delRaw}）。`);
  }

  return {
    partId: g("部品ID").trim(),
    variantId,
    hasVariant,
    part,
    variant,
    internalCode,
    categoryPath,
    stocktake,
    stockin,
    deleteAction,
    errors,
  };
}

export type ParsedMenuRow = {
  menuId: string;
  menu: Canon;
  deleteMenu: boolean; // 削除列に「削除」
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
  let deleteMenu = false;
  const delRaw = cleanText(g("削除"));
  if (delRaw) {
    if (delRaw === DEL_MENU) deleteMenu = true;
    else errors.push(`「削除」は空か「${DEL_MENU}」で入力してください（${delRaw}）。`);
  }
  return { menuId: g("メニューID").trim(), menu, deleteMenu, errors };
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

  // 既存部品を 仕入れ品番（2階 part_number）/ 名前 で引く索引（新規行の付け先推測）。
  const partsByPn = new Map<string, PartsInventory[]>();
  const partsByName = new Map<string, PartsInventory[]>();
  for (const v of input.variants) {
    if (!v.part_number || v.part_number.trim() === "") continue;
    const part = appPartById.get(v.part_id);
    if (!part) continue;
    const k = normCode(v.part_number);
    const arr = partsByPn.get(k) ?? partsByPn.set(k, []).get(k)!;
    if (!arr.includes(part)) arr.push(part);
  }
  for (const p of input.parts) {
    const nk = normCode(p.name);
    (partsByName.get(nk) ?? partsByName.set(nk, []).get(nk)!).push(p);
  }

  // 社内品番（名札）→ 有効部品（テナント内一意）。付け替え・一致判定に使う。
  const appPartByCode = new Map<string, PartsInventory>();
  for (const p of input.parts) {
    const c = normCode(p.internal_code ?? "");
    if (c) appPartByCode.set(c, p);
  }
  // 既存カテゴリ名（全階層・ゆるい正規化）: 似た名前の注意用。
  const existingCatLoose = new Map<string, string>();
  for (const path of catIndex.allPaths)
    for (const seg of path.split(CAT_SEP)) {
      const l = normLoose(seg);
      if (!existingCatLoose.has(l)) existingCatLoose.set(l, seg);
    }

  const reflectUpdates: UpdateItem[] = [];
  const conflicts: UpdateItem[] = [];
  const newCategoriesMap = new Map<string, NewCategory>();
  const newParts: NewItem[] = [];
  const newVariants: NewItem[] = [];
  const reparents: Reparent[] = [];
  const splits: SplitOut[] = [];
  const renames: Rename[] = [];
  const deletions: Deletion[] = [];
  const stocktakes: Stocktake[] = [];
  const stockins: StockIn[] = [];
  const newMenus: NewItem[] = [];
  const ambiguous: NewItem[] = [];
  const errors: ImportPlan["errors"] = [];
  let unchangedCount = 0;

  // シートに現れた id を記録（控えとの差＝削除検知に使う）。
  const seenPartIds = new Set<string>();
  const seenVariantIds = new Set<string>();
  const seenMenuIds = new Set<string>();
  const deletedRefs: ImportPlan["removed"] = [];
  const updatedTags = new Map<string, string[]>();
  const deletedVariantIds = new Set<string>();
  const deletedPartIds = new Set<string>();
  const deletedMenuIds = new Set<string>();

  const partKeys = Object.keys(PART_FIELD_LABELS);
  const variantKeys = Object.keys(VARIANT_FIELD_LABELS);
  const menuKeys = Object.keys(MENU_FIELD_LABELS);

  // 新しいカテゴリのパスを登録（似た名前は注意）。既存は無視。
  function registerNewCategory(path: string[]): void {
    const key = normPath(path.join(CAT_SEP));
    if (catIndex.idByPath.has(key) || newCategoriesMap.has(key)) return;
    const leaf = path[path.length - 1];
    const similar = existingCatLoose.get(normLoose(leaf));
    const warning =
      similar && similar !== leaf
        ? `似た名前のカテゴリ「${similar}」があります。別物として新規作成します。`
        : undefined;
    newCategoriesMap.set(key, { key: `newcat:${newCategoriesMap.size}`, path, warning });
  }

  type Row = { pr: ParsedPartRow; rowIndex: number };

  // 既存売り方の更新を reflect/conflict に積む（名札=据え置き or rename 後の行）。
  function emitVariantUpdate(pr: ParsedPartRow, partId: string, appPart: PartsInventory): void {
    const appV = appVariantById.get(pr.variantId)!;
    const appCanonV = canonVariantFromDb(appV);
    const baseV = base?.variants[pr.variantId];
    const { reflect: rf, conflict: cf } = diffFields(variantKeys, VARIANT_FIELD_LABELS, pr.variant, baseV, appCanonV, new Set(), ctx);
    if (rf.length + cf.length === 0) {
      unchangedCount += 1;
      return;
    }
    const set: SetMap = {};
    const expected: SetMap = {};
    for (const fr of [...rf, ...cf]) {
      set[fr.key] = (pr.variant[fr.key] ?? null) as SetMap[string];
      expected[fr.key] = (appCanonV[fr.key] ?? null) as SetMap[string];
    }
    if ("vehicle_tags" in set) updatedTags.set(pr.variantId, (set.vehicle_tags as string[]) ?? []);
    const item: UpdateItem = {
      key: `variant:${pr.variantId}`,
      entity: "variant",
      targetId: pr.variantId,
      title: `売り方: ${appPart.name}${(pr.variant.part_number as string) ? `（${pr.variant.part_number}）` : ""}`,
      fields: [...rf, ...cf].map((f) => f.diff),
      hasConflict: cf.length > 0,
      set,
      expected,
    };
    (item.hasConflict ? conflicts : reflectUpdates).push(item);
  }

  // ── 部品タブ（行インデックス付き＝並び順反映用） ──
  const parsedParts: Row[] = input.rowsPart
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => r.some((c) => (c ?? "").toString().trim() !== ""))
    .map(({ r, i }) => ({ pr: parsePartRow(input.headersPart, r, catIndex), rowIndex: i }));

  const rowsByExistingPart = new Map<string, Row[]>();
  const newRows: Row[] = [];
  const variantIdCount = new Map<string, number>();
  for (const { pr } of parsedParts) {
    if (pr.variantId) variantIdCount.set(pr.variantId, (variantIdCount.get(pr.variantId) ?? 0) + 1);
  }
  for (const row of parsedParts) {
    const { pr } = row;
    if (pr.partId && appPartById.has(pr.partId)) {
      (rowsByExistingPart.get(pr.partId) ?? rowsByExistingPart.set(pr.partId, []).get(pr.partId)!).push(row);
    } else if (pr.partId && base?.parts[pr.partId]) {
      deletedRefs.push({ title: `部品: ${base.parts[pr.partId].name}（アプリで削除済み）` });
      seenPartIds.add(pr.partId);
    } else {
      newRows.push(row);
    }
  }

  // この部品に属する「自分の売り方ID」を持つ行か（行コピーで重複した行は対象外）。
  const ownsVariant = (pr: ParsedPartRow, partId: string): boolean =>
    !!pr.variantId &&
    appVariantById.has(pr.variantId) &&
    appVariantById.get(pr.variantId)!.part_id === partId &&
    (variantIdCount.get(pr.variantId) ?? 0) <= 1;

  // ===== 番号を「手放す」部品の判定（2026-12-01 社内品番の入れ替え） =====
  //   書いた番号の今の持ち主が、反映後にその番号を手放しているなら「付け替え」ではなく「社内品番の変更」。
  //   手放す＝(a) 部品ごと削除される、または (b) 持ち主の全部の行が「同じ1つの別番号」に変わる（＝持ち主も名札変更）。
  //   全部の行が別々の番号に変わる場合は、DB 上は切り出しになり持ち主は番号を持ったまま残るので「手放さない」。
  //   (b) は「行き先の番号の持ち主も手放す」ことが条件なので、入れ替え・循環に備えて
  //   候補を全部「手放す」と仮定し、条件を満たさない候補を外していく（最大の不動点）。
  const releasedParts = new Set<string>();
  {
    const renameTarget = new Map<string, string>(); // 候補の部品 → 行き先の番号（正規化）
    for (const [partId, rows] of rowsByExistingPart) {
      if (rows.some(({ pr }) => pr.deleteAction === "part")) {
        releasedParts.add(partId);
        continue;
      }
      const appCode = normCode(appPartById.get(partId)!.internal_code ?? "");
      let stay = 0;
      const codes = new Set<string>();
      for (const { pr } of rows) {
        if (!pr.hasVariant || pr.deleteAction === "variant" || !ownsVariant(pr, partId)) continue;
        const code = normCode(pr.internalCode ?? "");
        if (!pr.internalCode || code === appCode) stay += 1;
        else codes.add(code);
      }
      if (stay === 0 && codes.size === 1) renameTarget.set(partId, [...codes][0]);
    }
    for (const pid of renameTarget.keys()) releasedParts.add(pid);
    let changed = true;
    while (changed) {
      changed = false;
      for (const [pid, code] of renameTarget) {
        if (!releasedParts.has(pid)) continue;
        const owner = appPartByCode.get(code);
        if (owner && owner.id !== pid && !releasedParts.has(owner.id)) {
          releasedParts.delete(pid);
          changed = true;
        }
      }
    }
  }
  // その番号の持ち主が反映後も持ち続ける（＝付け替え・売り方追加の行き先になる）なら、その部品を返す。
  const keptOwnerOf = (code: string): PartsInventory | undefined => {
    const owner = appPartByCode.get(code);
    return owner && !releasedParts.has(owner.id) ? owner : undefined;
  };

  // ===== 既存部品 =====
  for (const [partId, rows] of rowsByExistingPart) {
    seenPartIds.add(partId);
    const appPart = appPartById.get(partId)!;
    const appCanonPart = canonPartFromDb(appPart);
    const basePart = base?.parts[partId];
    for (const { pr } of rows) for (const e of pr.errors) errors.push({ title: appPart.name, message: e });

    // --- 削除（部品ごと削除は最優先・他の操作はスキップ） ---
    if (rows.some(({ pr }) => pr.deleteAction === "part")) {
      deletions.push({ key: `del:part:${partId}`, entity: "part", targetId: partId, title: `部品を削除: ${appPart.name}` });
      deletedPartIds.add(partId);
      for (const v of appVariantsByPart.get(partId) ?? []) seenVariantIds.add(v.id);
      for (const { pr } of rows) if (pr.variantId) seenVariantIds.add(pr.variantId);
      continue;
    }

    // --- 棚卸・入庫（部品単位） ---
    const stRows = rows.filter(({ pr }) => pr.stocktake != null);
    const inRows = rows.filter(({ pr }) => pr.stockin != null);
    if (stRows.length && inRows.length) {
      errors.push({ title: appPart.name, message: "同じ部品に「棚卸数」と「入庫数」の両方が入力されています。どちらか一方にしてください。" });
    } else if (stRows.length) {
      const vals = new Set(stRows.map(({ pr }) => pr.stocktake!));
      if (vals.size > 1) errors.push({ title: appPart.name, message: "同じ部品の行で「棚卸数」が異なります。数を1つにそろえてください。" });
      else {
        const to = stRows[0].pr.stocktake!;
        const from = Number(appPart.stock_quantity);
        if (to !== from) stocktakes.push({ key: `st:${partId}`, partId, title: `棚卸: ${appPart.name}`, fromQty: from, toQty: to, expectedQty: from });
        else unchangedCount += 1;
      }
    } else if (inRows.length) {
      const vals = new Set(inRows.map(({ pr }) => pr.stockin!));
      if (vals.size > 1) errors.push({ title: appPart.name, message: "同じ部品の行で「入庫数」が異なります。数を1つにそろえてください。" });
      else {
        const add = inRows[0].pr.stockin!;
        const from = Number(appPart.stock_quantity);
        const unitCost = (inRows[0].pr.variant.cost_price as number | null) ?? null;
        stockins.push({ key: `in:${partId}`, partId, title: `入庫: ${appPart.name}`, fromQty: from, addQty: add, unitCost, expectedQty: from });
      }
    }

    // --- 部品共通フィールド更新（＋新カテゴリ） ---
    const mergedPart: Canon = {};
    const disagree = new Set<string>();
    for (const k of partKeys) {
      const vals = rows.map(({ pr }) => pr.part[k]);
      const allEq = vals.every((v) => eqVal(v, vals[0]));
      mergedPart[k] = vals[0];
      if (!allEq) disagree.add(k);
    }
    const catPaths = rows.map(({ pr }) => pr.categoryPath).filter((p): p is string[] => !!p);
    let mergedCatPath: string[] | null = null;
    if (catPaths.length > 0) {
      const pathKeys = new Set(catPaths.map((p) => normPath(p.join(CAT_SEP))));
      const targetKeys = new Set(rows.map(({ pr }) => (pr.categoryPath ? `NEW:${normPath(pr.categoryPath.join(CAT_SEP))}` : `ID:${pr.part.category_id ?? ""}`)));
      if (pathKeys.size > 1 || targetKeys.size > 1) disagree.add("category_id");
      else {
        mergedCatPath = catPaths[0];
        registerNewCategory(mergedCatPath);
        mergedPart.category_id = appCanonPart.category_id; // 通常のカテゴリ差分を打ち消す（下で専用表示）
      }
    }
    const { reflect, conflict } = diffFields(partKeys, PART_FIELD_LABELS, mergedPart, basePart, appCanonPart, disagree, ctx);
    const setP: SetMap = {};
    const expectedP: SetMap = {};
    for (const fr of [...reflect, ...conflict]) {
      setP[fr.key] = (mergedPart[fr.key] ?? null) as SetMap[string];
      expectedP[fr.key] = (appCanonPart[fr.key] ?? null) as SetMap[string];
    }
    const fieldDiffs: DiffField[] = [...reflect, ...conflict].map((f) => f.diff);
    const partHasConflict = conflict.length > 0;
    if (mergedCatPath && !disagree.has("category_id")) {
      setP.category_path = mergedCatPath as unknown as SetMap[string];
      delete setP.category_id;
      expectedP.category_id = (appCanonPart.category_id ?? null) as SetMap[string];
      fieldDiffs.push({
        label: "カテゴリ",
        fromText: displayVal("category_id", appCanonPart.category_id, catIndex),
        toText: `${mergedCatPath.join(CAT_SEP)}（新規作成）`,
        conflict: false,
      });
    }
    if (fieldDiffs.length > 0) {
      const item: UpdateItem = { key: `part:${partId}`, entity: "part", targetId: partId, title: `部品: ${appPart.name}`, fields: fieldDiffs, hasConflict: partHasConflict, set: setP, expected: expectedP };
      (item.hasConflict ? conflicts : reflectUpdates).push(item);
    } else {
      unchangedCount += 1;
    }

    // --- 売り方 ＋ 名札（付け替え・切り出し・名札変更） ---
    const appCode = normCode(appPart.internal_code ?? "");
    const stayRows: Row[] = [];
    const reparentRows: { row: Row; toPart: PartsInventory }[] = [];
    const newCodeGroups = new Map<string, { rows: Row[]; rawCode: string }>();
    const attachRows: Row[] = []; // 自分の売り方IDを持たない＝この部品への売り方追加

    for (const row of rows) {
      const { pr } = row;
      if (!pr.hasVariant) continue;
      if (pr.deleteAction === "variant") {
        if (ownsVariant(pr, partId)) {
          deletions.push({ key: `del:var:${pr.variantId}`, entity: "variant", targetId: pr.variantId, title: `仕入れ品番を削除: ${appPart.name}${pr.variant.part_number ? `（${pr.variant.part_number}）` : ""}` });
          deletedVariantIds.add(pr.variantId);
          seenVariantIds.add(pr.variantId);
        } else {
          errors.push({ title: appPart.name, message: "「仕入れ品番を削除」は、既存の売り方の行で選んでください。" });
        }
        continue;
      }
      if (!ownsVariant(pr, partId)) {
        if (pr.variantId && base?.variants[pr.variantId] && !appVariantById.has(pr.variantId)) {
          deletedRefs.push({ title: `売り方: ${base.variants[pr.variantId].part_number ?? "（品番なし）"}（アプリで削除済み）` });
          seenVariantIds.add(pr.variantId);
        } else {
          attachRows.push(row);
        }
        continue;
      }
      seenVariantIds.add(pr.variantId);
      const code = normCode(pr.internalCode ?? "");
      if (!pr.internalCode || code === appCode) {
        stayRows.push(row);
        continue;
      }
      const other = keptOwnerOf(code);
      if (other && other.id !== partId) {
        reparentRows.push({ row, toPart: other });
        continue;
      }
      const grp = newCodeGroups.get(code) ?? newCodeGroups.set(code, { rows: [], rawCode: pr.internalCode }).get(code)!;
      grp.rows.push(row);
    }

    const ownNewCodeRows = [...newCodeGroups.values()].reduce((a, g) => a + g.rows.length, 0);
    const ownRowCount = stayRows.length + reparentRows.length + ownNewCodeRows;
    const isRename = stayRows.length === 0 && reparentRows.length === 0 && newCodeGroups.size === 1 && ownNewCodeRows === ownRowCount && ownRowCount > 0;

    if (isRename) {
      const grp = [...newCodeGroups.values()][0];
      const label = (appPart.display_name ?? "").trim() || appPart.name;
      const toCode = grp.rawCode.trim();
      renames.push({ key: `rename:${partId}`, partId, title: `社内品番の変更：${label} ${appPart.internal_code ?? "（なし）"}→${toCode}`, fromCode: appPart.internal_code ?? null, toCode, expectedCode: appPart.internal_code ?? null });
      for (const row of grp.rows) emitVariantUpdate(row.pr, partId, appPart);
    } else {
      for (const grp of newCodeGroups.values()) {
        const moves = grp.rows.map((row) => ({ variantId: row.pr.variantId, variant: toSet(row.pr.variant, variantKeys), expectedPartId: partId }));
        splits.push({ key: `split:${partId}:${splits.length}`, internalCode: grp.rawCode.trim(), part: toSet(appCanonPart, partKeys), moves, title: `切り出し: ${appPart.name} → 新部品（社内品番 ${grp.rawCode.trim()}）` });
      }
      for (const row of stayRows) emitVariantUpdate(row.pr, partId, appPart);
    }
    for (const { row, toPart } of reparentRows) {
      reparents.push({ key: `reparent:${row.pr.variantId}`, variantId: row.pr.variantId, toPartId: toPart.id, title: `付け替え: ${appPart.name} → ${toPart.name}`, variant: toSet(row.pr.variant, variantKeys), expectedPartId: partId });
    }
    for (const row of attachRows) {
      newVariants.push({ key: `newvar:${partId}:${newVariants.length}`, kind: "new_variant", title: `仕入れ品番の追加 → ${appPart.name}`, summary: summarizeVariant(row.pr.variant), needsChoice: false, defaultAction: "attach", attachPartId: partId, candidates: [{ partId, label: appPart.name }], variant: toSet(row.pr.variant, variantKeys) });
    }
  }

  // ===== 新規行（partId 無し／アプリに存在しない） =====
  // 社内品番（名札）で分類: 既存に一致→売り方追加 / ブランド新番号→新部品にまとめ / 空→従来どおり。
  const newByCode = new Map<string, { rows: Row[]; rawCode: string }>();
  const plainNewRows: Row[] = [];
  for (const row of newRows) {
    const { pr } = row;
    if (pr.errors.length > 0) {
      for (const e of pr.errors) errors.push({ title: pr.part.name ? String(pr.part.name) : "(名称未入力の行)", message: e });
      continue;
    }
    if (pr.deleteAction || pr.stocktake != null || pr.stockin != null) {
      errors.push({ title: pr.part.name ? String(pr.part.name) : "(新しい行)", message: "新しい行（部品ID無し）では削除・棚卸・入庫はできません。先に反映して登録してください。" });
      continue;
    }
    const code = normCode(pr.internalCode ?? "");
    // 持ち主が番号を手放す（名札変更・削除）なら空き番号扱い＝下の「新規部品」にまとめる。
    if (code && keptOwnerOf(code)) {
      const target = keptOwnerOf(code)!;
      newVariants.push({ key: `newvar:code:${target.id}:${newVariants.length}`, kind: "new_variant", title: `仕入れ品番の追加 → ${target.name}`, summary: summarizeVariant(pr.variant), needsChoice: false, defaultAction: "attach", attachPartId: target.id, candidates: [{ partId: target.id, label: target.name }], variant: toSet(pr.variant, variantKeys) });
      continue;
    }
    if (code) {
      const grp = newByCode.get(code) ?? newByCode.set(code, { rows: [], rawCode: pr.internalCode! }).get(code)!;
      grp.rows.push(row);
      continue;
    }
    plainNewRows.push(row);
  }

  // 社内品番でまとめた新規部品（1部品＋複数売り方）。
  for (const grp of newByCode.values()) {
    const first = grp.rows[0].pr;
    if (!first.part.display_name) {
      errors.push({ title: first.part.name ? String(first.part.name) : "(新しい行)", message: "新規部品は「表示名」が必須です。" });
      continue;
    }
    // 部品項目は先頭行。他の行と違えば注意（止めない）。
    let differs = false;
    for (const k of partKeys) {
      if (grp.rows.some(({ pr }) => !eqVal(pr.part[k], first.part[k]))) differs = true;
    }
    if (first.categoryPath) registerNewCategory(first.categoryPath);
    const variantRows = grp.rows.filter(({ pr }) => pr.hasVariant);
    const variantsSet = (variantRows.length > 0 ? variantRows : [grp.rows[0]]).map(({ pr }) => toSet(pr.variant, variantKeys));
    const noGeneric = variantsSet.length > 0 && variantsSet.every((v) => ((v.vehicle_tags as string[]) ?? []).length > 0);
    const warnParts: string[] = [];
    if (differs) warnParts.push("同じ社内品番の行で部品の項目（カテゴリ・管理名 等）が異なります。最初の行の値を使います。");
    if (noGeneric) warnParts.push("この部品は車種指定のみです。車種が一致しない受注では価格が出ません（汎用の売り方がありません）。");
    newParts.push({
      key: `newpart:${newParts.length}`,
      kind: "new_part",
      title: `新規部品: ${first.part.name}（社内品番 ${grp.rawCode.trim()}）`,
      summary: `${summarizePart(first.part)} / 売り方${variantsSet.length}件`,
      needsChoice: false,
      defaultAction: "new_part",
      attachPartId: null,
      candidates: [],
      part: toSet(first.part, partKeys),
      variants: variantsSet,
      internalCode: grp.rawCode.trim(),
      categoryPath: first.categoryPath ?? undefined,
      warning: warnParts.length ? warnParts.join(" ") : undefined,
    });
  }

  // 社内品番が空の新規行（従来どおり：仕入れ品番一致→追加 / 名前一致 / 2+候補 / それ以外は新規部品）。
  for (const row of plainNewRows) {
    const r = row.pr;
    let candidates: PartsInventory[] = [];
    const pn = r.variant.part_number ? normCode(String(r.variant.part_number)) : "";
    if (pn) candidates = partsByPn.get(pn) ?? [];
    else candidates = partsByName.get(normCode(String(r.part.name))) ?? [];
    if (candidates.length === 1) {
      const target = candidates[0];
      newVariants.push({ key: `newvar:match:${target.id}:${newVariants.length}`, kind: "new_variant", title: `仕入れ品番の追加 → ${target.name}`, summary: summarizeVariant(r.variant), needsChoice: false, defaultAction: "attach", attachPartId: target.id, candidates: [{ partId: target.id, label: target.name }], variant: toSet(r.variant, variantKeys) });
    } else if (candidates.length >= 2) {
      ambiguous.push({ key: `amb:${ambiguous.length}`, kind: "new_part", title: `新しい行: ${r.part.name}`, summary: `${summarizePart(r.part)} / ${summarizeVariant(r.variant)}`, needsChoice: true, defaultAction: "new_part", attachPartId: null, candidates: candidates.map((c) => ({ partId: c.id, label: c.name })), part: toSet(r.part, partKeys), variant: toSet(r.variant, variantKeys), warning: genericWarning(r.variant) });
    } else {
      if (!r.part.display_name) {
        errors.push({ title: r.part.name ? String(r.part.name) : "(名称未入力の行)", message: "新規部品は「表示名」が必須です。" });
        continue;
      }
      if (r.categoryPath) registerNewCategory(r.categoryPath);
      newParts.push({ key: `newpart:${newParts.length}`, kind: "new_part", title: `新規部品: ${r.part.name}`, summary: `${summarizePart(r.part)} / ${summarizeVariant(r.variant)}`, needsChoice: false, defaultAction: "new_part", attachPartId: null, candidates: [], part: toSet(r.part, partKeys), variants: [toSet(r.variant, variantKeys)], internalCode: null, categoryPath: r.categoryPath ?? undefined, warning: genericWarning(r.variant) });
    }
  }

  // 新社内品番の重複チェック＝入力エラー（DBまで行かせない）。
  //   シート内で別々の部品に同じ番号を付けようとした場合だけ。
  //   削除済み(ソフトデリート)部品の番号は空き番号なのでチェックしない（2026-12-01）。
  //   有効部品が反映後も持ち続ける番号は「付け替え」として扱われる（keptOwnerOf）。
  //   持ち主が手放す番号は付けられる対象＝ここで「反映後の最終状態」の重複だけを見る。
  {
    const codeOwners = new Map<string, string[]>();
    const add = (code: string, who: string) => {
      const k = normCode(code);
      if (!k) return;
      (codeOwners.get(k) ?? codeOwners.set(k, []).get(k)!).push(who);
    };
    for (const rn of renames) add(rn.toCode, rn.title);
    for (const sp of splits) add(sp.internalCode, sp.title);
    for (const np of newParts) if (np.internalCode) add(np.internalCode, np.title);
    for (const [code, who] of codeOwners) {
      if (who.length > 1) {
        errors.push({ title: `社内品番 ${code}`, message: `同じ社内品番を複数の部品に付けようとしています（${who.join(" / ")}）。社内品番はテナント内で重複できません。` });
      }
    }
  }

  // ── 作業メニュータブ ──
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
      if (mr.deleteMenu) {
        deletions.push({ key: `del:menu:${mr.menuId}`, entity: "menu", targetId: mr.menuId, title: `メニューを削除: ${appMenuById.get(mr.menuId)!.work_name}` });
        deletedMenuIds.add(mr.menuId);
        continue;
      }
      const appMenu = appMenuById.get(mr.menuId)!;
      const appCanon = canonMenuFromDb(appMenu);
      const baseMenu = base?.menus[mr.menuId];
      const { reflect, conflict } = diffFields(menuKeys, MENU_FIELD_LABELS, mr.menu, baseMenu, appCanon, new Set(), ctx);
      if (reflect.length + conflict.length > 0) {
        const set = menuSetWithLegacy(mr.menu, workCatName);
        const expected: SetMap = {};
        for (const k of menuKeys) expected[k] = (appCanon[k] ?? null) as SetMap[string];
        const item: UpdateItem = { key: `menu:${mr.menuId}`, entity: "menu", targetId: mr.menuId, title: `メニュー: ${appMenu.work_name}`, fields: [...reflect, ...conflict].map((f) => f.diff), hasConflict: conflict.length > 0, set, expected };
        (item.hasConflict ? conflicts : reflectUpdates).push(item);
      } else {
        unchangedCount += 1;
      }
    } else if (mr.menuId && base?.menus[mr.menuId]) {
      deletedRefs.push({ title: `メニュー: ${base.menus[mr.menuId].work_name}（アプリで削除済み）` });
      seenMenuIds.add(mr.menuId);
    } else {
      if (mr.deleteMenu) continue; // 新規行で削除指定＝無視
      if (mr.errors.length > 0) {
        for (const e of mr.errors) errors.push({ title: mr.menu.work_name ? String(mr.menu.work_name) : "(名称未入力のメニュー)", message: e });
        continue;
      }
      newMenus.push({ key: `newmenu:${newMenus.length}`, kind: "new_menu", title: `新規メニュー: ${mr.menu.work_name}`, summary: summarizeMenu(mr.menu, workCatName), needsChoice: false, defaultAction: "new_part", attachPartId: null, candidates: [], menu: menuSetWithLegacy(mr.menu, workCatName) });
    }
  }

  // ── 汎用売り方（車種空）1枚規則（付け替え・切り出し・削除の後の状態で判定）──
  const affectedParts = new Set<string>();
  for (const vid of updatedTags.keys()) {
    const pid = appVariantById.get(vid)?.part_id;
    if (pid) affectedParts.add(pid);
  }
  for (const nv of newVariants) if (nv.attachPartId) affectedParts.add(nv.attachPartId);
  for (const rp of reparents) affectedParts.add(rp.toPartId);
  // 付け替え元の part_id → 行き先の part_id 対応（反映後の所属判定に使う）。
  const movedTo = new Map<string, string>();
  for (const rp of reparents) movedTo.set(rp.variantId, rp.toPartId);
  for (const sp of splits) for (const m of sp.moves) movedTo.set(m.variantId, `split:${sp.key}`);
  for (const pid of affectedParts) {
    if (deletedPartIds.has(pid)) continue;
    let generic = 0;
    for (const v of appVariantsByPart.get(pid) ?? []) {
      if (deletedVariantIds.has(v.id)) continue;
      if (movedTo.has(v.id) && movedTo.get(v.id) !== pid) continue; // この部品から出て行った
      const finalTags = updatedTags.has(v.id) ? updatedTags.get(v.id)! : v.vehicle_tags ?? [];
      if (finalTags.length === 0) generic += 1;
    }
    for (const nv of newVariants) {
      if (nv.attachPartId !== pid) continue;
      if (((nv.variant?.vehicle_tags as string[]) ?? []).length === 0) generic += 1;
    }
    for (const rp of reparents) {
      if (rp.toPartId !== pid) continue;
      if (((rp.variant.vehicle_tags as string[]) ?? []).length === 0) generic += 1;
    }
    if (generic >= 2) {
      const name = appPartById.get(pid)?.name ?? pid;
      errors.push({ title: `部品: ${name}`, message: "全車種共通（車種を指定しない）の売り方は1部品に1つまでです。車種を指定するか、重複する車種空の売り方を解消してください。" });
    }
  }

  // ── 削除検知（控えにあるがシートから消えた）＋ アプリで削除済みの参照 ──
  const removed: ImportPlan["removed"] = [...deletedRefs];
  if (base) {
    for (const [pid, c] of Object.entries(base.parts)) {
      if (!seenPartIds.has(pid) && appPartById.has(pid)) removed.push({ title: `部品: ${c.name}` });
    }
    for (const [vid, c] of Object.entries(base.variants)) {
      if (!seenVariantIds.has(vid) && appVariantById.has(vid)) removed.push({ title: `売り方: ${c.part_number ?? "（品番なし）"}` });
    }
    for (const [mid, c] of Object.entries(base.menus)) {
      if (!seenMenuIds.has(mid) && appMenuById.has(mid)) removed.push({ title: `メニュー: ${c.work_name}` });
    }
  }

  // 並び順はアプリ一覧と同じ「自動」（カテゴリ順→社内品番→管理名／売り方は汎用先頭→仕入れ品番）。
  // シートの行の並びは取り込みでは無視する（＝並び順の反映オプションは廃止）。
  const newCategories = [...newCategoriesMap.values()];

  // ── 社内品番でつながった項目の組（確認画面でまとめて ON/OFF） ──
  //   「番号を手放す項目（名札変更・部品削除）」と「その番号を付ける項目（名札変更・切り出し・新規部品）」を結ぶ。
  //   入れ替え・循環は全員が1つの組になる。片方だけ外すと反映後に重複するのを防ぐ。
  {
    const parent = new Map<string, string>();
    const find = (k: string): string => {
      let r = k;
      while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!;
      parent.set(k, r);
      return r;
    };
    const union = (a: string, b: string) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent.set(ra, rb);
    };
    const releaserKeyOf = new Map<string, string>(); // 部品ID → 手放す項目の key
    for (const rn of renames) releaserKeyOf.set(rn.partId, rn.key);
    for (const d of deletions) if (d.entity === "part") releaserKeyOf.set(d.targetId, d.key);
    const linkTaker = (key: string, code: string | null | undefined) => {
      const owner = appPartByCode.get(normCode(code ?? ""));
      const rk = owner ? releaserKeyOf.get(owner.id) : undefined;
      if (rk && rk !== key) union(key, rk);
    };
    for (const rn of renames) linkTaker(rn.key, rn.toCode);
    for (const sp of splits) linkTaker(sp.key, sp.internalCode);
    for (const np of newParts) linkTaker(np.key, np.internalCode);
    const size = new Map<string, number>();
    for (const k of parent.keys()) size.set(find(k), (size.get(find(k)) ?? 0) + 1);
    const groupOf = (k: string): string | undefined => (parent.has(k) && (size.get(find(k)) ?? 0) > 1 ? `code:${find(k)}` : undefined);
    for (const rn of renames) rn.codeGroup = groupOf(rn.key);
    for (const sp of splits) sp.codeGroup = groupOf(sp.key);
    for (const np of newParts) np.codeGroup = groupOf(np.key);
    for (const d of deletions) d.codeGroup = groupOf(d.key);
  }

  return {
    reflectUpdates,
    conflicts,
    newCategories,
    newParts,
    newVariants,
    reparents,
    splits,
    renames,
    deletions,
    stocktakes,
    stockins,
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
  return `${c.name}`;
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
    plan.newCategories.length +
    plan.newParts.length +
    plan.newVariants.length +
    plan.reparents.length +
    plan.splits.length +
    plan.renames.length +
    plan.deletions.length +
    plan.stocktakes.length +
    plan.stockins.length +
    plan.newMenus.length +
    plan.ambiguous.length +
    plan.errors.length +
    plan.removed.length
    // 並び順(reorder)は「未反映」には数えない（任意反映・opt-in のため）。
  );
}

export { workMenuSellPrice, workMenuCostPrice, workMenuProfit };
