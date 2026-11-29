// 金額表スプレッドシートの列仕様（price-sheet-schema）から生成される Sheets API リクエストを検査する。
//   - プルダウン（データ入力規則）が付くのは仕様どおりの列だけか
//   - 「警告のみ」保護が付くのは ID列・計算列だけか
//   - 仕様フラグ自体が期待どおりか（部品・作業メニューの全列）
// 実行: node scripts/check-price-sheet-schema.ts  （Node 24 は .ts を直接実行できる）
// 失敗時は非ゼロ終了。CI やリリース前チェックに使える。

import {
  MENU_COLS,
  PART_COLS,
  buildColumnFormatRequests,
  type GenCol,
  type SheetCol,
} from "../lib/google/price-sheet-schema.ts";

let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) {
    console.log(`  ✓ ${name}`);
  } else {
    failures += 1;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

// 仕様上「プルダウン／保護」が付くべき列（ヘッダ名）。ここが変わるときは意図的な変更。
const EXPECT = {
  部品: {
    dropdown: ["カテゴリ(大)", "カテゴリ(中)", "カテゴリ(小)", "在庫を追跡", "明細に出す", "削除"],
    protected: ["原価", "業販価格", "在庫数", "確保数", "部品ID", "売り方ID", "部品の更新日時", "売り方の更新日時"],
  },
  作業メニュー: {
    dropdown: ["カテゴリ", "税区分", "削除"],
    protected: ["粗利", "紐づく部品名", "メニューID", "更新日時"],
  },
};

// Sheets API のリクエストは多様な形をとるため、検査用途では緩く any で受ける（dev専用スクリプト）。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Req = Record<string, any>;

function colIndicesFromRequests(reqs: Req[]) {
  const dropdownCols: number[] = [];
  const protectCols: number[] = [];
  for (const r of reqs) {
    // ルール付き setDataValidation ＝ プルダウン（ルール無しは全消去用なので除外）。
    if (r.setDataValidation && r.setDataValidation.rule) {
      dropdownCols.push(r.setDataValidation.range.startColumnIndex);
    }
    // 列範囲の addProtectedRange ＝ 列保護。
    if (r.addProtectedRange) {
      const range = r.addProtectedRange.protectedRange.range;
      if (typeof range.startColumnIndex === "number") protectCols.push(range.startColumnIndex);
    }
  }
  return { dropdownCols: dropdownCols.sort((a, b) => a - b), protectCols: protectCols.sort((a, b) => a - b) };
}

function sorted(a: number[]) {
  return [...a].sort((x, y) => x - y);
}
function sameNums(a: number[], b: number[]) {
  const x = sorted(a);
  const y = sorted(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

function headersOf(cols: SheetCol[], idxs: number[]) {
  return idxs.map((i) => cols[i].header);
}

function checkTab(tabName: keyof typeof EXPECT, cols: SheetCol[]) {
  console.log(`\n[${tabName}] 列数=${cols.length}`);

  // 仕様フラグが期待集合と一致するか。
  const specDropdown = cols.map((c, i) => (c.dropdown ? i : -1)).filter((i) => i >= 0);
  const specProtected = cols.map((c, i) => (c.protected ? i : -1)).filter((i) => i >= 0);
  check(
    "仕様: プルダウン列が期待どおり",
    JSON.stringify(headersOf(cols, specDropdown)) === JSON.stringify(EXPECT[tabName].dropdown),
    `実際=${headersOf(cols, specDropdown).join("/")}`,
  );
  check(
    "仕様: 保護列（ID・計算列）が期待どおり",
    JSON.stringify(headersOf(cols, specProtected)) === JSON.stringify(EXPECT[tabName].protected),
    `実際=${headersOf(cols, specProtected).join("/")}`,
  );

  // 生成リクエストが仕様フラグと一致するか（dropdown には _リスト のダミーレンジを割り当てて生成）。
  const genCols: GenCol[] = cols.map((c) => ({
    kind: c.kind,
    hidden: c.hidden,
    protected: c.protected,
    dropdownRange: c.dropdown ? "_リスト!$A$2:$A$3" : undefined,
  }));
  const reqs = buildColumnFormatRequests(999, 1, 5, genCols) as Req[];
  const { dropdownCols, protectCols } = colIndicesFromRequests(reqs);

  check(
    "生成: プルダウンは仕様の列だけ",
    sameNums(dropdownCols, specDropdown),
    `生成列=${headersOf(cols, dropdownCols).join("/")}`,
  );
  check(
    "生成: 保護は仕様の列だけ",
    sameNums(protectCols, specProtected),
    `生成列=${headersOf(cols, protectCols).join("/")}`,
  );

  // 保護列はすべて「編集対象フィールドを持たない」＝ID・計算・表示専用であること。
  const protectedWithField = specProtected.filter((i) => cols[i].field).map((i) => cols[i].header);
  check("保護列に編集対象フィールドが無い（ID・計算列のみ）", protectedWithField.length === 0, protectedWithField.join("/"));
}

console.log("price-sheet-schema 検査開始");
checkTab("部品", PART_COLS);
checkTab("作業メニュー", MENU_COLS);

if (failures > 0) {
  console.error(`\n✗ 検査失敗: ${failures} 件`);
  process.exit(1);
} else {
  console.log("\n✓ 検査OK: プルダウン・保護は仕様どおりの列だけ");
}
