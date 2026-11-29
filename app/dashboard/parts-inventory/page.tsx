import type { Metadata } from "next";
import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { loadPrimaryImageUrls } from "@/lib/parts/images-server";
import type {
  PartCategory,
  PartsInventory,
  PartsInventoryVariant,
} from "@/lib/types";
import { sortPartsForDisplay, sortVariantsForDisplay } from "@/lib/parts/sort";
import PartsInventoryTable from "./parts-inventory-table";
import PriceSheetExport from "./price-sheet-export";

export const metadata: Metadata = {
  title: "部品在庫 | HIIRAGI",
};

export default async function PartsInventoryPage(props: {
  searchParams: Promise<{ include_deleted?: string; category?: string }>;
}) {
  const sp = await props.searchParams;
  const includeDeleted = sp.include_deleted === "1";
  // 部品カテゴリ 段階3: 選択カテゴリを URL で保持（include_deleted と同じ流儀）。
  //   未指定=すべて表示 / "none"=未分類(category_id IS NULL) / それ以外=カテゴリid。
  //   絞り込み自体はクライアント(parts-inventory-table)側で行うためサーバー再フェッチはしない。
  const selectedCategory = sp.category ?? null;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  let query = supabase
    .from("parts_inventory")
    .select("*")
    .eq("user_id", user!.id);
  if (!includeDeleted) query = query.is("deleted_at", null);

  const { data, error } = await query
    .order("display_order", { ascending: true })
    .order("created_at", { ascending: true });

  const rows = (data ?? []) as PartsInventory[];

  // 一覧の「ぶら下がり価格」表示・検索用: 各部品のアクティブな価格バリアントを part_id ごとにまとめる。
  // 並びは「全車種共通（車種空）→ 車種別」、その中は display_order 順。
  const { data: variantsData } = await supabase
    .from("parts_inventory_variants")
    .select("*")
    .eq("user_id", user!.id)
    .is("deleted_at", null)
    .order("display_order", { ascending: true })
    .order("created_at", { ascending: true });

  const variantsByPart: Record<string, PartsInventoryVariant[]> = {};
  for (const v of (variantsData ?? []) as PartsInventoryVariant[]) {
    (variantsByPart[v.part_id] ??= []).push(v);
  }
  // 売り方の並びは自動（汎用＝車種空が先頭→仕入れ品番の自然順）。シートと同じ基準。
  for (const pid of Object.keys(variantsByPart)) {
    variantsByPart[pid] = sortVariantsForDisplay(variantsByPart[pid]);
  }

  // 部品カテゴリ 段階3: 左のカテゴリツリー＋子孫解決(方式②)用に、テナントの全カテゴリを取得する。
  // 件数バッジ・子孫id集合の算出はクライアント側（parts-inventory-table）で行う。
  const { data: categoriesData } = await supabase
    .from("part_categories")
    .select("*")
    .eq("user_id", user!.id)
    .order("level", { ascending: true })
    .order("sort_order", { ascending: true })
    .order("created_at", { ascending: true });

  const categories = (categoriesData ?? []) as PartCategory[];

  // 部品の並びは自動（カテゴリ順 → 社内品番の自然順 → 管理名）。手動並べ替えは廃止。シートと同じ基準。
  const sortedRows = sortPartsForDisplay(rows, categories);

  // 一覧のサムネイル: 各部品の代表画像（display_order 最小）の署名付きURL。
  // バケットは非公開なので都度署名する。画像が無い部品はキーが無く、表側でプレースホルダー表示になる。
  const thumbnailByPart = await loadPrimaryImageUrls(user!.id);

  // 金額表書き出しボタンの出し分け用に Google 連携状態を取得（トークンの有無のみ）。
  const { data: integrationRow } = await supabase
    .from("google_integrations")
    .select("refresh_token")
    .eq("user_id", user!.id)
    .is("deleted_at", null)
    .maybeSingle();
  const googleConnected = !!(integrationRow as { refresh_token: string | null } | null)
    ?.refresh_token;

  return (
    <>
      <div className="wos-pagehead">
        <div className="min-w-0 flex-1">
          <div className="wos-crumbs">工房 ／ 部品在庫</div>
          <h1>部品在庫</h1>
          <div className="wos-gloss">
            部品の原価・定価・在庫数を一元管理します。発注点を切ると要発注バッジで通知します。
          </div>
        </div>
        <div className="wos-actions">
          <Link
            href="/dashboard/parts-inventory/paste-in"
            className="wos-btn-ghost wos-btn-sm"
          >
            貼り付け入庫
          </Link>
          <Link
            href="/dashboard/parts-inventory/new"
            className="wos-btn wos-btn-sm"
          >
            ＋ 新規登録
          </Link>
        </div>
      </div>

      {error && (
        <div className="px-4 sm:px-8 pt-4">
          <p className="wos-alert warn">
            部品在庫の取得に失敗しました: {error.message}
          </p>
        </div>
      )}

      <div className="px-4 sm:px-8 pt-4">
        <PriceSheetExport googleConnected={googleConnected} />
      </div>

      <PartsInventoryTable
        rows={sortedRows}
        includeDeleted={includeDeleted}
        variantsByPart={variantsByPart}
        categories={categories}
        selectedCategory={selectedCategory}
        thumbnailByPart={thumbnailByPart}
      />
    </>
  );
}
