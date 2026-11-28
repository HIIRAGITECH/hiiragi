import "server-only";

import { google, type sheets_v4 } from "googleapis";
import { getAuthorizedClient } from "@/lib/google/drive";

// 金額表/部品マスターの Google スプレッドシート書き出し（アプリ→シートの一方向）の共有ヘルパー。
// server-only。Drive/Sheets 認証は既存の getAuthorizedClient() を再利用し、OAuth スコープは
// drive.file のまま（追加しない）。drive.file でも「アプリが作成したファイル」は Sheets API で
// 読み書きできるため、本モジュールは常に「アプリが作ったスプレッドシート」だけを対象にする。

// スプレッドシートの表示名（ユーザーが変えても appProperties の目印で探すので名前には依存しない）。
export const PRICE_SHEET_TITLE = "HIIRAGI 金額表";

// Drive の appProperties に付ける目印（drive.file スコープ内の非公開プロパティ）。
// files.list でこの目印を持つ・ゴミ箱でないスプレッドシートだけを対象にする。
const APP_PROP_KEY = "hiiragi_kind";
const APP_PROP_VALUE = "price_sheet";

// アプリが毎回まるごと書き直す「管理タブ」の名前。これ以外のタブには一切触れない。
export const MANAGED_TABS = {
  description: "説明",
  parts: "部品",
  workMenus: "作業メニュー",
} as const;

// 第2段で追加する非表示タブ。
//   _控え = 書き出し時点の値のスナップショット（3者比較の base）。JSON を A1 に1セルで保持。
//   _リスト = ドロップダウン（データの入力規則）の選択肢ソース。
export const BACKUP_TAB = "_控え";
export const LIST_TAB = "_リスト";

// GCP プロジェクトで Google Sheets API が未有効化のときに投げる専用エラー。
// 画面にはこの message をそのまま日本語で出す。
export class SheetsApiDisabledError extends Error {
  constructor() {
    super(
      "Google スプレッドシート連携（Sheets API）が有効になっていません。管理者に連絡してください。しばらく待っても直らない場合は再度お試しください。",
    );
    this.name = "SheetsApiDisabledError";
  }
}

// googleapis のエラーが「Sheets API 未有効化」かどうかを判定する。
// Google は accessNotConfigured / SERVICE_DISABLED を返す（403）。
export function isSheetsApiDisabled(e: unknown): boolean {
  const err = e as {
    code?: number | string;
    errors?: { reason?: string }[];
    message?: string;
  };
  if (err?.errors?.some((x) => x.reason === "accessNotConfigured")) return true;
  const msg = err?.message ?? "";
  return (
    msg.includes("Sheets API has not been used") ||
    msg.includes("SERVICE_DISABLED") ||
    msg.includes("accessNotConfigured") ||
    msg.includes("it is disabled")
  );
}

// 認証済みの Drive / Sheets クライアントを取得（既存 OAuth を再利用）。
export async function getDriveAndSheets(userId: string): Promise<{
  drive: ReturnType<typeof google.drive>;
  sheets: sheets_v4.Sheets;
}> {
  const auth = await getAuthorizedClient(userId);
  return {
    drive: google.drive({ version: "v3", auth }),
    sheets: google.sheets({ version: "v4", auth }),
  };
}

// 目印付きスプレッドシートを探す。無ければ作る（マイドライブ直下・共有なし）。
//   - 0件 → 新規作成（既定タブを「説明」にリネームして流用）。
//   - 1件 → それを使う。
//   - 2件以上 → 最終更新が新しいものを使い、multiple=true を返す（画面で注意表示）。
// ユーザーが名前変更・フォルダ移動しても appProperties で見つかる。
export async function findOrCreatePriceSheet(
  drive: ReturnType<typeof google.drive>,
  sheets: sheets_v4.Sheets,
): Promise<{ spreadsheetId: string; url: string; multiple: boolean }> {
  const list = await drive.files.list({
    q:
      `appProperties has { key='${APP_PROP_KEY}' and value='${APP_PROP_VALUE}' } ` +
      `and mimeType='application/vnd.google-apps.spreadsheet' and trashed=false`,
    fields: "files(id, name, modifiedTime, webViewLink)",
    orderBy: "modifiedTime desc",
    spaces: "drive",
    pageSize: 100,
  });
  const files = list.data.files ?? [];

  if (files.length >= 1) {
    const f = files[0]; // modifiedTime desc 済み＝最新
    const url =
      f.webViewLink ??
      `https://docs.google.com/spreadsheets/d/${f.id}/edit`;
    return {
      spreadsheetId: f.id as string,
      url,
      multiple: files.length >= 2,
    };
  }

  // 0件 → 新規作成。drive.file なのでアプリが作るこのファイルは以後アプリから触れる。
  const created = await drive.files.create({
    requestBody: {
      name: PRICE_SHEET_TITLE,
      mimeType: "application/vnd.google-apps.spreadsheet",
      appProperties: { [APP_PROP_KEY]: APP_PROP_VALUE },
    },
    fields: "id, webViewLink",
  });
  const spreadsheetId = created.data.id as string;
  if (!spreadsheetId) throw new Error("スプレッドシートの作成に失敗しました。");

  // 既定タブ（シート1）を「説明」にリネームして流用し、孤立した空タブを残さない。
  const meta = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: "sheets(properties(sheetId,title))",
  });
  const first = meta.data.sheets?.[0]?.properties;
  if (first?.sheetId != null) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            updateSheetProperties: {
              properties: {
                sheetId: first.sheetId,
                title: MANAGED_TABS.description,
              },
              fields: "title",
            },
          },
        ],
      },
    });
  }

  const url =
    created.data.webViewLink ??
    `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;
  return { spreadsheetId, url, multiple: false };
}

// ── タブ書き込みの共通型 ───────────────────────────────────────────────
export type ColKind = "text" | "yen" | "percent" | "int";
export type Column = {
  header: string;
  kind: ColKind;
  hidden?: boolean;
  // 第2段: この列だけ「警告のみ」保護する（隠しID・計算列）。
  protected?: boolean;
  // 第2段: この列にドロップダウンを付ける。値は _リスト のレンジ参照（例 "_リスト!$A$2:$A$3"）。
  dropdownRange?: string;
};
export type CellValue = string | number | null;

// 0始まり列インデックス → A1 列名（0→A, 25→Z, 26→AA ...）。_リスト のレンジ組み立て用。
export function colA1(index: number): string {
  let n = index;
  let s = "";
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}

type SheetMeta = {
  sheetId: number;
  title: string;
  protectedRangeIds: number[];
};

async function loadSheetMeta(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
): Promise<SheetMeta[]> {
  const res = await sheets.spreadsheets.get({
    spreadsheetId,
    fields:
      "sheets(properties(sheetId,title),protectedRanges(protectedRangeId))",
  });
  return (res.data.sheets ?? []).map((s) => ({
    sheetId: s.properties?.sheetId as number,
    title: s.properties?.title as string,
    protectedRangeIds: (s.protectedRanges ?? [])
      .map((p) => p.protectedRangeId)
      .filter((x): x is number => typeof x === "number"),
  }));
}

// タブを名前で確保（無ければ作成）して sheetId を返す。
async function ensureSheet(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  title: string,
  meta: SheetMeta[],
): Promise<{ sheetId: number; meta: SheetMeta[] }> {
  const found = meta.find((m) => m.title === title);
  if (found) return { sheetId: found.sheetId, meta };
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: {
      requests: [{ addSheet: { properties: { title } } }],
    },
  });
  const next = await loadSheetMeta(sheets, spreadsheetId);
  const created = next.find((m) => m.title === title);
  if (!created) throw new Error(`タブ「${title}」の作成に失敗しました。`);
  return { sheetId: created.sheetId, meta: next };
}

function numberPattern(kind: ColKind): string | null {
  switch (kind) {
    case "yen":
    case "int":
      return "#,##0";
    case "percent":
      return "0.#"; // 掛率は％数値（80 / 95.5）として書き、小数1桁まで表示
    default:
      return null;
  }
}

// 管理タブを「まるごと書き直す」。既存値をクリアしてから header + rows を書き、
// 見出し太字・1行目固定・金額の桁区切り・隠し列・全面「警告のみ」保護をまとめて適用する。
// headerLines（表の前に置く注記行）を渡すと、その分だけ表を下げる。
export async function writeManagedTab(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  opts: {
    title: string;
    headerLines?: string[];
    columns?: Column[];
    rows?: CellValue[][];
    freezeHeaderRow?: boolean;
    // タブ全体を警告のみ保護（「説明」タブ用）。
    protectWholeSheet?: boolean;
  },
): Promise<void> {
  const {
    title,
    headerLines = [],
    columns,
    rows = [],
    freezeHeaderRow = false,
    protectWholeSheet = false,
  } = opts;

  let meta = await loadSheetMeta(sheets, spreadsheetId);
  const ensured = await ensureSheet(sheets, spreadsheetId, title, meta);
  const sheetId = ensured.sheetId;
  meta = ensured.meta;
  const self = meta.find((m) => m.sheetId === sheetId);

  // ① 既存値を全消去（他タブには触れない）。
  await sheets.spreadsheets.values.clear({
    spreadsheetId,
    range: `'${title}'`,
  });

  // ② 値マトリクスを組む（注記行 → 見出し → データ）。
  const matrix: CellValue[][] = [];
  for (const line of headerLines) matrix.push([line]);
  const headerRowIndex = headerLines.length;
  if (columns) matrix.push(columns.map((c) => c.header));
  for (const r of rows) matrix.push(r);

  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `'${title}'!A1`,
    valueInputOption: "RAW",
    requestBody: { values: matrix as (string | number)[][] },
  });

  // ③ 体裁・隠し列・保護を batchUpdate でまとめて適用。
  const requests: sheets_v4.Schema$Request[] = [];

  // 既存の保護を外してから付け直す（重複を避ける）。
  for (const pid of self?.protectedRangeIds ?? []) {
    requests.push({ deleteProtectedRange: { protectedRangeId: pid } });
  }

  // 1行目（見出し）固定。
  const frozenRowCount = freezeHeaderRow ? headerRowIndex + 1 : 0;
  requests.push({
    updateSheetProperties: {
      properties: { sheetId, gridProperties: { frozenRowCount } },
      fields: "gridProperties.frozenRowCount",
    },
  });

  if (columns) {
    // 見出し行を太字＋背景色。
    requests.push({
      repeatCell: {
        range: {
          sheetId,
          startRowIndex: headerRowIndex,
          endRowIndex: headerRowIndex + 1,
          startColumnIndex: 0,
          endColumnIndex: columns.length,
        },
        cell: {
          userEnteredFormat: {
            textFormat: { bold: true },
            backgroundColor: { red: 0.95, green: 0.95, blue: 0.92 },
          },
        },
        fields: "userEnteredFormat(textFormat,backgroundColor)",
      },
    });

    const dataStart = headerRowIndex + 1;
    const dataEnd = dataStart + rows.length;

    // 金額・数量・掛率の数値フォーマット。
    columns.forEach((c, i) => {
      const pat = numberPattern(c.kind);
      if (!pat || dataEnd <= dataStart) return;
      requests.push({
        repeatCell: {
          range: {
            sheetId,
            startRowIndex: dataStart,
            endRowIndex: dataEnd,
            startColumnIndex: i,
            endColumnIndex: i + 1,
          },
          cell: {
            userEnteredFormat: {
              numberFormat: { type: "NUMBER", pattern: pat },
            },
          },
          fields: "userEnteredFormat.numberFormat",
        },
      });
    });

    // 隠し列はいったん全列を表示に戻してから、指定列だけ非表示にする。
    requests.push({
      updateDimensionProperties: {
        range: {
          sheetId,
          dimension: "COLUMNS",
          startIndex: 0,
          endIndex: columns.length,
        },
        properties: { hiddenByUser: false },
        fields: "hiddenByUser",
      },
    });
    columns.forEach((c, i) => {
      if (!c.hidden) return;
      requests.push({
        updateDimensionProperties: {
          range: {
            sheetId,
            dimension: "COLUMNS",
            startIndex: i,
            endIndex: i + 1,
          },
          properties: { hiddenByUser: true },
          fields: "hiddenByUser",
        },
      });
    });

    const dataStart2 = headerRowIndex + 1;
    const dataEnd2 = dataStart2 + rows.length;

    // 第2段: ドロップダウン（データの入力規則）をデータ行に設定。
    //   ONE_OF_RANGE で _リスト のレンジを参照。strict=false＝範囲外も警告止まりで許容。
    if (dataEnd2 > dataStart2) {
      columns.forEach((c, i) => {
        if (!c.dropdownRange) return;
        requests.push({
          setDataValidation: {
            range: {
              sheetId,
              startRowIndex: dataStart2,
              endRowIndex: dataEnd2,
              startColumnIndex: i,
              endColumnIndex: i + 1,
            },
            rule: {
              condition: {
                type: "ONE_OF_RANGE",
                values: [{ userEnteredValue: `=${c.dropdownRange}` }],
              },
              showCustomUi: true,
              strict: false,
            },
          },
        });
      });
    }

    // 第2段: 隠しID列・計算列だけを「警告のみ」保護（タブ全体は保護しない）。
    columns.forEach((c, i) => {
      if (!c.protected) return;
      requests.push({
        addProtectedRange: {
          protectedRange: {
            range: { sheetId, startColumnIndex: i, endColumnIndex: i + 1 },
            warningOnly: true,
            description:
              "この列はHIIRAGIアプリが計算・管理します（手で直しても取り込まれません）。",
          },
        },
      });
    });
  }

  // 「説明」タブは全面「警告のみ」保護。
  if (protectWholeSheet) {
    requests.push({
      addProtectedRange: {
        protectedRange: {
          range: { sheetId },
          warningOnly: true,
          description:
            "このタブはHIIRAGIアプリが「スプレッドシートを最新にする」で上書きします。手で直しても次回上書きされます。",
        },
      },
    });
  }

  if (requests.length > 0) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests },
    });
  }
}

// 決算在庫用に、重複しない名前で新しいタブを作る。
// baseName（例: 在庫_2026-11-28）が既にあれば _2, _3... を付ける。既存タブは上書きしない。
export async function createDatedTab(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  baseName: string,
): Promise<{ title: string; sheetId: number }> {
  const meta = await loadSheetMeta(sheets, spreadsheetId);
  const existing = new Set(meta.map((m) => m.title));
  let title = baseName;
  let n = 2;
  while (existing.has(title)) {
    title = `${baseName}_${n}`;
    n += 1;
  }
  const res = await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: { requests: [{ addSheet: { properties: { title } } }] },
  });
  const sheetId =
    res.data.replies?.[0]?.addSheet?.properties?.sheetId ?? undefined;
  if (sheetId == null) throw new Error("在庫タブの作成に失敗しました。");
  return { title, sheetId };
}

// 既に作成済みのタブ（sheetId 既知）に、注記行＋表を書き込む。保護はしない（手書きOK）。
// 決算在庫タブ用。
export async function writeTableToSheet(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  sheetId: number,
  title: string,
  opts: { headerLines?: string[]; columns: Column[]; rows: CellValue[][] },
): Promise<void> {
  const { headerLines = [], columns, rows } = opts;

  const matrix: CellValue[][] = [];
  for (const line of headerLines) matrix.push([line]);
  const headerRowIndex = headerLines.length;
  matrix.push(columns.map((c) => c.header));
  for (const r of rows) matrix.push(r);

  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `'${title}'!A1`,
    valueInputOption: "RAW",
    requestBody: { values: matrix as (string | number)[][] },
  });

  const requests: sheets_v4.Schema$Request[] = [];
  requests.push({
    updateSheetProperties: {
      properties: { sheetId, gridProperties: { frozenRowCount: headerRowIndex + 1 } },
      fields: "gridProperties.frozenRowCount",
    },
  });
  requests.push({
    repeatCell: {
      range: {
        sheetId,
        startRowIndex: headerRowIndex,
        endRowIndex: headerRowIndex + 1,
        startColumnIndex: 0,
        endColumnIndex: columns.length,
      },
      cell: {
        userEnteredFormat: {
          textFormat: { bold: true },
          backgroundColor: { red: 0.95, green: 0.95, blue: 0.92 },
        },
      },
      fields: "userEnteredFormat(textFormat,backgroundColor)",
    },
  });

  const dataStart = headerRowIndex + 1;
  const dataEnd = dataStart + rows.length;
  columns.forEach((c, i) => {
    const pat = numberPattern(c.kind);
    if (!pat || dataEnd <= dataStart) return;
    requests.push({
      repeatCell: {
        range: {
          sheetId,
          startRowIndex: dataStart,
          endRowIndex: dataEnd,
          startColumnIndex: i,
          endColumnIndex: i + 1,
        },
        cell: {
          userEnteredFormat: { numberFormat: { type: "NUMBER", pattern: pat } },
        },
        fields: "userEnteredFormat.numberFormat",
      },
    });
  });
  columns.forEach((c, i) => {
    if (!c.hidden) return;
    requests.push({
      updateDimensionProperties: {
        range: { sheetId, dimension: "COLUMNS", startIndex: i, endIndex: i + 1 },
        properties: { hiddenByUser: true },
        fields: "hiddenByUser",
      },
    });
  });

  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: { requests },
  });
}

// ── 第2段: 取り込み・控え・リスト用の追加ヘルパー ──────────────────────

// 目印付きスプレッドシートを「探すだけ」（作らない）。無ければ null。
export async function findPriceSheet(
  drive: ReturnType<typeof google.drive>,
): Promise<{ spreadsheetId: string; url: string; multiple: boolean } | null> {
  const list = await drive.files.list({
    q:
      `appProperties has { key='${APP_PROP_KEY}' and value='${APP_PROP_VALUE}' } ` +
      `and mimeType='application/vnd.google-apps.spreadsheet' and trashed=false`,
    fields: "files(id, name, modifiedTime, webViewLink)",
    orderBy: "modifiedTime desc",
    spaces: "drive",
    pageSize: 100,
  });
  const files = list.data.files ?? [];
  if (files.length === 0) return null;
  const f = files[0];
  return {
    spreadsheetId: f.id as string,
    url: f.webViewLink ?? `https://docs.google.com/spreadsheets/d/${f.id}/edit`,
    multiple: files.length >= 2,
  };
}

export async function listTabTitles(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
): Promise<string[]> {
  const res = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: "sheets(properties(title))",
  });
  return (res.data.sheets ?? []).map((s) => s.properties?.title as string);
}

// タブの全値を string[][] で読む（存在しなければ []）。列ズレを避けるため値は文字列のまま返す。
export async function readTabValues(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  title: string,
): Promise<string[][]> {
  const titles = await listTabTitles(sheets, spreadsheetId);
  if (!titles.includes(title)) return [];
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `'${title}'`,
    valueRenderOption: "UNFORMATTED_VALUE",
  });
  const rows = (res.data.values ?? []) as unknown[][];
  return rows.map((r) => r.map((c) => (c == null ? "" : String(c))));
}

// 非表示タブ（_控え・_リスト）を確保して値を書く。シートを非表示にし、全面「警告のみ」保護する。
export async function writeHiddenTab(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  title: string,
  values: CellValue[][],
): Promise<number> {
  const meta = await loadSheetMeta(sheets, spreadsheetId);
  const ensured = await ensureSheet(sheets, spreadsheetId, title, meta);
  const sheetId = ensured.sheetId;
  const self = ensured.meta.find((m) => m.sheetId === sheetId);

  await sheets.spreadsheets.values.clear({ spreadsheetId, range: `'${title}'` });
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `'${title}'!A1`,
    valueInputOption: "RAW",
    requestBody: { values: values as (string | number)[][] },
  });

  const requests: sheets_v4.Schema$Request[] = [];
  for (const pid of self?.protectedRangeIds ?? []) {
    requests.push({ deleteProtectedRange: { protectedRangeId: pid } });
  }
  requests.push({
    updateSheetProperties: {
      properties: { sheetId, hidden: true },
      fields: "hidden",
    },
  });
  requests.push({
    addProtectedRange: {
      protectedRange: {
        range: { sheetId },
        warningOnly: true,
        description: "HIIRAGIアプリの内部データです（編集しないでください）。",
      },
    },
  });
  await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } });
  return sheetId;
}
