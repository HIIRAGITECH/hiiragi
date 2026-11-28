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
import { buildCatIndex, buildPlan, type Snapshot } from "@/lib/google/price-sheet-model";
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
  | { ok: false; code: "not_connected" | "no_sheet" | "sheets_disabled" | "error"; message: string };

async function readBackup(
  sheets: Awaited<ReturnType<typeof getDriveAndSheets>>["sheets"],
  spreadsheetId: string,
): Promise<Snapshot | null> {
  const vals = await readTabValues(sheets, spreadsheetId, BACKUP_TAB);
  const raw = vals[0]?.[0];
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as Snapshot;
    return s && s.parts && s.variants && s.menus ? s : null;
  } catch {
    return null;
  }
}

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

    const [partVals, menuVals, base] = await Promise.all([
      readTabValues(sheets, spreadsheetId, MANAGED_TABS.parts),
      readTabValues(sheets, spreadsheetId, MANAGED_TABS.workMenus),
      readBackup(sheets, spreadsheetId),
    ]);

    const [partsRes, variantsRes, catsRes, menusRes, wcatsRes] = await Promise.all([
      supabase.from("parts_inventory").select("*").eq("user_id", user.id).is("deleted_at", null),
      supabase.from("parts_inventory_variants").select("*").eq("user_id", user.id).is("deleted_at", null),
      supabase.from("part_categories").select("*").eq("user_id", user.id),
      supabase.from("work_menu_items").select("*").eq("user_id", user.id).is("deleted_at", null),
      supabase.from("work_item_categories").select("*").eq("user_id", user.id).is("deleted_at", null),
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
    new_parts: selection.newParts ?? [],
    new_variants: selection.newVariants ?? [],
    new_menus: selection.newMenus ?? [],
  };

  const total =
    payload.updates.length + payload.new_parts.length + payload.new_variants.length + payload.new_menus.length;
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
