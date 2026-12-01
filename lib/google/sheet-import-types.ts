// Googleスプレッドシート → アプリ取り込み（第2段）の、クライアント／サーバー共通の型。
// ここには server-only な import を置かない（確認画面のクライアントコンポーネントからも型として使う）。

export type JsonScalar = string | number | boolean | null;
// DB 列に書き込む値の集合。vehicle_tags のみ string[]。
export type SetMap = Record<string, JsonScalar | string[]>;

// 変更内容の表示用（「原価 2,650 → 2,684」の from/to）。
export type DiffField = {
  label: string;
  fromText: string;
  toText: string;
  // この列が「衝突（シート≠控え かつ アプリの今≠控え かつ シート≠アプリの今）」か。
  conflict: boolean;
};

// 既存行の更新（部品本体・売り方・メニュー）。
export type UpdateItem = {
  key: string; // UI 用の一意キー
  entity: "part" | "variant" | "menu";
  targetId: string; // 更新対象の DB id
  title: string; // 表示名
  fields: DiffField[]; // 変更/衝突のある列のみ（表示用）
  hasConflict: boolean;
  set: SetMap; // 書き込む列→値（シート側で解決済み）
  expected: SetMap; // 「アプリの今」の値（楽観ロック照合用）
};

// 新規行（新規部品 / 売り方追加 / 新規メニュー）。
export type NewItemAction = "new_part" | "attach" | "skip";
export type NewItem = {
  key: string;
  kind: "new_part" | "new_variant" | "new_menu";
  title: string;
  summary: string; // 値の要約表示
  needsChoice: boolean; // 行き先が複数候補＝要確認
  defaultAction: NewItemAction;
  attachPartId: string | null; // 売り方追加の付け先（推測 or 選択）
  candidates: { partId: string; label: string }[]; // attach 先の候補
  part?: SetMap; // 新規部品の本体フィールド（new_part）
  variant?: SetMap; // 売り方フィールド（new_part / new_variant / ambiguous）
  variants?: SetMap[]; // 複数売り方を持つ新規部品（同じ社内品番でまとめた行）
  internalCode?: string | null; // 新規部品に手書きされた社内品番（名札・空なら自動採番）
  categoryPath?: string[]; // カテゴリが「新しいカテゴリ」のとき、作成後に解決するためのパス（名前）
  menu?: SetMap; // 新規メニュー（new_menu）
  warning?: string; // 注意表示（例: 車種指定のみの新規部品＝汎用の売り方が無い）
  // 社内品番の入れ替え・循環・空いた番号の利用でつながった項目の組（確認画面でまとめて ON/OFF）。
  //   片方だけ反映すると反映後に番号が重複するため。つながりの無い項目は undefined。
  codeGroup?: string;
};

// 新しいカテゴリ（アプリに無い 大/中/小 の組み合わせ → 作ってから部品に付ける）。3階層まで。
export type NewCategory = {
  key: string;
  path: string[]; // ["大"] | ["大","中"] | ["大","中","小"]（名前）
  warning?: string; // 似た名前（空白・全半角違い）がある等の注意
};

// 削除（部品・売り方・メニュー。アプリのソフトデリートと同じ）。
export type Deletion = {
  key: string;
  entity: "part" | "variant" | "menu";
  targetId: string;
  title: string;
  warning?: string;
  // 社内品番の入れ替え・循環・空いた番号の利用でつながった項目の組（確認画面でまとめて ON/OFF）。
  //   片方だけ反映すると反映後に番号が重複するため。つながりの無い項目は undefined。
  codeGroup?: string;
};

// 棚卸（在庫数をその数にする＝アプリの adjustStock と同じ。差分を adjust で記録）。
export type Stocktake = {
  key: string;
  partId: string;
  title: string;
  fromQty: number;
  toQty: number;
  expectedQty: number; // 楽観ロック用（今の在庫数）
};

// 入庫（在庫数に足す＝アプリの入庫と同じ。in で記録・単価は仕入れ値）。
export type StockIn = {
  key: string;
  partId: string;
  title: string;
  fromQty: number;
  addQty: number;
  unitCost: number | null; // 仕入れ値（売り方の列から）
  expectedQty: number;
};

// 既存の売り方を別の既存部品へ付け替え（名札＝社内品番の書き換え）。
// 付け替えと同時に、その行の売り方の値（仕入れ値・定価等）もシートの値で書く。
export type Reparent = {
  key: string;
  variantId: string;
  toPartId: string;
  title: string;
  variant: SetMap; // 付け替え後に書く売り方の値（ホワイトリスト列）
  expectedPartId: string; // 楽観ロック用（今の part_id）
};

// 既存の売り方（1つ以上）を新しい部品として切り出し（部品項目は元の部品から）。
// 同じ新社内品番の売り方はまとめて1つの新部品へ移す（社内品番はテナント内一意のため）。
export type SplitOut = {
  key: string;
  internalCode: string; // 手書きされた社内品番（名札・新部品の社内品番）
  part: SetMap; // 新部品の本体フィールド（元部品から複製）
  moves: { variantId: string; variant: SetMap; expectedPartId: string }[]; // 移す売り方
  title: string;
  // 社内品番の入れ替え・循環・空いた番号の利用でつながった項目の組（確認画面でまとめて ON/OFF）。
  //   片方だけ反映すると反映後に番号が重複するため。つながりの無い項目は undefined。
  codeGroup?: string;
};

// 社内品番（名札）の変更＝部品の internal_code 変更（全行が同じ新番号に変わった）。
// 書いた番号の今の持ち主がその番号を手放す（持ち主も名札変更 or 部品削除）ときも、付け替えではなくこれ。
// DB（commit_sheet_import）は番号を全部はずしてから付け直す2段階なので、入れ替え・循環も1回で反映できる。
export type Rename = {
  key: string;
  partId: string;
  title: string;
  fromCode: string | null;
  toCode: string;
  expectedCode: string | null; // 楽観ロック用
  // 社内品番の入れ替え・循環・空いた番号の利用でつながった項目の組（確認画面でまとめて ON/OFF）。
  //   片方だけ反映すると反映後に番号が重複するため。つながりの無い項目は undefined。
  codeGroup?: string;
};

export type RemovedItem = { title: string };
export type InputError = { title: string; message: string };

export type ImportPlan = {
  reflectUpdates: UpdateItem[]; // 変更あり（衝突なし・反映対象）
  conflicts: UpdateItem[]; // 要確認（衝突）
  newCategories: NewCategory[]; // 新しいカテゴリ
  newParts: NewItem[]; // 新規部品
  newVariants: NewItem[]; // 仕入れ品番の追加（売り方追加）
  reparents: Reparent[]; // 仕入れ品番の付け替え
  splits: SplitOut[]; // 仕入れ品番の切り出し（新部品へ）
  renames: Rename[]; // 社内品番（名札）の変更
  deletions: Deletion[]; // 削除
  stocktakes: Stocktake[]; // 棚卸
  stockins: StockIn[]; // 入庫
  newMenus: NewItem[]; // 新規メニュー
  ambiguous: NewItem[]; // 要確認（新規の行き先が複数候補）
  errors: InputError[]; // 要確認（入力エラー）
  unchangedCount: number; // 変更なし（件数のみ）
  removed: RemovedItem[]; // 取り込まない（シートから消えた）
  url: string; // スプレッドシートを開くリンク
  multiple: boolean; // 目印付きシートが複数あった
};

// 確認画面 → 確定（commitSheetImport）へ送る、ユーザー解決後の選択。
export type ResolvedUpdate = { set: SetMap; expected: SetMap; entity: "part" | "variant" | "menu"; targetId: string };
// 新規部品：複数の売り方を持てる（同じ社内品番でまとめた行）。categoryPath は新カテゴリ解決用。
export type ResolvedNewPart = {
  part: SetMap;
  variants: SetMap[];
  internalCode: string | null;
  categoryPath?: string[];
};
export type ResolvedNewVariant = { partId: string; variant: SetMap };
export type ResolvedNewMenu = { menu: SetMap };

export type ImportSelection = {
  updates: ResolvedUpdate[];
  newCategories: NewCategory[];
  newParts: ResolvedNewPart[];
  newVariants: ResolvedNewVariant[];
  reparents: Reparent[];
  splits: SplitOut[];
  renames: Rename[];
  deletions: Deletion[];
  stocktakes: Stocktake[];
  stockins: StockIn[];
  newMenus: ResolvedNewMenu[];
};

export type CommitImportResult =
  | { ok: true; updated: number; created: number }
  | { ok: false; code: "stale" | "not_connected" | "error"; message: string };
