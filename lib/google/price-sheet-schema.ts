// 金額表スプレッドシートの「列の仕様」と、そこから Sheets API のリクエストを生成する純関数。
// server-only / googleapis / DB 型などには依存しない（Node の検査スクリプトからも import できる）。
// 列ごとの「ドロップダウン・保護・表示形式・隠し」の仕様はこの1ファイルに集約し、
// 書き出し（lib/google/sheets.ts）はここから生成する＝仕様と実装を一致させ、ズレ残りを防ぐ。

export type ColKind = "text" | "yen" | "percent" | "int";

export type DropdownKey =
  | "partCatBig"
  | "partCatMid"
  | "partCatSmall"
  | "workCat"
  | "track"
  | "show"
  | "tax"
  | "partDelete"
  | "menuDelete";

export type FieldScope = "part" | "variant" | "menu";
export type SheetCol = {
  header: string;
  kind: ColKind;
  hidden?: boolean; // 隠し列
  protected?: boolean; // 「警告のみ」保護する列（ID・計算列）
  dropdown?: DropdownKey; // ドロップダウンを付ける列（_リスト のどの選択肢か）
  // 以下は表示/取り込みロジック用のメタ情報（リクエスト生成には使わない）。
  field?: { scope: FieldScope; key: string; label: string };
  id?: "partId" | "variantId" | "menuId";
};

// ── 部品タブ列スキーマ（カテゴリは 大/中/小 の3列）──
//   段階1+2: 「社内品番(自動・表示専用)」「表示名」「寸法」を追加。従来の「社内品番」列は「品番」に改称
//   （中身は variant.part_number のまま＝メーカー品番/仕入れ品番）。
export const PART_COLS: SheetCol[] = [
  { header: "カテゴリ(大)", kind: "text", dropdown: "partCatBig" },
  { header: "カテゴリ(中)", kind: "text", dropdown: "partCatMid" },
  { header: "カテゴリ(小)", kind: "text", dropdown: "partCatSmall" },
  // 社内品番 ＝ 部品の「名札」。編集可。空なら自動採番、書けばその部品の社内品番（名札）。
  // 名札の一致・付け替え・切り出しは buildPlan が特別扱いするため field には載せない（通常の列差分に乗せない）。
  { header: "社内品番", kind: "text" },
  { header: "管理名", kind: "text", field: { scope: "part", key: "name", label: "管理名" } },
  { header: "表示名", kind: "text", field: { scope: "part", key: "display_name", label: "表示名" } },
  { header: "寸法", kind: "text", field: { scope: "part", key: "dimension", label: "寸法" } },
  { header: "原価", kind: "yen", protected: true }, // 段階4: 仕入れ値の最安値で自動（表示専用）
  { header: "仕入れ品番", kind: "text", field: { scope: "variant", key: "part_number", label: "仕入れ品番" } },
  { header: "仕入れ値", kind: "yen", field: { scope: "variant", key: "cost_price", label: "仕入れ値" } },
  { header: "定価", kind: "yen", field: { scope: "variant", key: "list_price", label: "定価" } },
  { header: "掛率(%)", kind: "percent", field: { scope: "variant", key: "markup_rate", label: "掛率" } },
  { header: "業販価格", kind: "yen", protected: true },
  { header: "車種", kind: "text", field: { scope: "variant", key: "vehicle_tags", label: "車種" } },
  { header: "メーカー", kind: "text", field: { scope: "variant", key: "maker", label: "メーカー" } },
  { header: "売り方メモ", kind: "text", field: { scope: "variant", key: "note", label: "売り方メモ" } },
  { header: "在庫数", kind: "int", protected: true },
  { header: "確保数", kind: "int", protected: true },
  // 棚卸数・入庫数は「操作」列（ふだんは空・書き出し時は常に空）。通常の列差分には乗せず buildPlan が特別扱い。
  { header: "棚卸数", kind: "int" },
  { header: "入庫数", kind: "int" },
  { header: "在庫を追跡", kind: "text", dropdown: "track", field: { scope: "part", key: "track_stock", label: "在庫を追跡" } },
  { header: "発注点", kind: "int", field: { scope: "part", key: "reorder_point", label: "発注点" } },
  { header: "仕入先", kind: "text", field: { scope: "part", key: "supplier", label: "仕入先" } },
  { header: "単位", kind: "text", field: { scope: "part", key: "unit", label: "単位" } },
  { header: "明細に出す", kind: "text", dropdown: "show", field: { scope: "part", key: "show_in_detail", label: "明細に出す" } },
  { header: "部品メモ", kind: "text", field: { scope: "part", key: "memo", label: "部品メモ" } },
  // 削除（操作列・ドロップダウン）。「仕入れ品番を削除」＝その売り方を削除／「部品ごと削除」＝部品を削除。
  { header: "削除", kind: "text", dropdown: "partDelete" },
  { header: "部品ID", kind: "text", hidden: true, protected: true, id: "partId" },
  { header: "売り方ID", kind: "text", hidden: true, protected: true, id: "variantId" },
  { header: "部品の更新日時", kind: "text", hidden: true, protected: true },
  { header: "売り方の更新日時", kind: "text", hidden: true, protected: true },
];

// ── 作業メニュータブ列スキーマ ──
// 紐づく部品名は現行アプリの編集画面で変更できない（updateWorkMenu が linked_part_id を常に null 化）。
// よって取り込み対象にせず、表示専用＝警告のみ保護。
export const MENU_COLS: SheetCol[] = [
  { header: "カテゴリ", kind: "text", dropdown: "workCat", field: { scope: "menu", key: "item_category_id", label: "カテゴリ" } },
  { header: "メニュー名", kind: "text", field: { scope: "menu", key: "work_name", label: "メニュー名" } },
  { header: "売値", kind: "yen", field: { scope: "menu", key: "default_unit_price", label: "売値" } },
  { header: "原価", kind: "yen", field: { scope: "menu", key: "labor_cost_price", label: "原価" } },
  { header: "粗利", kind: "yen", protected: true },
  { header: "掛率(%)", kind: "percent", field: { scope: "menu", key: "markup_rate", label: "掛率" } },
  { header: "税区分", kind: "text", dropdown: "tax", field: { scope: "menu", key: "tax_category", label: "税区分" } },
  { header: "紐づく部品名", kind: "text", protected: true },
  // 削除（操作列・ドロップダウン）。「削除」でそのメニューを削除（アプリのソフトデリートと同じ）。
  { header: "削除", kind: "text", dropdown: "menuDelete" },
  { header: "メニューID", kind: "text", hidden: true, protected: true, id: "menuId" },
  { header: "更新日時", kind: "text", hidden: true, protected: true },
];

// 数値の表示形式（桁区切り等）。毎回設定してよい（ユーザーの見た目には干渉しない）。
// 掛率(%) は固定小数書式（0.#）だと整数が「90.」に見えるため、ここでは書式を持たせず
// buildColumnFormatRequests 側で「自動（General）」書式に明示クリアする（整数=90 / 端数=85.5）。
export function numberPattern(kind: ColKind): string | null {
  switch (kind) {
    case "yen":
    case "int":
      return "#,##0";
    case "percent":
      return null; // 掛率は自動（General）書式＝整数は「90」、端数は「85.5」。
    default:
      return null;
  }
}

// アプリが付けた保護の目印（この文字列を含む保護だけをアプリが消して付け直す。ユーザー保護は残す）。
export const APP_PROTECT_MARKER = "HIIRAGI";
export const APP_PROTECT_COL_DESC =
  "この列はHIIRAGIアプリが計算・管理します（手で直しても取り込まれません）。";
export const APP_PROTECT_WHOLE_DESC =
  "このタブはHIIRAGIアプリが「スプレッドシートを最新にする」で上書きします。手で直しても次回上書きされます。";
export const APP_PROTECT_HIDDEN_DESC = "HIIRAGIアプリの内部データです（編集しないでください）。";

// リクエスト生成に必要な最小の列情報（sheets.ts の Column と構造的に互換）。
export type GenCol = {
  kind: ColKind;
  hidden?: boolean;
  protected?: boolean;
  dropdownRange?: string; // _リスト のレンジ参照（例 "_リスト!$A$2:$A$3"）。
};

// 列仕様から「毎回」適用するリクエスト（表示形式・ドロップダウン・隠し列・列保護）を生成する純関数。
// ※ 見出しの太字/背景色・列幅などの「見た目」は含めない（タブ新規作成時のみ sheets.ts 側で設定）。
// ※ データ入力規則の全消去・見出し行の固定・保護の削除は呼び出し側（sheets.ts）が行う。
export function buildColumnFormatRequests(
  sheetId: number,
  dataStart: number,
  dataEnd: number,
  cols: GenCol[],
  protectColDesc: string = APP_PROTECT_COL_DESC,
): Record<string, unknown>[] {
  const reqs: Record<string, unknown>[] = [];
  const hasData = dataEnd > dataStart;

  // 数値の表示形式。
  //   掛率(%) は「自動（General）」書式にする＝整数は「90」、端数は「85.5」。
  //   固定小数書式（0.# 等）だと整数が「90.」に見えてしまうため。既存タブにも毎回この書式が当たる
  //   （sheets.ts は tab 新規作成時だけ見出しの太字/色を付けるが、数値書式は毎回 buildColumnFormatRequests で適用）。
  //   書式クリアの定石：fields に userEnteredFormat.numberFormat を指定し、cell 側はその項目を持たない（＝既存の
  //   カスタム書式 0.# を消して自動に戻す）。cell を空オブジェクトにして確実にクリアする。
  if (hasData) {
    cols.forEach((c, i) => {
      const range = { sheetId, startRowIndex: dataStart, endRowIndex: dataEnd, startColumnIndex: i, endColumnIndex: i + 1 };
      if (c.kind === "percent") {
        reqs.push({
          repeatCell: {
            range,
            cell: {},
            fields: "userEnteredFormat.numberFormat",
          },
        });
        return;
      }
      const pat = numberPattern(c.kind);
      if (!pat) return;
      reqs.push({
        repeatCell: {
          range,
          cell: { userEnteredFormat: { numberFormat: { type: "NUMBER", pattern: pat } } },
          fields: "userEnteredFormat.numberFormat",
        },
      });
    });
  }

  // ドロップダウン（データの入力規則）。strict=false＝範囲外も警告止まりで許容。
  if (hasData) {
    cols.forEach((c, i) => {
      if (!c.dropdownRange) return;
      reqs.push({
        setDataValidation: {
          range: { sheetId, startRowIndex: dataStart, endRowIndex: dataEnd, startColumnIndex: i, endColumnIndex: i + 1 },
          rule: {
            condition: { type: "ONE_OF_RANGE", values: [{ userEnteredValue: `=${c.dropdownRange}` }] },
            showCustomUi: true,
            strict: false,
          },
        },
      });
    });
  }

  // 隠し列: いったん全列を表示に戻してから、指定列だけ隠す（列がずれても間違った列が隠れ残らない）。
  reqs.push({
    updateDimensionProperties: {
      range: { sheetId, dimension: "COLUMNS", startIndex: 0, endIndex: cols.length },
      properties: { hiddenByUser: false },
      fields: "hiddenByUser",
    },
  });
  cols.forEach((c, i) => {
    if (!c.hidden) return;
    reqs.push({
      updateDimensionProperties: {
        range: { sheetId, dimension: "COLUMNS", startIndex: i, endIndex: i + 1 },
        properties: { hiddenByUser: true },
        fields: "hiddenByUser",
      },
    });
  });

  // 列保護（ID・計算列のみ・警告のみ）。
  cols.forEach((c, i) => {
    if (!c.protected) return;
    reqs.push({
      addProtectedRange: {
        protectedRange: {
          range: { sheetId, startColumnIndex: i, endColumnIndex: i + 1 },
          warningOnly: true,
          description: protectColDesc,
        },
      },
    });
  });

  return reqs;
}
