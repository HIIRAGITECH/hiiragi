import type { WorkMenuItem } from "@/lib/types";

// 作業メニューの「売値 / 原価」表示ロジックを 1 か所に集約する共有ヘルパー。
//
// メニュー単機能化 段1（2026-06-10）以降、売値は default_unit_price、原価は
// labor_cost_price が現行列。ただし旧データ（段1前に作られた「工賃＋部品」二本立て
// メニュー）のために救済フォールバックを持つ。画面（work-menus-table.tsx の total ほか）と
// 金額表（Googleスプレッドシート書き出し）が同じ値になるよう、両者からこの関数を使う。
//
// markup_rate は DB 内部では小数（0.8 = 80%）。％表示は lib/parts/pricing の
// markupRateToPercent と共通の考え方（掛率の意味づけはメニュー売値全体）。

type MenuPriceFields = Pick<
  WorkMenuItem,
  | "default_unit_price"
  | "default_labor_cost"
  | "default_parts_cost"
  | "labor_cost_price"
  | "parts_cost_price"
>;

// 売値: 現行は default_unit_price。旧データ（default_labor_cost / default_parts_cost の
// いずれかが正）のときはその合算を採用する。
//   work-menus-table.tsx の `total` と同一の式。
export function workMenuSellPrice(m: MenuPriceFields): number {
  return m.default_labor_cost > 0 || m.default_parts_cost > 0
    ? m.default_labor_cost + m.default_parts_cost
    : m.default_unit_price;
}

// 原価: 現行は labor_cost_price。0 のときだけ旧 parts_cost_price にフォールバック
// （旧データ救済。items-form の原価表示が labor_cost_price 優先・parts_cost_price 補完なのに揃える）。
export function workMenuCostPrice(m: MenuPriceFields): number {
  return m.labor_cost_price > 0 ? m.labor_cost_price : m.parts_cost_price;
}

// 粗利 = 売値 − 原価。
export function workMenuProfit(m: MenuPriceFields): number {
  return workMenuSellPrice(m) - workMenuCostPrice(m);
}
