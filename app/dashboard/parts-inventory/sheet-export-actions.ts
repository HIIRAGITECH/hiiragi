"use server";

import { createClient } from "@/lib/supabase/server";
import { GoogleNotConnectedError } from "@/lib/google/drive";
import {
  BACKUP_TAB,
  LIST_TAB,
  MANAGED_TABS,
  type CellValue,
  type Column,
  colA1,
  createDatedTab,
  findOrCreatePriceSheet,
  getDriveAndSheets,
  isSheetsApiDisabled,
  readTabValues,
  writeHiddenTab,
  writeManagedTab,
  writeTableToSheet,
} from "@/lib/google/sheets";
import {
  MENU_COLS,
  PART_COLS,
  type SheetCol,
  type Snapshot,
  buildCatIndex,
  buildPlan,
  buildSnapshot,
  countUnapplied,
  parseBackupRows,
  partRowCells,
  snapshotToRows,
  SHOW_TRUE,
  SHOW_FALSE,
  DEL_VARIANT,
  DEL_PART,
  DEL_MENU,
} from "@/lib/google/price-sheet-model";
import { markupRateToPercent } from "@/lib/parts/pricing";
import { sortPartsForDisplay, sortVariantsForDisplay } from "@/lib/parts/sort";
import {
  workMenuCostPrice,
  workMenuProfit,
  workMenuSellPrice,
} from "@/lib/work-menus/pricing";
import { TRACK_FALSE, TRACK_TRUE } from "@/lib/parts/sheet-normalize";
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
  | { ok: true; url: string; partsRows: number; menuRows: number; multiple: boolean }
  // 未反映の変更ガード: 控えとシートが違う。force=true で再実行すると上書きする。
  | { ok: false; code: "needs_confirm"; url: string; unapplied: number }
  | { ok: false; code: ErrorCode; message: string };

export type InventoryResult =
  | { ok: true; url: string; tabTitle: string; partsRows: number; totalValuation: number }
  | { ok: false; code: ErrorCode; message: string };

type ErrorCode = "not_connected" | "sheets_disabled" | "invalid" | "error";

const SETTINGS_HINT = "先に「設定」画面で Google ドライブと連携してください。";

function jstDateTime(iso: string | Date): string {
  const d = typeof iso === "string" ? new Date(iso) : iso;
  if (Number.isNaN(d.getTime())) return "";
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

// 旧 inventory タブ用の軽量カテゴリパス（部品タブとは別に単一「カテゴリ」列で使う）。
type CatNode = { name: string; level: number; parent_id: string | null; sort_order: number };
function buildCatMap(cats: PartCategory[]): Map<string, CatNode> {
  const m = new Map<string, CatNode>();
  for (const c of cats) m.set(c.id, { name: c.name, level: c.level, parent_id: c.parent_id, sort_order: c.sort_order });
  return m;
}
function catNamesByLevel(id: string | null, map: Map<string, CatNode>) {
  const byLevel: Record<number, string> = {};
  let cur = id ? map.get(id) : undefined;
  let guard = 0;
  while (cur && guard++ < 5) {
    byLevel[cur.level] = cur.name;
    cur = cur.parent_id ? map.get(cur.parent_id) : undefined;
  }
  return { l1: byLevel[1] ?? "", l2: byLevel[2] ?? "", l3: byLevel[3] ?? "" };
}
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

// ── テナントの業務データ一括読み込み（RLS 通常クライアント・読み取りのみ） ──
async function loadData(supabase: Awaited<ReturnType<typeof createClient>>, userId: string) {
  const [partsRes, variantsRes, catsRes, menusRes, wcatsRes] = await Promise.all([
    supabase.from("parts_inventory").select("*").eq("user_id", userId).is("deleted_at", null),
    supabase.from("parts_inventory_variants").select("*").eq("user_id", userId).is("deleted_at", null),
    supabase.from("part_categories").select("*").eq("user_id", userId),
    supabase
      .from("work_menu_items")
      .select("*")
      .eq("user_id", userId)
      .is("deleted_at", null)
      .order("display_order", { ascending: true })
      .order("created_at", { ascending: true }),
    supabase.from("work_item_categories").select("*").eq("user_id", userId).is("deleted_at", null),
  ]);
  return {
    parts: (partsRes.data ?? []) as PartsInventory[],
    variants: (variantsRes.data ?? []) as PartsInventoryVariant[],
    cats: (catsRes.data ?? []) as PartCategory[],
    menus: (menusRes.data ?? []) as WorkMenuItem[],
    wcats: (wcatsRes.data ?? []) as WorkItemCategory[],
  };
}

// 部品行（自動の並び＝カテゴリ順→社内品番の自然順→管理名／売り方は汎用先頭→仕入れ品番。
// アプリ部品一覧と同じ基準＝lib/parts/sort）。売り方0件の部品も1行出す。
function buildPartRows(
  parts: PartsInventory[],
  variants: PartsInventoryVariant[],
  cats: PartCategory[],
): CellValue[][] {
  const catIndex = buildCatIndex(cats);
  const variantsByPart = new Map<string, PartsInventoryVariant[]>();
  for (const v of variants) {
    const arr = variantsByPart.get(v.part_id) ?? [];
    arr.push(v);
    variantsByPart.set(v.part_id, arr);
  }
  const sorted = sortPartsForDisplay(parts, cats);
  const rows: CellValue[][] = [];
  for (const p of sorted) {
    const vs = sortVariantsForDisplay(variantsByPart.get(p.id) ?? []);
    const list = vs.length > 0 ? vs : [null];
    for (const v of list) {
      rows.push(partRowCells(p, v, catIndex, jstDateTime));
    }
  }
  return rows;
}

function buildMenuRows(menus: WorkMenuItem[], wcats: WorkItemCategory[], parts: PartsInventory[]): CellValue[][] {
  const catName = new Map<string, string>();
  for (const c of wcats) catName.set(c.id, c.name);
  const partName = new Map<string, string>();
  for (const p of parts) partName.set(p.id, p.name);
  return menus.map((m) => [
    m.item_category_id ? catName.get(m.item_category_id) ?? "" : "",
    m.work_name,
    workMenuSellPrice(m),
    workMenuCostPrice(m),
    workMenuProfit(m),
    markupRateToPercent(m.markup_rate),
    TAX_LABEL[m.tax_category] ?? m.tax_category,
    m.linked_part_id ? partName.get(m.linked_part_id) ?? "" : "",
    "", // 削除（操作列・書き出し時は常に空）
    m.id,
    jstDateTime(m.updated_at),
  ]);
}

// model の SheetCol を sheets.ts の Column（ドロップダウンのレンジ参照つき）に変換。
function toSheetColumns(cols: SheetCol[], ranges: Record<string, string | null>): Column[] {
  return cols.map((c) => ({
    header: c.header,
    kind: c.kind,
    hidden: c.hidden,
    protected: c.protected,
    dropdownRange: c.dropdown ? ranges[c.dropdown] ?? undefined : undefined,
  }));
}

// ── ① スプレッドシートを最新にする ─────────────────────────────────
export async function refreshPriceSheet(force = false): Promise<RefreshResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, code: "error", message: "認証エラー: 再度ログインしてください。" };

  try {
    const { drive, sheets } = await getDriveAndSheets(user.id);
    const { spreadsheetId, url, multiple } = await findOrCreatePriceSheet(drive, sheets);

    const data = await loadData(supabase, user.id);
    const catIndex = buildCatIndex(data.cats);

    // ── 未反映の変更ガード（A-4） ──
    // 控えがあり、現在のシートが控えと違う（反映すべき変更がある）なら、force でない限り上書きしない。
    if (!force) {
      const base = await readBackup(sheets, spreadsheetId);
      if (base) {
        const [partVals, menuVals] = await Promise.all([
          readTabValues(sheets, spreadsheetId, MANAGED_TABS.parts),
          readTabValues(sheets, spreadsheetId, MANAGED_TABS.workMenus),
        ]);
        const plan = buildPlan({
          headersPart: partVals[0] ?? [],
          rowsPart: partVals.slice(1),
          headersMenu: menuVals[0] ?? [],
          rowsMenu: menuVals.slice(1),
          base,
          parts: data.parts,
          variants: data.variants,
          menus: data.menus,
          catIndex,
          workCats: data.wcats,
          url,
          multiple,
        });
        const unapplied = countUnapplied(plan);
        if (unapplied > 0) return { ok: false, code: "needs_confirm", url, unapplied };
      }
    }

    const partRows = buildPartRows(data.parts, data.variants, data.cats);
    const menuRows = buildMenuRows(data.menus, data.wcats, data.parts);

    // ── _リスト（ドロップダウン選択肢） ──
    const workCatNames = data.wcats.map((c) => c.name);
    const listCols: { header: string; values: string[] }[] = [
      { header: "在庫を追跡", values: [TRACK_TRUE, TRACK_FALSE] }, // A
      { header: "明細に出す", values: [SHOW_TRUE, SHOW_FALSE] }, // B
      { header: "税区分", values: ["課税", "車検非課税"] }, // C
      { header: "カテゴリ(大)", values: catIndex.bigNames }, // D
      { header: "カテゴリ(中)", values: catIndex.midNames }, // E
      { header: "カテゴリ(小)", values: catIndex.smallNames }, // F
      { header: "作業カテゴリ", values: workCatNames }, // G
      { header: "削除(部品)", values: [DEL_VARIANT, DEL_PART] }, // H
      { header: "削除(メニュー)", values: [DEL_MENU] }, // I
    ];
    const maxLen = Math.max(...listCols.map((c) => c.values.length), 0);
    const listMatrix: CellValue[][] = [listCols.map((c) => c.header)];
    for (let r = 0; r < maxLen; r++) listMatrix.push(listCols.map((c) => c.values[r] ?? ""));
    await writeHiddenTab(sheets, spreadsheetId, LIST_TAB, listMatrix);

    const rangeFor = (colIdx: number, len: number): string | null =>
      len > 0 ? `${LIST_TAB}!$${colA1(colIdx)}$2:$${colA1(colIdx)}$${1 + len}` : null;
    const ranges: Record<string, string | null> = {
      track: rangeFor(0, 2),
      show: rangeFor(1, 2),
      tax: rangeFor(2, 2),
      partCatBig: rangeFor(3, catIndex.bigNames.length),
      partCatMid: rangeFor(4, catIndex.midNames.length),
      partCatSmall: rangeFor(5, catIndex.smallNames.length),
      workCat: rangeFor(6, workCatNames.length),
      partDelete: rangeFor(7, 2),
      menuDelete: rangeFor(8, 1),
    };

    // ── 説明タブ（全面・警告のみ保護） ──
    await writeManagedTab(sheets, spreadsheetId, {
      title: MANAGED_TABS.description,
      protectWholeSheet: true,
      headerLines: [
        "HIIRAGI 金額表",
        `最終更新: ${jstDateTime(new Date())}（日本時間）`,
        "",
        "【まず覚えること（3つ）】",
        "① シートを触る前に、アプリで「スプレッドシートを最新にする」を押す",
        "② シートを直したら、アプリで「シートから反映」を押し、確認画面で「この内容で取り込む」",
        "③ 消したいときは行を消さずに「削除」列で選ぶ（行を消してもアプリからは消えません）",
        "",
        "【ボタンの向き】",
        "・スプレッドシートを最新にする … アプリ → シート（シートをアプリの今の内容で書き直します）",
        "・シートから反映 … シート → アプリ（確認画面で「この内容で取り込む」を押すまで保存されません）",
        "・シートに未反映の変更があるまま「最新にする」を押すと、確認が出ます。",
        "",
        "【タブ】",
        "・部品 … 1行＝1つの仕入れ品番（売り方）。社内品番が同じ行が1つの部品です。",
        "・作業メニュー … 作業メニューの売値・原価・粗利・掛率。",
        "・在庫_YYYY-MM-DD … 「決算在庫を書き出す」で作る、基準日の在庫。上書きしません。",
        "・ご自身で追加したタブには触りません。",
        "",
        "【自動で決まる列（編集すると警告が出ます）】",
        "・部品タブの原価・業販価格・在庫数・確保数、作業メニュータブの粗利・紐づく部品名、見えない列（ID・更新日時）は自動です。編集しても取り込まれません。",
        "・原価（部品タブ）＝その部品の仕入れ値のいちばん安いもの。業販価格＝定価×掛率。",
        "",
        "【社内品番は部品の「名札」です】",
        "・同じ社内品番の行＝同じ部品。仕入れ先や車種が違う品番も、同じ部品ならまとめられます。",
        "・新しい部品は、一番下の空いた行に書きます。社内品番を空欄にすると、反映時に自動で番号が付きます。",
        "　※ほかの行をコピーして使わないでください（右端の見えない列に元の部品の情報が残り、その部品の仲間として扱われます）。",
        "・すでにある行の社内品番を空欄にしても、番号は消えません（今の番号のまま）。",
        "・すでにある行の社内品番を、別の部品が使っている番号に書き換える → その行をその部品へ移します（付け替え）。",
        "・番号の入れ替え・ずらし（例：001⇔003、001→004→006→001）は、関係する部品の番号をまとめて書き換えて1回の反映でできます。元の持ち主が番号を手放していれば「社内品番の変更」になります。",
        "・1つの部品の一部の行だけ新しい番号にすると、その行が新しい部品として分かれます。",
        "・削除した部品の番号は、また使えます。",
        "・番号は重複できません。カテゴリの記号（HTRS など）は、アプリのカテゴリ管理で決めます。",
        "",
        "【車種】",
        "・1つの仕入れ品番が複数の車種に使えるときは、1つのセルに「、」で区切って書きます（例：GSX-R1000R、GSX-R600）。",
        "・車種が空の行（全車種共通）は、1部品に1行までです。",
        "",
        "【並び順】",
        "・並び順は自動です：カテゴリ（カテゴリ管理の順）→ 社内品番の順。1つの部品の中では、全車種共通の行が先頭、そのあと仕入れ品番の順です。",
        "・シートで行を並べ替えても、取り込みでは無視されます。順番を変えたいときは社内品番を変えてください。",
        "",
        "【カテゴリ・削除・棚卸・入庫】",
        "・カテゴリ（大／中／小）にリストに無い名前を書くと、反映時に新しいカテゴリを作ります（3階層まで）。",
        "・「削除」列 … 部品：『仕入れ品番を削除』でその行の売り方を、『部品ごと削除』で部品を削除。作業メニュー：『削除』でそのメニューを削除。",
        "・「棚卸数」列 … 実際の在庫数を書くと、在庫数をその数に合わせます（差を棚卸として記録）。",
        "・「入庫数」列 … 入ってきた数を書くと、在庫数に足します（仕入れ値を単価として記録）。",
        "・同じ部品に棚卸数と入庫数を両方書くと、確認が出ます。",
        "",
        "【困ったとき】",
        "・確認画面に赤い「要確認」が出たら、直すまで取り込めません。その時点では何も変わっていないので安心してください。",
        "・「付け替え」と出て意図と違うときは「やめる」を押してください。",
        "・見えない列（ID・更新日時）は消したり書き換えたりしないでください。",
      ],
    });

    // ── 部品タブ ──
    await writeManagedTab(sheets, spreadsheetId, {
      title: MANAGED_TABS.parts,
      columns: toSheetColumns(PART_COLS, ranges),
      rows: partRows,
      freezeHeaderRow: true,
    });

    // ── 作業メニュータブ ──
    await writeManagedTab(sheets, spreadsheetId, {
      title: MANAGED_TABS.workMenus,
      columns: toSheetColumns(MENU_COLS, ranges),
      rows: menuRows,
      freezeHeaderRow: true,
    });

    // ── _控え（スナップショット＝3者比較の base・1行=1件で保存） ──
    const snapshot = buildSnapshot(data.parts, data.variants, data.menus, new Date().toISOString());
    await writeHiddenTab(sheets, spreadsheetId, BACKUP_TAB, snapshotToRows(snapshot));

    return { ok: true, url, partsRows: partRows.length, menuRows: menuRows.length, multiple };
  } catch (e) {
    const { code, message } = toErrorResult(e);
    return { ok: false, code, message };
  }
}

// _控え タブ（1行=1件）を読む。無い/壊れていれば null（＝第1段で作ったシート等→ガードなし＝素通りで作り直す）。
async function readBackup(
  sheets: Awaited<ReturnType<typeof getDriveAndSheets>>["sheets"],
  spreadsheetId: string,
): Promise<Snapshot | null> {
  const vals = await readTabValues(sheets, spreadsheetId, BACKUP_TAB);
  return parseBackupRows(vals);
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

export async function exportInventorySheet(baseDate: string): Promise<InventoryResult> {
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
  if (!user) return { ok: false, code: "error", message: "認証エラー: 再度ログインしてください。" };

  try {
    const { drive, sheets } = await getDriveAndSheets(user.id);
    const { spreadsheetId, url } = await findOrCreatePriceSheet(drive, sheets);

    const { data: partsData } = await supabase
      .from("parts_inventory")
      .select("*")
      .eq("user_id", user.id)
      .lte("created_at", boundaryIso);
    const parts = ((partsData ?? []) as PartsInventory[]).filter(
      (p) => p.deleted_at === null || p.deleted_at > boundaryIso,
    );

    const { data: catsData } = await supabase.from("part_categories").select("*").eq("user_id", user.id);
    const catMap = buildCatMap((catsData ?? []) as PartCategory[]);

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
        qtyByPart.set(mv.part_id, (qtyByPart.get(mv.part_id) ?? 0) + Number(mv.quantity));
      }
      if (chunk.length < PAGE) break;
      from += PAGE;
    }

    const sortedParts = [...parts].sort((a, b) => {
      const c = compareNumArray(catSortKey(a.category_id, catMap), catSortKey(b.category_id, catMap));
      if (c !== 0) return c;
      return a.display_order - b.display_order || a.created_at.localeCompare(b.created_at);
    });

    let totalValuation = 0;
    const rows: CellValue[][] = sortedParts.map((p) => {
      const { l1, l2, l3 } = catNamesByLevel(p.category_id, catMap);
      const catPath = [l1, l2, l3].filter(Boolean).join(" / ");
      const qty = qtyByPart.get(p.id) ?? 0;
      const cost = Number(p.cost_price);
      const valuation = p.track_stock ? Math.round(qty * cost) : null;
      if (valuation != null) totalValuation += valuation;
      return [catPath, p.name, p.external_code ?? "", p.track_stock ? "する" : "しない", qty, cost, valuation, "", "", p.id];
    });

    const footer: CellValue[] = new Array(INVENTORY_COLUMNS.length).fill("");
    footer[1] = "評価額合計（追跡する部品のみ）";
    footer[6] = totalValuation;
    rows.push(footer);

    const { title, sheetId } = await createDatedTab(sheets, spreadsheetId, `在庫_${baseDate}`);
    await writeTableToSheet(sheets, spreadsheetId, sheetId, title, {
      headerLines: [
        `決算在庫　基準日: ${baseDate} 23:59:59（日本時間）`,
        `書き出し日時: ${jstDateTime(new Date())}（日本時間）`,
        "単価は書き出し時点の原価です。「在庫を追跡」しない部品の在庫数・評価額は参考値です。",
      ],
      columns: INVENTORY_COLUMNS,
      rows,
    });

    return { ok: true, url, tabTitle: title, partsRows: sortedParts.length, totalValuation };
  } catch (e) {
    const { code, message } = toErrorResult(e);
    return { ok: false, code, message };
  }
}
