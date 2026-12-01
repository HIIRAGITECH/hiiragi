"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { formatYen } from "@/lib/format";
import type {
  PartCategory,
  PartsInventory,
  PartsInventoryVariant,
} from "@/lib/types";
import CategoryFilterTree, { UNCATEGORIZED } from "./category-filter-tree";
import {
  adjustStock,
  duplicatePart,
  registerStockIn,
  restorePart,
  softDeletePart,
} from "./actions";

function normalize(s: string): string {
  return s.toLowerCase().normalize("NFKC");
}

// "untracked" = 在庫を追跡しない部品（track_stock=false）。在庫数は表示するが発注点判定の対象外にし、
// 欠品/要発注バッジも付けない（現場の「買ってすぐ使う」部品が常時欠品表示になるのを避けるため）。
type StockStatus = "untracked" | "out" | "low" | "ok";
function stockStatus(r: PartsInventory): StockStatus {
  if (!r.track_stock) return "untracked";
  if (r.stock_quantity <= 0) return "out";
  if (r.stock_quantity <= r.reorder_point) return "low";
  return "ok";
}

// 発注が必要（＝要発注/欠品バッジ・アラート・「発注が必要なものだけ」フィルタの対象）か。
// 追跡しない部品(untracked)は在庫数がマイナスでも対象外。
function needsReorder(r: PartsInventory): boolean {
  const s = stockStatus(r);
  return s === "out" || s === "low";
}

type Props = {
  rows: PartsInventory[];
  includeDeleted?: boolean;
  // 二階建て化: 各部品にぶら下がる価格バリアント（全車種共通→車種別の順）。表示・検索に使う。
  variantsByPart?: Record<string, PartsInventoryVariant[]>;
  // 部品カテゴリ 段階3: テナントの全カテゴリ（左ツリー描画＋子孫解決用）。
  categories?: PartCategory[];
  // 選択中カテゴリ（URL ?category）。null=すべて表示 / "none"=未分類 / uuid=カテゴリ。
  selectedCategory?: string | null;
  // 商品画像（2026-09-09）: 各部品の代表画像の署名付きURL。キーが無い部品はプレースホルダー表示。
  // 署名はサーバー側（page.tsx → lib/parts/images-server）で発行済み。ここでは表示するだけ。
  thumbnailByPart?: Record<string, string>;
};

type StockDialog =
  | { kind: "in"; row: PartsInventory }
  | { kind: "adjust"; row: PartsInventory };

export default function PartsInventoryTable({
  rows,
  includeDeleted,
  variantsByPart = {},
  categories = [],
  selectedCategory = null,
  thumbnailByPart = {},
}: Props) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [onlyReorder, setOnlyReorder] = useState(false);
  // 「追跡する部品のみ」フィルタ（track_stock=true の EC 販売用部品などに絞る）。
  const [onlyTracked, setOnlyTracked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<StockDialog | null>(null);
  // 売り方（仕入れ品番行）の開閉。部品id→true/false のユーザー操作のみ保持（既定は下の defaultOpen）。
  // ページを開き直すと空に戻る＝たたんだ状態から（保存はしない）。
  const [openMap, setOpenMap] = useState<Record<string, boolean>>({});

  const q = query.trim();

  // 検索語が売り方の中身（仕入れ品番・車種・メーカー・売り方メモ）に一致した部品→一致した売り方id集合。
  // これにヒットした部品は「最初から開く」＋一致行を目立たせる。
  const variantMatches = useMemo(() => {
    const map = new Map<string, Set<string>>();
    if (q === "") return map;
    const needle = normalize(q);
    for (const r of rows) {
      const set = new Set<string>();
      for (const v of variantsByPart[r.id] ?? []) {
        const hay = normalize(
          `${v.part_number ?? ""} ${(v.vehicle_tags ?? []).join(" ")} ${v.maker ?? ""} ${v.note ?? ""}`,
        );
        if (hay.includes(needle)) set.add(v.id);
      }
      if (set.size > 0) map.set(r.id, set);
    }
    return map;
  }, [rows, variantsByPart, q]);

  // 並び順は自動（サーバーが「カテゴリ順→社内品番→管理名」で並べて渡す）。手動並べ替えは廃止。

  const reorderCount = useMemo(
    () => rows.filter((r) => r.deleted_at === null && needsReorder(r)).length,
    [rows],
  );

  // 部品カテゴリ 段階3: 親→子のマップ（子孫解決＝方式② と件数バッジの共通土台）。
  const childrenOf = useMemo(() => {
    const map = new Map<string | null, PartCategory[]>();
    for (const c of categories) {
      const arr = map.get(c.parent_id) ?? [];
      arr.push(c);
      map.set(c.parent_id, arr);
    }
    return map;
  }, [categories]);

  // 選択カテゴリの「子孫id集合（自ノード含む）」。大分類を選ぶと配下の中・小すべてを含む。
  // すべて表示(null)・未分類("none")のときは集合を使わないので null。
  const descendantSet = useMemo(() => {
    if (!selectedCategory || selectedCategory === UNCATEGORIZED) return null;
    const set = new Set<string>();
    const walk = (id: string) => {
      set.add(id);
      for (const child of childrenOf.get(id) ?? []) walk(child.id);
    };
    walk(selectedCategory);
    return set;
  }, [selectedCategory, childrenOf]);

  // 件数バッジ（子孫含む）。母集合は表示中の行セット(rows=include_deleted 状態を尊重)。
  // 検索・発注フィルタには連動させない（登録件数の意味を保ち、クリックでちらつかせない）。
  const { countOf, noneCount } = useMemo(() => {
    const direct = new Map<string, number>();
    let noneCount = 0;
    for (const r of rows) {
      if (r.category_id) direct.set(r.category_id, (direct.get(r.category_id) ?? 0) + 1);
      else noneCount += 1;
    }
    const countOf = new Map<string, number>();
    const calc = (id: string): number => {
      let n = direct.get(id) ?? 0;
      for (const child of childrenOf.get(id) ?? []) n += calc(child.id);
      countOf.set(id, n);
      return n;
    };
    for (const root of childrenOf.get(null) ?? []) calc(root.id);
    return { countOf, noneCount };
  }, [rows, childrenOf]);

  const filtered = useMemo(() => {
    let list = rows;
    if (onlyReorder) list = list.filter((r) => needsReorder(r));
    if (onlyTracked) list = list.filter((r) => r.track_stock);
    // カテゴリ絞り込み（方式②の述語）。未分類は category_id IS NULL、それ以外は子孫集合に含む部品。
    if (selectedCategory === UNCATEGORIZED) {
      list = list.filter((r) => r.category_id === null);
    } else if (descendantSet) {
      list = list.filter((r) => r.category_id !== null && descendantSet.has(r.category_id));
    }
    if (q) {
      const needle = normalize(q);
      list = list.filter(
        (r) =>
          normalize(`${r.name} ${r.display_name ?? ""} ${r.supplier ?? ""}`).includes(needle) ||
          variantMatches.has(r.id),
      );
    }
    return list;
  }, [rows, q, onlyReorder, onlyTracked, variantMatches, selectedCategory, descendantSet]);

  // 検索・フィルタ中かどうか（件数テキストの出し分けに使う）。並びは常に自動。
  const isFiltering =
    onlyReorder ||
    onlyTracked ||
    query.trim().length > 0 ||
    selectedCategory !== null;
  const displayRows = filtered;

  // 売り方（仕入れ品番行）の開閉。2件以上の部品だけ「たたむ」対象。
  const isCollapsible = (id: string) => (variantsByPart[id]?.length ?? 0) >= 2;
  // 既定: 検索で売り方がヒットした部品は開く。それ以外はたたむ。ユーザー操作(openMap)が最優先。
  const defaultOpen = (id: string) => variantMatches.has(id);
  const isOpen = (id: string) => openMap[id] ?? defaultOpen(id);
  function setAllExpanded(open: boolean) {
    const next: Record<string, boolean> = {};
    for (const r of displayRows) if (isCollapsible(r.id)) next[r.id] = open;
    setOpenMap(next);
  }
  function toggleOpen(id: string) {
    setOpenMap((prev) => ({ ...prev, [id]: !(prev[id] ?? defaultOpen(id)) }));
  }

  async function handleDelete(row: PartsInventory) {
    if (
      !confirm(
        `「${row.name}」を非表示にします。よろしいですか？\n（後から復元できます）`,
      )
    ) {
      return;
    }
    setBusy(true);
    const r = await softDeletePart(row.id);
    setBusy(false);
    if ("error" in r) alert(r.error);
    else router.refresh();
  }

  async function handleRestore(id: string) {
    setBusy(true);
    const r = await restorePart(id);
    setBusy(false);
    if ("error" in r) {
      alert(r.error);
      return;
    }
    // 社内品番が使用中で空にした場合は知らせる（復元自体は成功している）。
    if (r.notice) alert(r.notice);
    router.refresh();
  }

  return (
    <>
      <div className="flex flex-1 min-h-0">
        {/* 左: カテゴリツリー（カテゴリ未登録テナントは非表示＝従来どおり右一覧のみ）。 */}
        {categories.length > 0 && (
          <aside className="w-56 shrink-0 overflow-auto border-r border-[var(--color-line)] bg-[var(--color-paper)] px-4 py-4">
            <CategoryFilterTree
              categories={categories}
              selected={selectedCategory}
              countOf={countOf}
              allCount={rows.length}
              noneCount={noneCount}
            />
          </aside>
        )}

        {/* 右: 検索/フィルタ＋一覧（既存構造そのまま）。 */}
        <div className="flex flex-1 min-w-0 flex-col min-h-0">
          {/* 検索 + フィルタ */}
          <div className="border-b border-[var(--color-line)] bg-[var(--color-paper)] px-4 sm:px-8 py-4 flex flex-wrap items-center gap-4">
        <div className="wos-search max-w-[480px]">
          <span className="wos-ico">⌕</span>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="部品名・品番・仕入先で検索…"
          />
        </div>
        <span className="text-xs text-[var(--color-ink-light)] tracking-widest">
          {isFiltering
            ? `${rows.length} 件中 ${filtered.length} 件`
            : `登録件数 ${rows.length} 件`}
        </span>
        <span
          className={`wos-chip ${onlyReorder ? "active" : ""}`}
          onClick={() => setOnlyReorder((v) => !v)}
        >
          発注が必要なものだけ
          {reorderCount > 0 && <span className="wos-ct">{reorderCount}</span>}
        </span>
        <span
          className={`wos-chip ${onlyTracked ? "active" : ""}`}
          onClick={() => setOnlyTracked((v) => !v)}
        >
          追跡する部品のみ
        </span>
        {/* 仕入れ品番（売り方）の一括開閉。2件以上ある部品だけ対象。 */}
        <span className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setAllExpanded(true)}
            className="wos-btn-ghost wos-btn-xs"
          >
            すべて開く
          </button>
          <button
            type="button"
            onClick={() => setAllExpanded(false)}
            className="wos-btn-ghost wos-btn-xs"
          >
            すべてたたむ
          </button>
        </span>
        <label className="text-xs text-[var(--color-ink-mid)] flex items-center gap-2 ml-auto cursor-pointer">
          <input
            type="checkbox"
            checked={!!includeDeleted}
            onChange={(e) => {
              const url = new URL(window.location.href);
              if (e.target.checked) url.searchParams.set("include_deleted", "1");
              else url.searchParams.delete("include_deleted");
              router.push(url.pathname + url.search);
            }}
          />
          非表示を含める
        </label>
      </div>

      {reorderCount > 0 && !includeDeleted && (
        <div className="px-4 sm:px-8 pt-4">
          <p className="wos-alert warn">⚠ 発注が必要: {reorderCount} 件</p>
        </div>
      )}

      <div className="flex-1 overflow-auto bg-[var(--color-cream)]">
        <div className="px-4 sm:px-8 py-6">
          {displayRows.length === 0 ? (
            <div className="wos-card text-center py-12 text-sm text-[var(--color-ink-light)]">
              {isFiltering
                ? "該当する部品が見つかりません。"
                : "部品が登録されていません。"}
            </div>
          ) : (
            <table className="w-full border-collapse bg-[var(--color-paper)] border border-[var(--color-line)]">
              <thead>
                <tr className="border-b-2 border-[var(--color-line-strong)] bg-[var(--color-cream)]">
                  <th className="wos-th w-16 text-center">画像</th>
                  <th className="wos-th">部品名</th>
                  <th className="wos-th right">原価</th>
                  <th className="wos-th right">在庫</th>
                  <th className="wos-th">状態</th>
                  <th className="wos-th right w-60">操作</th>
                </tr>
              </thead>
              {displayRows.map((r) => (
                <PartBody
                  key={r.id}
                  r={r}
                  variants={variantsByPart[r.id] ?? []}
                  thumbnailUrl={thumbnailByPart[r.id] ?? null}
                  busy={busy}
                  open={isOpen(r.id)}
                  matchedVariantIds={variantMatches.get(r.id) ?? null}
                  onToggleOpen={() => toggleOpen(r.id)}
                  onStockIn={(row) => setDialog({ kind: "in", row })}
                  onAdjust={(row) => setDialog({ kind: "adjust", row })}
                  onDelete={handleDelete}
                  onRestore={handleRestore}
                />
              ))}
            </table>
          )}
        </div>
        </div>
        </div>
      </div>

      {dialog?.kind === "in" && (
        <StockInModal
          row={dialog.row}
          onClose={() => setDialog(null)}
          onDone={() => {
            setDialog(null);
            router.refresh();
          }}
        />
      )}
      {dialog?.kind === "adjust" && (
        <StockAdjustModal
          row={dialog.row}
          onClose={() => setDialog(null)}
          onDone={() => {
            setDialog(null);
            router.refresh();
          }}
        />
      )}
    </>
  );
}

// 1部品 = 1 <tbody>（本体行＋ぶら下がり価格行）。並び順は自動（サーバーが決定）。
function PartBody({
  r,
  variants,
  thumbnailUrl,
  busy,
  open,
  matchedVariantIds,
  onToggleOpen,
  onStockIn,
  onAdjust,
  onDelete,
  onRestore,
}: {
  r: PartsInventory;
  variants: PartsInventoryVariant[];
  thumbnailUrl: string | null;
  busy: boolean;
  // 売り方が2件以上のとき、開いているか（1件以下は常時表示でこの値は無視）。
  open: boolean;
  // 検索で一致した売り方id（目立たせる）。検索していない/一致なしは null。
  matchedVariantIds: Set<string> | null;
  onToggleOpen: () => void;
  onStockIn: (row: PartsInventory) => void;
  onAdjust: (row: PartsInventory) => void;
  onDelete: (row: PartsInventory) => void;
  onRestore: (id: string) => void;
}) {
  const deleted = r.deleted_at !== null;
  const status = stockStatus(r);

  return (
    <tbody
      className={`border-b border-[var(--color-line)] ${
        deleted ? "opacity-50" : ""
      } hover:bg-[var(--color-cream)]`}
    >
      <tr>
        <td className="wos-td align-top">
          <Thumbnail url={thumbnailUrl} name={r.name} />
        </td>
        <td className="wos-td align-top">
          {deleted ? (
            <span className="font-semibold">{r.name}</span>
          ) : (
            <Link
              href={`/dashboard/parts-inventory/${r.id}/edit`}
              className="font-semibold text-[var(--color-ink)] hover:underline"
            >
              {r.name}
            </Link>
          )}
          {deleted && (
            <span className="ml-2 text-[10px] px-1.5 py-0.5 border border-[var(--color-line)] text-[var(--color-ink-light)]">
              非表示
            </span>
          )}
          {r.internal_code && (
            <span
              className="ml-2 text-[10px] px-1.5 py-0.5 border border-[var(--color-accent)] text-[var(--color-accent)]"
              title="社内品番（自動採番）"
            >
              {r.internal_code}
            </span>
          )}
          {!r.display_name && (
            <span
              className="ml-2 text-[10px] px-1.5 py-0.5 border border-[var(--color-warn)] text-[var(--color-warn)]"
              title="表示名が未設定です（編集で入力してください）"
            >
              表示名なし
            </span>
          )}
          {r.display_name && r.display_name !== r.name && (
            <div className="mt-0.5 text-xs text-[var(--color-ink-light)]">
              表示名: {r.display_name}
            </div>
          )}
          {r.supplier && (
            <div className="mt-0.5 text-xs text-[var(--color-ink-light)]">
              仕入先: {r.supplier}
            </div>
          )}
        </td>
        <td className="wos-td num right align-top">{formatYen(r.cost_price)}</td>
        <td className="wos-td num right font-semibold align-top">
          {r.stock_quantity}
          {r.unit ? (
            <span className="ml-0.5 text-xs font-normal text-[var(--color-ink-light)]">
              {r.unit}
            </span>
          ) : null}
        </td>
        <td className="wos-td align-top">
          <StatusBadge status={status} />
        </td>
        <td className="wos-td align-top">
          {deleted ? (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => onRestore(r.id)}
                disabled={busy}
                className="wos-btn-ghost wos-btn-xs"
              >
                復元
              </button>
            </div>
          ) : (
            <div className="flex flex-wrap justify-end gap-1">
              <button
                type="button"
                onClick={() => onStockIn(r)}
                disabled={busy}
                className="wos-btn wos-btn-xs"
              >
                入庫
              </button>
              <button
                type="button"
                onClick={() => onAdjust(r)}
                disabled={busy}
                className="wos-btn-ghost wos-btn-xs"
              >
                棚卸
              </button>
              <Link
                href={`/dashboard/parts-inventory/${r.id}/edit`}
                className="wos-btn-ghost wos-btn-xs"
              >
                編集
              </Link>
              <form action={duplicatePart}>
                <input type="hidden" name="id" value={r.id} />
                <button type="submit" className="wos-btn-ghost wos-btn-xs">
                  複製
                </button>
              </form>
              <button
                type="button"
                onClick={() => onDelete(r)}
                disabled={busy}
                className="wos-btn-danger wos-btn-xs"
              >
                削除
              </button>
            </div>
          )}
        </td>
      </tr>
      {/* ぶら下がり価格（表示のみ・編集は編集画面で）。列数は 画像/部品名/原価/在庫/状態/操作 = 6。
          先頭の画像列ぶんを空けて、部品名の下に価格をぶら下げる。
          売り方0件＝何も出さない。1件＝そのまま表示。2件以上＝要約1行でたたみ、押すと開く。 */}
      {variants.length > 0 && (
        <tr>
          <td className="border-b border-[var(--color-line)]" />
          <td
            colSpan={5}
            className="border-b border-[var(--color-line)] px-3 pb-2 pt-0"
          >
            <PriceHangers
              variants={variants}
              collapsible={variants.length >= 2}
              open={open}
              matchedVariantIds={matchedVariantIds}
              onToggle={onToggleOpen}
            />
          </td>
        </tr>
      )}
    </tbody>
  );
}

// 最安の仕入れ値（無ければ null）。要約表示・★最安 の両方で使う。
function minCostOf(variants: PartsInventoryVariant[]): number | null {
  const costs = variants
    .map((v) => (v.cost_price == null ? null : Number(v.cost_price)))
    .filter((c): c is number => c != null);
  return costs.length > 0 ? Math.min(...costs) : null;
}

// 代表画像のサムネイル。画像が無い部品はプレースホルダー（枠だけの箱）を出し、
// 行の高さが画像あり/なしでガタつかないようにする。
function Thumbnail({ url, name }: { url: string | null; name: string }) {
  return (
    <div className="flex h-12 w-12 items-center justify-center overflow-hidden border border-[var(--color-line)] bg-[var(--color-cream)]">
      {url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={url}
          alt={name}
          loading="lazy"
          className="h-full w-full object-contain"
        />
      ) : (
        <span
          aria-hidden="true"
          className="text-base text-[var(--color-ink-light)] opacity-40"
          title="画像なし"
        >
          ▤
        </span>
      )}
    </div>
  );
}

// 部品にぶら下がる価格の小さなリスト。全車種共通（車種空）→ 車種別。表示のみ。
//   collapsible=true（売り方2件以上）: 普段は要約1行にたたみ、押すと全売り方を開く。
//   検索で一致した売り方（matchedVariantIds）は背景を付けて目立たせる。
function PriceHangers({
  variants,
  collapsible,
  open,
  matchedVariantIds,
  onToggle,
}: {
  variants: PartsInventoryVariant[];
  collapsible: boolean;
  open: boolean;
  matchedVariantIds: Set<string> | null;
  onToggle: () => void;
}) {
  // 段階4: 1階原価＝有効な売り方の仕入れ値の最安値。その行に目印を付ける。
  const minCost = minCostOf(variants);

  // 2件以上のときは「要約1行（押すと開閉）」。1件のときはそのまま並べる。
  const showSummary = collapsible;
  const summary = (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      className="flex w-full items-center gap-2 py-2 text-left text-xs text-[var(--color-ink-mid)] hover:text-[var(--color-ink)]"
    >
      <span className="text-[var(--color-ink-light)]">{open ? "▲" : "▼"}</span>
      <span className="font-medium text-[var(--color-ink)]">
        仕入れ品番 {variants.length}件
      </span>
      {minCost != null && (
        <span className="text-[var(--color-ink-light)]">（最安 {formatYen(minCost)}）</span>
      )}
    </button>
  );

  if (showSummary && !open) {
    return summary;
  }

  const rows = (
    <div className="flex flex-col gap-0.5">
      {variants.map((v) => {
        const isGeneral = v.vehicle_tags.length === 0;
        const bulk =
          v.list_price != null && v.markup_rate != null
            ? Math.round(v.list_price * v.markup_rate)
            : null;
        const cost = v.cost_price == null ? null : Number(v.cost_price);
        const isCheapest = minCost != null && cost != null && cost === minCost;
        const isMatch = matchedVariantIds?.has(v.id) ?? false;
        return (
          <div
            key={v.id}
            className={`flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-[var(--color-ink-mid)] ${
              isMatch ? "rounded bg-amber-100 px-1 -mx-1" : ""
            }`}
          >
            {isMatch && (
              <span
                className="text-[10px] font-medium text-[var(--color-accent)]"
                title="検索に一致した売り方"
              >
                一致
              </span>
            )}
            <span
              className={`inline-block min-w-[7rem] ${
                isGeneral
                  ? "font-medium text-[var(--color-ink)]"
                  : "text-[var(--color-ink)]"
              }`}
            >
              {isGeneral ? "全車種共通" : v.vehicle_tags.join("・")}
            </span>
            <span className="text-[var(--color-ink-light)]">
              仕入れ品番 {v.part_number ?? "—"}
            </span>
            <span>
              仕入れ値 {cost != null ? formatYen(cost) : "—"}
              {isCheapest ? (
                <span
                  className="ml-1 text-[10px] text-[var(--color-accent)]"
                  title="この仕入れ値が最安値＝部品の原価になります"
                >
                  ★最安
                </span>
              ) : null}
            </span>
            <span>
              定価 {v.list_price != null ? formatYen(v.list_price) : "—"}
            </span>
            <span>
              掛率{" "}
              {v.markup_rate != null
                ? `${Math.round(v.markup_rate * 1000) / 10}%`
                : "—"}
            </span>
            <span>業販 {bulk != null ? formatYen(bulk) : "—"}</span>
          </div>
        );
      })}
    </div>
  );

  // 2件以上（collapsible）で開いているとき: 要約（押すと閉じる）＋全売り方。
  // 1件のとき: 行だけ（たたまない）。
  return showSummary ? (
    <div>
      {summary}
      {rows}
    </div>
  ) : (
    rows
  );
}

function StatusBadge({ status }: { status: StockStatus }) {
  if (status === "untracked") {
    // 追跡しない部品。在庫数は表示するが警告色は付けない（グレーの中立バッジ）。
    return <span className="wos-status w-u">追跡なし</span>;
  }
  if (status === "out") {
    return <span className="wos-status over">欠品</span>;
  }
  if (status === "low") {
    return <span className="wos-status over">発注</span>;
  }
  return <span className="wos-status w-k">在庫OK</span>;
}

function StockInModal({
  row,
  onClose,
  onDone,
}: {
  row: PartsInventory;
  onClose: () => void;
  onDone: () => void;
}) {
  const [qty, setQty] = useState("1");
  const [unitCost, setUnitCost] = useState(String(row.cost_price));
  const [memo, setMemo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit() {
    const q = Number(qty);
    const uc = unitCost.trim() === "" ? null : Number(unitCost);
    if (!Number.isFinite(q) || q <= 0) {
      setError("入庫数は 0 より大きい数値で入力してください。");
      return;
    }
    if (uc !== null && (!Number.isFinite(uc) || uc < 0)) {
      setError("単価は 0 以上の数値で入力してください。");
      return;
    }
    setBusy(true);
    setError(null);
    const res = await registerStockIn({
      part_id: row.id,
      quantity: q,
      unit_cost: uc,
      memo: memo.trim() === "" ? null : memo.trim(),
    });
    setBusy(false);
    if ("error" in res) {
      setError(res.error);
      return;
    }
    onDone();
  }

  return (
    <ModalShell title={`入庫登録: ${row.name}`} onClose={busy ? undefined : onClose}>
      <p className="text-xs text-[var(--color-ink-light)]">
        現在の在庫: {row.stock_quantity}
        {row.unit ? ` ${row.unit}` : ""}
      </p>
      <div className="mt-3 space-y-3">
        <ModalField label="入庫数" required>
          <input
            type="number"
            inputMode="decimal"
            min={0}
            step={1}
            value={qty}
            onChange={(e) => setQty(e.target.value)}
            className="wos-input"
          />
        </ModalField>
        <ModalField label="単価（仕入値、任意）">
          <input
            type="number"
            inputMode="numeric"
            min={0}
            step={1}
            value={unitCost}
            onChange={(e) => setUnitCost(e.target.value)}
            className="wos-input"
          />
        </ModalField>
        <ModalField label="メモ（任意）">
          <input
            value={memo}
            onChange={(e) => setMemo(e.target.value)}
            placeholder="例: ○○商会から仕入れ"
            className="wos-input"
          />
        </ModalField>
      </div>
      {error && <p className="wos-alert warn mt-3">{error}</p>}
      <ModalFooter
        onClose={onClose}
        busy={busy}
        onConfirm={handleSubmit}
        confirmLabel="入庫を記録"
      />
    </ModalShell>
  );
}

function StockAdjustModal({
  row,
  onClose,
  onDone,
}: {
  row: PartsInventory;
  onClose: () => void;
  onDone: () => void;
}) {
  const [newQty, setNewQty] = useState(String(row.stock_quantity));
  const [memo, setMemo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const delta = (() => {
    const n = Number(newQty);
    if (!Number.isFinite(n)) return null;
    return n - row.stock_quantity;
  })();

  async function handleSubmit() {
    const n = Number(newQty);
    if (!Number.isFinite(n) || n < 0) {
      setError("実在庫数は 0 以上の数値で入力してください。");
      return;
    }
    setBusy(true);
    setError(null);
    const res = await adjustStock({
      part_id: row.id,
      new_quantity: n,
      memo: memo.trim() === "" ? null : memo.trim(),
    });
    setBusy(false);
    if ("error" in res) {
      setError(res.error);
      return;
    }
    onDone();
  }

  return (
    <ModalShell title={`棚卸調整: ${row.name}`} onClose={busy ? undefined : onClose}>
      <p className="text-xs text-[var(--color-ink-light)]">
        現在の在庫: {row.stock_quantity}
        {row.unit ? ` ${row.unit}` : ""}
      </p>
      <div className="mt-3 space-y-3">
        <ModalField label="実際の在庫数" required>
          <input
            type="number"
            inputMode="decimal"
            min={0}
            step={1}
            value={newQty}
            onChange={(e) => setNewQty(e.target.value)}
            className="wos-input"
          />
          {delta !== null && delta !== 0 && (
            <p className="mt-1 text-xs text-[var(--color-ink-light)]">
              差分: {delta > 0 ? `+${delta}` : delta}
            </p>
          )}
        </ModalField>
        <ModalField label="メモ（任意）">
          <input
            value={memo}
            onChange={(e) => setMemo(e.target.value)}
            placeholder="例: 棚卸"
            className="wos-input"
          />
        </ModalField>
      </div>
      {error && <p className="wos-alert warn mt-3">{error}</p>}
      <ModalFooter
        onClose={onClose}
        busy={busy}
        onConfirm={handleSubmit}
        confirmLabel="調整を記録"
      />
    </ModalShell>
  );
}

function ModalField({
  label,
  required,
  children,
}: {
  label: string;
  required?: boolean;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className="wos-label">
        {label}
        {required && <span className="wos-req">*</span>}
      </span>
      {children}
    </label>
  );
}

function ModalShell({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose?: () => void;
  children: React.ReactNode;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="w-full max-w-md bg-[var(--color-paper)] p-5 border border-[var(--color-line-strong)]"
        onClick={(e) => e.stopPropagation()}
      >
        <h3
          className="text-base font-semibold text-[var(--color-ink)]"
          style={{ letterSpacing: "0.04em" }}
        >
          {title}
        </h3>
        <div className="mt-3">{children}</div>
      </div>
    </div>
  );
}

function ModalFooter({
  onClose,
  busy,
  onConfirm,
  confirmLabel,
}: {
  onClose: () => void;
  busy: boolean;
  onConfirm: () => void;
  confirmLabel: string;
}) {
  return (
    <div className="mt-5 flex justify-end gap-2">
      <button
        type="button"
        onClick={onClose}
        disabled={busy}
        className="wos-btn-ghost wos-btn-sm"
      >
        キャンセル
      </button>
      <button
        type="button"
        onClick={onConfirm}
        disabled={busy}
        className="wos-btn wos-btn-sm"
      >
        {busy ? "実行中…" : confirmLabel}
      </button>
    </div>
  );
}
