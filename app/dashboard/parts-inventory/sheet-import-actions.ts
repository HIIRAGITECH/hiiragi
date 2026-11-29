"use server";

import { createClient } from "@/lib/supabase/server";
import { GoogleNotConnectedError } from "@/lib/google/drive";
import {
  BACKUP_TAB,
  MANAGED_TABS,
  findPriceSheet,
  getDriveAndSheets,
  isSheetsApiDisabled,
  readTabValues,
} from "@/lib/google/sheets";
import { buildCatIndex, buildPlan, parseBackupRows } from "@/lib/google/price-sheet-model";
import type {
  CommitImportResult,
  ImportPlan,
  ImportSelection,
} from "@/lib/google/sheet-import-types";
import type {
  PartCategory,
  PartsInventory,
  PartsInventoryVariant,
  WorkItemCategory,
  WorkMenuItem,
} from "@/lib/types";
import { refreshPriceSheet } from "./sheet-export-actions";

// Googleスプレッドシート → アプリ取り込み（第2段）。
//   loadImportPlan  … シートと控えと DB を読んで3者比較し、確認画面用のプランを返す（DBは書かない）。
//   commitSheetImport … 確認画面で解決された選択を RPC commit_sheet_import に渡して一括確定する。

export type LoadPlanResult =
  | { ok: true; plan: ImportPlan }
  | {
      ok: false;
      code: "not_connected" | "no_sheet" | "no_backup" | "old_layout" | "sheets_disabled" | "error";
      message: string;
    };

export async function loadImportPlan(): Promise<LoadPlanResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, code: "error", message: "認証エラー: 再度ログインしてください。" };

  try {
    const { drive, sheets } = await getDriveAndSheets(user.id);
    const found = await findPriceSheet(drive);
    if (!found) {
      return {
        ok: false,
        code: "no_sheet",
        message:
          "まだ金額表のスプレッドシートがありません。先に「スプレッドシートを最新にする」を押してください。",
      };
    }
    const { spreadsheetId, url, multiple } = found;

    const [partVals, menuVals, backupVals] = await Promise.all([
      readTabValues(sheets, spreadsheetId, MANAGED_TABS.parts),
      readTabValues(sheets, spreadsheetId, MANAGED_TABS.workMenus),
      readTabValues(sheets, spreadsheetId, BACKUP_TAB),
    ]);

    // 段階3: 旧レイアウト（2階の列見出しが「品番」）のシートは取り込まない。
    //   旧では「仕入れ品番」列＝1階 external_code を指すため、2階 part_number と混同する。
    //   先に「スプレッドシートを最新にする」で新レイアウト（仕入れ品番＝2階1列）に直してもらう。
    //   ※未反映ガード（refreshPriceSheet 側）は旧レイアウトでも変更を検出するので、直した内容は消えない。
    const partHeaders = partVals[0] ?? [];
    if (partHeaders.includes("品番")) {
      return {
        ok: false,
        code: "old_layout",
        message:
          "シートのレイアウトが古い形式です。先に「スプレッドシートを最新にする」を押して新しい列（仕入れ品番＝1列）に直してから、もう一度お試しください。",
      };
    }

    // 控えが読めない/壊れている/旧シートで無い → 3者比較できない。推測で進めず中止する。
    const base = parseBackupRows(backupVals);
    if (!base) {
      return {
        ok: false,
        code: "no_backup",
        message:
          "控え（変更前の値）が読めません。先に「スプレッドシートを最新にする」を押して作り直してから、もう一度お試しください。",
      };
    }

    const [partsRes, variantsRes, catsRes, menusRes, wcatsRes, delCodesRes] = await Promise.all([
      supabase.from("parts_inventory").select("*").eq("user_id", user.id).is("deleted_at", null),
      supabase.from("parts_inventory_variants").select("*").eq("user_id", user.id).is("deleted_at", null),
      supabase.from("part_categories").select("*").eq("user_id", user.id),
      supabase.from("work_menu_items").select("*").eq("user_id", user.id).is("deleted_at", null),
      supabase.from("work_item_categories").select("*").eq("user_id", user.id).is("deleted_at", null),
      // 削除済み部品の社内品番（重複チェック用。DBの一意制約は削除済みも含むため）。
      supabase
        .from("parts_inventory")
        .select("name, internal_code")
        .eq("user_id", user.id)
        .not("deleted_at", "is", null)
        .not("internal_code", "is", null),
    ]);

    const plan = buildPlan({
      headersPart: partVals[0] ?? [],
      rowsPart: partVals.slice(1),
      headersMenu: menuVals[0] ?? [],
      rowsMenu: menuVals.slice(1),
      base,
      parts: (partsRes.data ?? []) as PartsInventory[],
      variants: (variantsRes.data ?? []) as PartsInventoryVariant[],
      menus: (menusRes.data ?? []) as WorkMenuItem[],
      catIndex: buildCatIndex((catsRes.data ?? []) as PartCategory[]),
      workCats: (wcatsRes.data ?? []) as WorkItemCategory[],
      deletedCodes: ((delCodesRes.data ?? []) as { name: string; internal_code: string | null }[])
        .filter((r) => r.internal_code)
        .map((r) => ({ code: r.internal_code as string, name: r.name })),
      url,
      multiple,
    });
    return { ok: true, plan };
  } catch (e) {
    if (e instanceof GoogleNotConnectedError) {
      return { ok: false, code: "not_connected", message: "先に「設定」画面で Google ドライブと連携してください。" };
    }
    if (isSheetsApiDisabled(e)) {
      return {
        ok: false,
        code: "sheets_disabled",
        message: "Google スプレッドシート連携（Sheets API）が有効になっていません。少し時間をおくか、管理者にご連絡ください。",
      };
    }
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, code: "error", message: `読み込みに失敗しました: ${msg}` };
  }
}

const TABLE_BY_ENTITY: Record<string, string> = {
  part: "parts_inventory",
  variant: "parts_inventory_variants",
  menu: "work_menu_items",
};

export async function commitSheetImport(
  selection: ImportSelection,
): Promise<CommitImportResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, code: "error", message: "認証エラー: 再度ログインしてください。" };

  const payload = {
    updates: (selection.updates ?? []).map((u) => ({
      table: TABLE_BY_ENTITY[u.entity],
      id: u.targetId,
      set: u.set,
      expected: u.expected,
    })),
    new_categories: (selection.newCategories ?? []).map((c) => ({ path: c.path })),
    new_parts: (selection.newParts ?? []).map((p) => ({
      part: p.part,
      variants: p.variants,
      internal_code: p.internalCode ?? null,
      category_path: p.categoryPath ?? null,
    })),
    new_variants: (selection.newVariants ?? []).map((v) => ({ part_id: v.partId, variant: v.variant })),
    reparents: (selection.reparents ?? []).map((r) => ({
      variant_id: r.variantId,
      to_part_id: r.toPartId,
      variant: r.variant,
      expected_part_id: r.expectedPartId,
    })),
    splits: (selection.splits ?? []).map((s) => ({
      internal_code: s.internalCode,
      part: s.part,
      moves: s.moves.map((m) => ({ variant_id: m.variantId, variant: m.variant, expected_part_id: m.expectedPartId })),
    })),
    renames: (selection.renames ?? []).map((r) => ({ part_id: r.partId, to_code: r.toCode, expected_code: r.expectedCode })),
    deletions: (selection.deletions ?? []).map((d) => ({ table: TABLE_BY_ENTITY[d.entity], id: d.targetId })),
    stocktakes: (selection.stocktakes ?? []).map((s) => ({ part_id: s.partId, to_qty: s.toQty, expected_qty: s.expectedQty })),
    stockins: (selection.stockins ?? []).map((s) => ({ part_id: s.partId, add_qty: s.addQty, unit_cost: s.unitCost, expected_qty: s.expectedQty })),
    new_menus: selection.newMenus ?? [],
    reorder: selection.reorder
      ? { parts: selection.reorder.parts, variants: selection.reorder.variants, menus: selection.reorder.menus }
      : null,
  };

  const total =
    payload.updates.length +
    payload.new_categories.length +
    payload.new_parts.length +
    payload.new_variants.length +
    payload.reparents.length +
    payload.splits.length +
    payload.renames.length +
    payload.deletions.length +
    payload.stocktakes.length +
    payload.stockins.length +
    payload.new_menus.length +
    (payload.reorder ? 1 : 0);
  if (total === 0) {
    return { ok: false, code: "error", message: "取り込む項目がありません。" };
  }

  const { data, error } = await supabase.rpc("commit_sheet_import", { p_payload: payload });
  if (error) {
    // 楽観ロック失敗は RPC が 'STALE:' プレフィックスで知らせる。
    if (error.message.includes("STALE")) {
      return {
        ok: false,
        code: "stale",
        message: "確認中にアプリ側でデータが変更されました。お手数ですが、もう一度読み込んでください。",
      };
    }
    return { ok: false, code: "error", message: `取り込みに失敗しました: ${error.message}` };
  }

  const result = (data ?? {}) as { updated?: number; created?: number };

  // 確定成功 → 控えとシートを最新化（force で未反映ガードを通す）。失敗しても取り込み自体は成功。
  try {
    await refreshPriceSheet(true);
  } catch {
    // 無視（手動で「最新にする」を押せば回復）。
  }

  return { ok: true, updated: Number(result.updated ?? 0), created: Number(result.created ?? 0) };
}
