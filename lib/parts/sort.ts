// 部品・売り方（仕入れ品番）の「自動の並び順」。アプリ部品一覧と金額表シートの部品タブで
// 同じ順に並べるための唯一の基準（server-only ではない・純ロジック）。手動の並べ替えは廃止。
//
// 並びのルール:
//   1. カテゴリ順: カテゴリ管理の並び（大→中→小 の sort_order 階層順）。カテゴリなしは最後。
//   2. 同カテゴリ内: 社内品番の自然順（数字は数値比較）。社内品番が空はカテゴリの最後→管理名順。
//   3. 部品内の売り方: 汎用（車種が空）を先頭、あとは仕入れ品番(part_number)の自然順（空は最後）。
//
// display_order（parts / variants）はもう使わない（列は残すが並びには用いない）。

import type { PartCategory, PartsInventory, PartsInventoryVariant } from "@/lib/types";

const CAT_LAST = 1_000_000; // カテゴリなし・階層が浅い部分の番兵（最後に回す）。

// カテゴリ id → [大, 中, 小] の sort_order 配列を返す関数を作る。
export function buildCategorySortKey(
  cats: PartCategory[],
): (categoryId: string | null) => number[] {
  const byId = new Map<string, { level: number; parent_id: string | null; sort_order: number }>();
  for (const c of cats) byId.set(c.id, { level: c.level, parent_id: c.parent_id, sort_order: c.sort_order });
  return (categoryId: string | null): number[] => {
    const byLevel: Record<number, number> = {};
    let cur = categoryId ? byId.get(categoryId) : undefined;
    let guard = 0;
    while (cur && guard++ < 5) {
      byLevel[cur.level] = cur.sort_order;
      cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
    }
    return [byLevel[1] ?? CAT_LAST, byLevel[2] ?? CAT_LAST, byLevel[3] ?? CAT_LAST];
  };
}

function compareNumArray(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

// 自然順（数字は数値として比較）。空は最後。例: FSPR-002 < FSPR-010。
function compareCode(a: string | null | undefined, b: string | null | undefined): number {
  const av = (a ?? "").trim();
  const bv = (b ?? "").trim();
  if (av === "" && bv === "") return 0;
  if (av === "") return 1; // 空は後ろ
  if (bv === "") return -1;
  return av.localeCompare(bv, "ja", { numeric: true, sensitivity: "base" });
}

// 部品の表示順で比較する関数を作る（カテゴリ順 → 社内品番の自然順 → 管理名）。
export function buildComparePartsForDisplay(
  cats: PartCategory[],
): (a: PartsInventory, b: PartsInventory) => number {
  const catKey = buildCategorySortKey(cats);
  return (a, b) => {
    const c = compareNumArray(catKey(a.category_id), catKey(b.category_id));
    if (c !== 0) return c;
    const ic = compareCode(a.internal_code, b.internal_code);
    if (ic !== 0) return ic;
    return (a.name ?? "").localeCompare(b.name ?? "", "ja", { numeric: true });
  };
}

export function sortPartsForDisplay(
  parts: PartsInventory[],
  cats: PartCategory[],
): PartsInventory[] {
  return [...parts].sort(buildComparePartsForDisplay(cats));
}

// 1部品の売り方（仕入れ品番行）の表示順: 汎用（車種空）先頭 → 仕入れ品番の自然順。
export function sortVariantsForDisplay(
  variants: PartsInventoryVariant[],
): PartsInventoryVariant[] {
  return [...variants].sort((a, b) => {
    const ag = (a.vehicle_tags ?? []).length === 0 ? 0 : 1;
    const bg = (b.vehicle_tags ?? []).length === 0 ? 0 : 1;
    if (ag !== bg) return ag - bg;
    return compareCode(a.part_number, b.part_number);
  });
}
