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
  variant?: SetMap; // 売り方フィールド（new_part / new_variant）
  menu?: SetMap; // 新規メニュー（new_menu）
  warning?: string; // 注意表示（例: 車種指定のみの新規部品＝汎用の売り方が無い）
};

export type RemovedItem = { title: string };
export type InputError = { title: string; message: string };

export type ImportPlan = {
  reflectUpdates: UpdateItem[]; // ⑤変更あり（衝突なし・反映対象）
  conflicts: UpdateItem[]; // ①要確認（衝突）
  newParts: NewItem[]; // ②新規部品
  newVariants: NewItem[]; // ③売り方追加
  newMenus: NewItem[]; // ④新規メニュー
  ambiguous: NewItem[]; // ①要確認（新規の行き先が複数候補）
  errors: InputError[]; // ①要確認（入力エラー）
  unchangedCount: number; // ⑥変更なし（件数のみ）
  removed: RemovedItem[]; // ⑦取り込まない（シートから消えた）
  url: string; // スプレッドシートを開くリンク
  multiple: boolean; // 目印付きシートが複数あった
};

// 確認画面 → 確定（commitSheetImport）へ送る、ユーザー解決後の選択。
export type ResolvedUpdate = { set: SetMap; expected: SetMap; entity: "part" | "variant" | "menu"; targetId: string };
export type ResolvedNewPart = { part: SetMap; variant: SetMap };
export type ResolvedNewVariant = { partId: string; variant: SetMap };
export type ResolvedNewMenu = { menu: SetMap };

export type ImportSelection = {
  updates: ResolvedUpdate[];
  newParts: ResolvedNewPart[];
  newVariants: ResolvedNewVariant[];
  newMenus: ResolvedNewMenu[];
};

export type CommitImportResult =
  | { ok: true; updated: number; created: number }
  | { ok: false; code: "stale" | "not_connected" | "error"; message: string };
