// 部品バリアント（売り方）の価格表示ロジックを 1 か所に集約する共有ヘルパー。
//
// これらは従来 app/dashboard/parts-inventory/variants-section.tsx の
// PriceMarkupGroup 内にインラインで書かれていた計算と**完全に同一**の式である。
// 金額表（Googleスプレッドシート書き出し）が画面と寸分違わぬ値を出すために、
// 画面側（variants-section.tsx）とシート側（lib/google 経由の書き出し）の双方から
// この関数を import して使う。独自計算式を新設しない、が設計方針（AGENTS/依頼準拠）。
//
// markup_rate は DB 内部では小数（0.8 = 80%）。

// 業販価格 = 定価 × 掛け率（整数丸め）。どちらか欠ければ null。
//   variants-section.tsx の initialBulk / recalcBulkFromRate と同じ Math.round。
export function variantBusinessPrice(
  listPrice: number | null,
  markupRate: number | null,
): number | null {
  if (listPrice == null || markupRate == null) return null;
  const v = listPrice * markupRate;
  return Number.isFinite(v) ? Math.round(v) : null;
}

// 掛け率（小数）を画面表示の「％数値」に変換する。0.8 → 80、0.955 → 95.5（小数1桁）。
//   variants-section.tsx の initialPct と同じ Math.round(rate * 1000) / 10。
export function markupRateToPercent(markupRate: number | null): number | null {
  if (markupRate == null || !Number.isFinite(markupRate)) return null;
  return Math.round(markupRate * 1000) / 10;
}

// 画面表示の「％数値」を掛け率（小数）に戻す。80 → 0.8、95.5 → 0.955。
//   variants-section.tsx の送信値 markupRateValue（= n / 100）と同じ換算。
//   シート→アプリ取り込み時に、シートの掛率(%)列を DB の markup_rate（小数）へ戻すのに使う。
export function markupPercentToRate(percent: number | null): number | null {
  if (percent == null || !Number.isFinite(percent)) return null;
  return percent / 100;
}
