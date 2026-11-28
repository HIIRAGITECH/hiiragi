// シート⇔アプリ取り込みで使う値の正規化ヘルパー（server/client 両用の純関数）。
//
// parseSheetNumber / normCode は、貼り付け入庫
// （app/dashboard/parts-inventory/paste-in-form.tsx の parseNumber / normCode）と
// **挙動同一**になるよう同じ実装を置いたもの。paste-in-form は "use client" の
// 非公開関数で import できないため、ここに同一ロジックを共有関数として用意する
// （既存の貼り付け入庫コードには手を入れない）。

// 数値の緩い解釈: 全角→半角(NFKC)、¥・カンマ・円・空白などを除去して数値化。空や不正は null。
// 例: "¥2,650" → 2650 / "2,684円" → 2684 / "" → null
export function parseSheetNumber(s: string | null | undefined): number | null {
  const t = (s ?? "").normalize("NFKC").replace(/[^0-9.\-]/g, "");
  if (t === "" || t === "-" || t === ".") return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

// 照合キーの正規化: trim + NFKC + 小文字化（貼り付け入庫の normCode と同一）。
export function normCode(s: string | null | undefined): string {
  return (s ?? "").trim().normalize("NFKC").toLowerCase();
}

// セル文字列の前後空白除去。空文字は null（＝「値を消す」）として扱う。
export function cleanText(s: string | null | undefined): string | null {
  const t = (s ?? "").trim();
  return t === "" ? null : t;
}

// 車種タグ: 「、」「,」「，」区切り。前後空白除去・空要素と重複を除く。
export function parseVehicleTags(s: string | null | undefined): string[] {
  const raw = (s ?? "").split(/[、,，]/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of raw) {
    const t = x.trim();
    if (t === "" || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

// 「する/しない」ラベル ⇔ boolean。
export const TRACK_TRUE = "する";
export const TRACK_FALSE = "しない";
export function labelToBool(
  s: string | null | undefined,
  trueLabel: string,
  falseLabel: string,
): boolean | null {
  const t = (s ?? "").trim();
  if (t === trueLabel) return true;
  if (t === falseLabel) return false;
  return null;
}
export function boolToLabel(v: boolean, trueLabel: string, falseLabel: string): string {
  return v ? trueLabel : falseLabel;
}

// 税区分ラベル ⇔ DB 値。
export const TAX_LABEL_BY_VALUE: Record<string, string> = {
  taxable: "課税",
  shaken_non_tax: "車検非課税",
};
export const TAX_VALUE_BY_LABEL: Record<string, string> = {
  課税: "taxable",
  車検非課税: "shaken_non_tax",
};

// 2つの配列が（順序含めて）等しいか。vehicle_tags の比較用。
export function sameStringArray(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
