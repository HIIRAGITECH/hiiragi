"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import type { MovementType } from "@/lib/types";

// swap: 入れた社内品番がほかの有効部品の番号だったとき（編集画面のみ）。フォームは「入れ替えますか？」を出し、
//       OK なら swap=<相手の部品ID>|<自分の今の番号> を付けて送り直す（updatePartAndVariants → app_swap_part_codes）。
export type SwapProposal = { otherId: string; otherLabel: string; code: string; myCode: string };
export type FormState = { error: string; swap?: SwapProposal } | undefined;

function pickString(formData: FormData, key: string): string | null {
  const v = formData.get(key);
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed === "" ? null : trimmed;
}

function pickNumber(formData: FormData, key: string, fallback = 0): number {
  const s = pickString(formData, key);
  if (s === null) return fallback;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

// 売価は任意入力。空のときは null、数値なら ≥0 でなければ null（不正値は記録しない）。
function pickNullableNumber(formData: FormData, key: string): number | null {
  const s = pickString(formData, key);
  if (s === null) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function pickBool(formData: FormData, key: string): boolean {
  const v = formData.get(key);
  return v === "on" || v === "true" || v === "1";
}

// vehicle_tags はクライアントから JSON.stringify(string[]) で送る。防御的に再正規化する。
function pickStringArray(formData: FormData, key: string): string[] {
  const v = formData.get(key);
  if (typeof v !== "string" || v.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of parsed) {
    if (typeof x !== "string") continue;
    const t = x.trim();
    if (t === "" || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

// フォーム共通のペイロード（編集時は initial_stock_quantity を読まない）。
// 二階建て化（2026-06-24）: 社内品番(internal_code)と売価(sale_price)は本体から外し、
// 「売り方」＝バリアント側（part_number / list_price）で持つ。本体の旧2列は触らない
// （既存データのフォールバック・ロールバック保険のため残置）。
type PartPayload = {
  name: string;
  // 表示名（明細・請求書に出す／寸法を含まない）。必須。
  display_name: string;
  // 寸法（社内用）。任意。
  dimension: string | null;
  // 段階4: 1階 cost_price は「2階 仕入れ値の最安値」でDBトリガが自動設定するため、ここでは持たない。
  show_in_detail: boolean;
  reorder_point: number;
  supplier: string | null;
  unit: string | null;
  memo: string | null;
  // 在庫を追跡するか。未チェック時は checkbox が送られず pickBool が false を返す＝既定「追跡しない」。
  track_stock: boolean;
  // 部品カテゴリ 段階2: 選ばれた末端カテゴリの id（未分類は null）。
  // ここでは raw の文字列を持つだけ。所有者検証は resolveCategoryId で行い、DB に入れる直前に確定する。
  category_id: string | null;
  // 社内品番（名札）。空なら自動採番、手入力ならその値（テナント内一意）。
  // 採番トリガとの競合を避けるため本体 insert/update には含めず、別途適用する（applyInternalCode）。
  internal_code: string | null;
};

function readPartPayload(formData: FormData): PartPayload | { error: string } {
  const name = pickString(formData, "name");
  if (!name) return { error: "管理名は必須です。" };
  const display_name = pickString(formData, "display_name");
  if (!display_name) return { error: "表示名は必須です。" };
  return {
    name,
    display_name,
    dimension: pickString(formData, "dimension"),
    show_in_detail: pickBool(formData, "show_in_detail"),
    reorder_point: pickNumber(formData, "reorder_point", 0),
    supplier: pickString(formData, "supplier"),
    unit: pickString(formData, "unit"),
    memo: pickString(formData, "memo"),
    track_stock: pickBool(formData, "track_stock"),
    category_id: pickString(formData, "category_id"),
    internal_code: pickString(formData, "internal_code"),
  };
}

// 社内品番（名札）を手入力値で上書きし、カウンタを前進させる（採番トリガとぶつからないよう本体更新とは別手順）。
// internal_code の直接 UPDATE は採番トリガ（category_id 変更時のみ発火）を起こさない。
// 空（null）のときは何もしない（＝新規は自動採番のまま／編集は現状維持）。
async function applyInternalCode(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  partId: string,
  rawCode: string | null,
): Promise<{ error: string } | null> {
  const code = (rawCode ?? "").trim();
  if (code === "") return null;
  // 重複チェックは「削除されていない部品」の中だけで行う（2026-12-01）。
  //   削除済み部品が持っている番号は空き番号＝手入力で再利用できる（DBの一意インデックスも
  //   parts_inventory_user_internal_code_active_uniq で deleted_at IS NULL の行だけを見ている）。
  //   自分自身は除く。
  const { data: dup } = await supabase
    .from("parts_inventory")
    .select("id, name")
    .eq("user_id", userId)
    .eq("internal_code", code)
    .is("deleted_at", null)
    .neq("id", partId)
    .limit(1)
    .maybeSingle();
  if (dup) {
    return { error: `社内品番「${code}」は部品「${dup.name}」で使われています（テナント内で重複できません）。` };
  }
  const { error } = await supabase
    .from("parts_inventory")
    .update({ internal_code: code })
    .eq("id", partId)
    .eq("user_id", userId);
  if (error) {
    if (error.code === "23505") return { error: `社内品番「${code}」は既に使われています（テナント内で重複できません）。` };
    return { error: `社内品番の更新に失敗しました: ${error.message}` };
  }
  // 「記号-記号-数字」の形ならカウンタを前進（自動採番とぶつからないように）。
  await supabase.rpc("app_advance_part_counter", { p_user: userId, p_code: code });
  return null;
}

// カテゴリ紐付けの安全化: 送られてきた category_id が「このユーザーが所有する存在するカテゴリ」の
// ときだけ採用する。他テナントの id・存在しない id（保存中に削除された等）は null（未分類）に丸める。
// DB の FK はテナントを見ないため、ここでクロステナント参照を防ぐ。ON DELETE SET NULL の思想に沿って
// 不正・消滅カテゴリは「未分類」に落とすだけで、保存自体は失敗させない。
async function resolveCategoryId(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  raw: string | null,
): Promise<string | null> {
  if (!raw) return null;
  const { data } = await supabase
    .from("part_categories")
    .select("id")
    .eq("id", raw)
    .eq("user_id", userId)
    .maybeSingle();
  return data ? raw : null;
}

// 新規作成: 価格カード（VariantEditorFields）も編集画面と同じ card_keys / card_<key>_* で受け取り、
// 本体＋複数バリアントを一括作成する。display_order は一覧の最上部（既存最小 - 1）に採番する。
// 初期在庫があれば stock_movements に 'in' で記録。redirect で一覧へ戻る（従来挙動を維持）。
export async function createPart(
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  // ① 本体のバリデーション
  const result = readPartPayload(formData);
  if ("error" in result) return result;

  // ① 価格カードのバリデーション（本体INSERT前に弾く＝検証失敗で親が孤立しないように）
  const desired = parseDesiredCards(formData);
  if ("error" in desired) return desired;
  const singleGeneralErr = checkSingleGeneral(desired);
  if (singleGeneralErr) return singleGeneralErr;

  const initial_stock = pickNumber(formData, "initial_stock_quantity", 0);

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "認証エラー: 再度ログインしてください。" };

  // D: 新規は一覧の一番上に出す。既存最小 - 1 を採番（D&D の reorderParts が後で 0..n-1 に
  //    振り直すまで先頭になる。負値は movePart の一時値と同様に許容）。
  const { data: minRow } = await supabase
    .from("parts_inventory")
    .select("display_order")
    .eq("user_id", user.id)
    .order("display_order", { ascending: true })
    .limit(1)
    .maybeSingle();
  const nextOrder =
    typeof minRow?.display_order === "number" ? minRow.display_order - 1 : 0;

  // カテゴリは所有者検証を通してから保存（不正・消滅は未分類）。
  result.category_id = await resolveCategoryId(
    supabase,
    user.id,
    result.category_id,
  );

  // 社内品番は採番トリガと競合するため本体 insert に含めない（下で別途適用）。
  const { internal_code: manualCode, ...partCols } = result;
  const { data: inserted, error } = await supabase
    .from("parts_inventory")
    .insert({
      ...partCols,
      stock_quantity: initial_stock,
      display_order: nextOrder,
      user_id: user.id,
    })
    .select("id")
    .single();
  if (error || !inserted) {
    return { error: `登録に失敗しました: ${error?.message ?? "unknown"}` };
  }

  // 手入力の社内品番があれば自動採番を上書き（空なら自動のまま）。
  const codeErr = await applyInternalCode(supabase, user.id, inserted.id, manualCode);
  if (codeErr) return codeErr;

  // 二階建て化: 本体INSERTに続けて価格カード（売り方＝バリアント）を作る。
  // カードがあればカード配列順に複数INSERT。カードが1枚も無いときは「部品は必ず価格を持つ」運用を
  // 守るため、空の汎用バリアント（車種空）を1件だけ作る（UI は seedEmpty で常に1枚出すが防御的に）。
  // 失敗時は本体だけ残るが、編集画面で価格を追加できるため致命傷にはしない（エラーは返す）。
  const cardsToInsert =
    desired.length > 0
      ? desired.map((d, i) => ({
          user_id: user.id,
          part_id: inserted.id,
          part_number: d.part_number,
          cost_price: d.cost_price,
          list_price: d.list_price,
          markup_rate: d.markup_rate,
          vehicle_tags: d.vehicle_tags,
          display_order: i,
        }))
      : [
          {
            user_id: user.id,
            part_id: inserted.id,
            part_number: null,
            cost_price: null,
            list_price: null,
            markup_rate: null,
            vehicle_tags: [],
            display_order: 0,
          },
        ];
  const { error: variantErr } = await supabase
    .from("parts_inventory_variants")
    .insert(cardsToInsert);
  if (variantErr) {
    return {
      error: `部品は登録しましたが、価格の保存に失敗しました（編集画面から追加してください）: ${variantErr.message}`,
    };
  }

  // 初期在庫があれば履歴を残す。unit_cost は売り方の仕入れ値の最安値（無ければ null）。
  if (initial_stock > 0) {
    const minCardCost = desired.reduce<number | null>(
      (m, d) => (d.cost_price != null ? (m == null ? d.cost_price : Math.min(m, d.cost_price)) : m),
      null,
    );
    await supabase.from("stock_movements").insert({
      user_id: user.id,
      part_id: inserted.id,
      movement_type: "in" satisfies MovementType,
      quantity: initial_stock,
      unit_cost: minCardCost,
      memo: "初期在庫",
    });
  }

  revalidatePath("/dashboard/parts-inventory");
  redirect("/dashboard/parts-inventory");
}

// 更新: 在庫数 (stock_quantity) は触らない（入庫/棚卸で変える運用）。
export async function updatePart(
  id: string,
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const result = readPartPayload(formData);
  if ("error" in result) return result;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "認証エラー: 再度ログインしてください。" };

  result.category_id = await resolveCategoryId(
    supabase,
    user.id,
    result.category_id,
  );

  const { error } = await supabase
    .from("parts_inventory")
    .update(result)
    .eq("id", id)
    .eq("user_id", user.id);
  if (error) return { error: `更新に失敗しました: ${error.message}` };

  revalidatePath("/dashboard/parts-inventory");
  redirect("/dashboard/parts-inventory");
}

// 編集画面で入れた社内品番が、ほかの有効部品の番号かを調べ、必要なら入れ替える。
//   null を返したら保存を続けてよい。FormState を返したら（確認・エラー）そこで止める。
async function maybeSwapInternalCode(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  partId: string,
  rawCode: string | null,
  swapToken: string | null,
): Promise<FormState | null> {
  const code = (rawCode ?? "").trim();
  if (code === "") return null;
  const { data: me } = await supabase
    .from("parts_inventory")
    .select("internal_code")
    .eq("id", partId)
    .eq("user_id", userId)
    .maybeSingle();
  const myCode = ((me?.internal_code as string | null) ?? "").trim();
  if (code === myCode) return null;
  const { data: other } = await supabase
    .from("parts_inventory")
    .select("id, name, display_name")
    .eq("user_id", userId)
    .eq("internal_code", code)
    .is("deleted_at", null)
    .neq("id", partId)
    .limit(1)
    .maybeSingle();
  if (!other) return null; // 空き番号＝今までどおり applyInternalCode で付ける
  const otherLabel = ((other.display_name as string | null) ?? "").trim() || (other.name as string);
  if (myCode === "") {
    return { error: `社内品番「${code}」は部品「${otherLabel}」で使われています。この部品には社内品番が無いため入れ替えできません（空き番号を入れてください）。` };
  }
  const expectedToken = `${other.id}|${myCode}`;
  if (swapToken !== expectedToken) {
    // 未確認、または確認後に相手・自分の番号が変わった → もう一度確認を出す。
    return {
      error: `社内品番「${code}」は部品「${otherLabel}」で使われています。`,
      swap: { otherId: other.id as string, otherLabel, code, myCode },
    };
  }
  const { error } = await supabase.rpc("app_swap_part_codes", {
    p_part_id: partId,
    p_other_id: other.id,
    p_expected_code: myCode,
    p_expected_other_code: code,
  });
  if (error) {
    if (error.message.includes("STALE")) {
      return { error: "確認中に社内品番が変わりました。画面を開き直してからもう一度お試しください。" };
    }
    return { error: `社内品番の入れ替えに失敗しました: ${error.message}` };
  }
  return null;
}

// 1カード（売り方＝バリアント）の希望状態。id があれば既存、無ければ新規。
type DesiredCard = {
  id: string | null;
  part_number: string | null;
  // 仕入れ値（段階4）。1階 cost_price はこの最安値で自動決定（DBトリガ）。
  cost_price: number | null;
  list_price: number | null;
  markup_rate: number | null;
  vehicle_tags: string[];
};

// 編集画面の価格カード（VariantEditorFields）を FormData から読み出す。
//   card_keys: 並んでいるカードのキー配列（JSON）。各カードは card_<key>_* で送られる。
function parseDesiredCards(formData: FormData): DesiredCard[] | { error: string } {
  const keysRaw = formData.get("card_keys");
  let keys: string[] = [];
  if (typeof keysRaw === "string" && keysRaw.trim() !== "") {
    try {
      const parsed = JSON.parse(keysRaw);
      if (Array.isArray(parsed)) {
        keys = parsed.filter((k): k is string => typeof k === "string");
      }
    } catch {
      return { error: "送信データが不正です。画面を再読み込みしてください。" };
    }
  }
  return keys.map((k) => ({
    id: pickString(formData, `card_${k}_id`),
    part_number: pickString(formData, `card_${k}_part_number`),
    cost_price: pickNullableNumber(formData, `card_${k}_cost_price`),
    list_price: pickNullableNumber(formData, `card_${k}_list_price`),
    markup_rate: pickNullableNumber(formData, `card_${k}_markup_rate`),
    vehicle_tags: pickStringArray(formData, `card_${k}_vehicle_tags`),
  }));
}

// 案A: 「車種空（全車種共通）」カードは 1 部品につき 1 枚まで。新規(createPart)・編集
// (updatePartAndVariants) の両方でこの検証を共有する。違反時はエラーを返し、何も保存しない。
function checkSingleGeneral(desired: DesiredCard[]): { error: string } | null {
  const emptyCount = desired.filter((d) => d.vehicle_tags.length === 0).length;
  if (emptyCount > 1) {
    return {
      error:
        "全車種共通の価格（車種を指定しないカード）は1つだけです。車種を指定するか、既存の共通価格を編集してください。",
    };
  }
  return null;
}

// 編集画面の単一「更新する」: 本体（parts_inventory）と価格カード（parts_inventory_variants）を
// まとめて保存する。本体フォームと価格エディタを同じ <form> に同居させ、その submit で呼ばれる。
//
// 手順: ①本体・価格を両方バリデーション（どちらか不正なら何も保存せずエラー返却）
//       ②本体 update → ③価格カードを DB と突き合わせて 更新/挿入/ソフト削除（display_order=並び順）
// 在庫数 (stock_quantity) は触らない（入庫/棚卸で変える運用）。
//
// 案A: 「車種空（全車種共通）」カードは 1 部品につき 1 枚まで。2枚以上は弾く（本体も保存しない）。
export async function updatePartAndVariants(
  id: string,
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  // ① 本体のバリデーション
  const body = readPartPayload(formData);
  if ("error" in body) return body;

  // ① 価格カードのバリデーション
  const desired = parseDesiredCards(formData);
  if ("error" in desired) return desired;
  const singleGeneralErr = checkSingleGeneral(desired);
  if (singleGeneralErr) return singleGeneralErr;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "認証エラー: 再度ログインしてください。" };

  // 所有確認（本体）。
  const { data: parent } = await supabase
    .from("parts_inventory")
    .select("id")
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (!parent) return { error: "対象の部品が見つかりません。" };

  // カテゴリは所有者検証を通してから保存（不正・消滅は未分類）。
  body.category_id = await resolveCategoryId(supabase, user.id, body.category_id);

  // ①' 社内品番の入れ替え（2026-12-01）。入れた番号がほかの有効部品の番号なら、まず確認を返す（何も保存しない）。
  //   確認 OK で送り直されたら（swap=相手ID|自分の今の番号）、2つの番号を RPC で1回で入れ替えてから保存を続ける。
  //   入れ替え後は下の applyInternalCode が同じ番号を付け直すだけ（重複なし・カウンタは greatest で進まない）。
  const swapErr = await maybeSwapInternalCode(supabase, user.id, id, body.internal_code, pickString(formData, "swap"));
  if (swapErr) return swapErr;

  // ② 本体 update（社内品番は採番トリガと競合するため本体更新に含めず、下で別途適用）。
  const { internal_code: manualCode, ...bodyCols } = body;
  const { error: bodyErr } = await supabase
    .from("parts_inventory")
    .update(bodyCols)
    .eq("id", id)
    .eq("user_id", user.id);
  if (bodyErr) return { error: `更新に失敗しました: ${bodyErr.message}` };

  // 手入力の社内品番があれば上書き（空なら現状維持）。
  const codeErr = await applyInternalCode(supabase, user.id, id, manualCode);
  if (codeErr) return codeErr;

  // ③ 価格カードの突き合わせ。現在のアクティブなバリアント id 群を取得。
  const { data: existingRows } = await supabase
    .from("parts_inventory_variants")
    .select("id")
    .eq("part_id", id)
    .eq("user_id", user.id)
    .is("deleted_at", null);
  const existingIds = new Set((existingRows ?? []).map((r) => r.id as string));
  const submittedIds = new Set(
    desired
      .map((d) => d.id)
      .filter((vid): vid is string => !!vid && existingIds.has(vid)),
  );

  // 画面から消えた既存カード = ソフト削除。
  const toDelete = [...existingIds].filter((vid) => !submittedIds.has(vid));
  if (toDelete.length > 0) {
    const { error } = await supabase
      .from("parts_inventory_variants")
      .update({ deleted_at: new Date().toISOString() })
      .in("id", toDelete)
      .eq("user_id", user.id);
    if (error) return { error: `価格カードの削除に失敗しました: ${error.message}` };
  }

  // カード並び順で更新/挿入。display_order = 並び位置。
  for (let i = 0; i < desired.length; i++) {
    const d = desired[i];
    const fields = {
      part_number: d.part_number,
      cost_price: d.cost_price,
      list_price: d.list_price,
      markup_rate: d.markup_rate,
      vehicle_tags: d.vehicle_tags,
      display_order: i,
    };
    if (d.id && existingIds.has(d.id)) {
      const { error } = await supabase
        .from("parts_inventory_variants")
        .update(fields)
        .eq("id", d.id)
        .eq("user_id", user.id)
        .eq("part_id", id);
      if (error) return { error: `価格カードの更新に失敗しました: ${error.message}` };
    } else {
      const { error } = await supabase
        .from("parts_inventory_variants")
        .insert({ ...fields, user_id: user.id, part_id: id });
      if (error) return { error: `価格カードの追加に失敗しました: ${error.message}` };
    }
  }

  revalidatePath("/dashboard/parts-inventory");
  redirect("/dashboard/parts-inventory");
}

// 仕入れ品番（売り方＝バリアント）を別の部品へ付け替える（シートの名札書き換えと同じ操作をアプリから）。
// 原価の再計算は DB トリガ任せ（part_id 変更で新旧部品とも再計算）。汎用1部品1つの規則は付け替え後の状態で判定。
export async function reparentVariant(
  variantId: string,
  toPartId: string,
): Promise<{ error: string } | { success: true }> {
  if (!variantId || !toPartId) return { error: "対象が指定されていません。" };
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "認証エラー: 再度ログインしてください。" };

  const { data: v } = await supabase
    .from("parts_inventory_variants")
    .select("id, part_id, vehicle_tags")
    .eq("id", variantId)
    .eq("user_id", user.id)
    .is("deleted_at", null)
    .maybeSingle();
  if (!v) return { error: "対象の仕入れ品番が見つかりません。" };
  if (v.part_id === toPartId) return { error: "すでにその部品に属しています。" };

  const { data: target } = await supabase
    .from("parts_inventory")
    .select("id, name")
    .eq("id", toPartId)
    .eq("user_id", user.id)
    .is("deleted_at", null)
    .maybeSingle();
  if (!target) return { error: "移動先の部品が見つかりません。" };

  // 付け替えるのが全車種共通（車種空）なら、移動先に既に共通売り方が無いか確認（1部品に1つまで）。
  const isGeneric = Array.isArray(v.vehicle_tags) && v.vehicle_tags.length === 0;
  if (isGeneric) {
    const { data: targetVars } = await supabase
      .from("parts_inventory_variants")
      .select("vehicle_tags")
      .eq("part_id", toPartId)
      .eq("user_id", user.id)
      .is("deleted_at", null);
    const generics = (targetVars ?? []).filter(
      (x) => ((x.vehicle_tags as string[] | null) ?? []).length === 0,
    ).length;
    if (generics >= 1) {
      return {
        error:
          "移動先には既に全車種共通の売り方があります（1部品に1つまで）。車種を指定するか、移動先の共通売り方を解消してください。",
      };
    }
  }

  const { error } = await supabase
    .from("parts_inventory_variants")
    .update({ part_id: toPartId })
    .eq("id", variantId)
    .eq("user_id", user.id);
  if (error) return { error: `付け替えに失敗しました: ${error.message}` };

  revalidatePath("/dashboard/parts-inventory");
  return { success: true };
}

// 物理削除はしない（Step 3 で受注との連携が始まるため、過去の出庫履歴が孤立するのを避ける）。
// ソフトデリート → 復元のみを提供する。
export async function softDeletePart(
  id: string,
): Promise<{ error: string } | { success: true }> {
  if (!id) return { error: "ID が不正です。" };
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "認証エラー: 再度ログインしてください。" };

  const { error } = await supabase
    .from("parts_inventory")
    .update({ deleted_at: new Date().toISOString() })
    .eq("id", id)
    .eq("user_id", user.id);
  if (error) return { error: `非表示化に失敗しました: ${error.message}` };

  revalidatePath("/dashboard/parts-inventory");
  return { success: true };
}

// 復元（2026-12-01 以降）: 削除済み部品の社内品番は「空き番号」なので、復元する間に別の部品が
//   その番号を使っていることがある。そのときは**復元する側の社内品番を空にして**復元し、
//   notice で画面に知らせる（番号は編集画面で付け直せる）。削除済み行の番号は普段は消さない。
export async function restorePart(
  id: string,
): Promise<{ error: string } | { success: true; notice?: string }> {
  if (!id) return { error: "ID が不正です。" };
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "認証エラー: 再度ログインしてください。" };

  const { data: target } = await supabase
    .from("parts_inventory")
    .select("internal_code")
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (!target) return { error: "対象の部品が見つかりません。" };

  const code = (target.internal_code ?? "").trim();
  let notice: string | undefined;

  // 番号が有効な部品に使われていれば、復元する側の番号を手放す。
  if (code !== "") {
    const { data: holder } = await supabase
      .from("parts_inventory")
      .select("name")
      .eq("user_id", user.id)
      .eq("internal_code", code)
      .is("deleted_at", null)
      .neq("id", id)
      .limit(1)
      .maybeSingle();
    if (holder) {
      notice = `社内品番「${code}」は部品「${holder.name}」が使っているため、復元した部品の社内品番は空にしました。必要なら編集画面で付け直してください。`;
    }
  }

  const { error } = await supabase
    .from("parts_inventory")
    .update(notice ? { deleted_at: null, internal_code: null } : { deleted_at: null })
    .eq("id", id)
    .eq("user_id", user.id);

  // 判定と復元の間に他の操作が同じ番号を取った場合（まれ）も、番号を空にして復元し直す。
  if (error?.code === "23505") {
    const { error: retryErr } = await supabase
      .from("parts_inventory")
      .update({ deleted_at: null, internal_code: null })
      .eq("id", id)
      .eq("user_id", user.id);
    if (retryErr) return { error: `復元に失敗しました: ${retryErr.message}` };
    notice = `社内品番「${code}」は別の部品が使っているため、復元した部品の社内品番は空にしました。必要なら編集画面で付け直してください。`;
  } else if (error) {
    return { error: `復元に失敗しました: ${error.message}` };
  }

  revalidatePath("/dashboard/parts-inventory");
  return notice ? { success: true, notice } : { success: true };
}

// 複製: 在庫数は引き継がず 0 から開始（同名 → 「（コピー）」サフィックス）。
// 履歴も複製しない。display_order は末尾。
export async function duplicatePart(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  if (!id) return;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return;

  const { data: src } = await supabase
    .from("parts_inventory")
    // internal_code は複製しない（同じ category なら DB トリガが新しい番号を採番する＝一意制約を守る）。
    .select(
      "name, display_name, dimension, external_code, cost_price, sale_price, show_in_detail, reorder_point, supplier, unit, memo, track_stock, category_id",
    )
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (!src) return;

  const { data: maxRow } = await supabase
    .from("parts_inventory")
    .select("display_order")
    .eq("user_id", user.id)
    .order("display_order", { ascending: false })
    .limit(1)
    .maybeSingle();
  const nextOrder =
    typeof maxRow?.display_order === "number" ? maxRow.display_order + 1 : 0;

  const { data: inserted } = await supabase
    .from("parts_inventory")
    .insert({
      ...src,
      name: `${src.name}（コピー）`,
      stock_quantity: 0,
      display_order: nextOrder,
      user_id: user.id,
    })
    .select("id")
    .single();

  // 二階建て化（2026-06-24）: 売り方（標準＋車種別バリアント）も複製する。
  // これをしないと、複製した部品が売価を持たない（新規部品は本体 sale_price が空のため）。
  if (inserted?.id) {
    const { data: srcVariants } = await supabase
      .from("parts_inventory_variants")
      .select("part_number, cost_price, list_price, vehicle_tags, markup_rate, maker, note, display_order")
      .eq("part_id", id)
      .eq("user_id", user.id)
      .is("deleted_at", null);
    if (srcVariants && srcVariants.length > 0) {
      await supabase.from("parts_inventory_variants").insert(
        srcVariants.map((v) => ({
          ...v,
          user_id: user.id,
          part_id: inserted.id,
        })),
      );
    }
  }

  revalidatePath("/dashboard/parts-inventory");
  if (inserted?.id) {
    redirect(`/dashboard/parts-inventory/${inserted.id}/edit`);
  }
}

// 並び替え: 隣接行と display_order を入れ替え（フィルタ解除時のみ呼べる UI 想定）。
export async function movePart(
  id: string,
  direction: "up" | "down",
): Promise<{ error: string } | undefined> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "認証エラー: 再度ログインしてください。" };

  const { data: cur } = await supabase
    .from("parts_inventory")
    .select("id, display_order")
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (!cur) return { error: "対象が見つかりません。" };

  const op = direction === "up" ? "lt" : "gt";
  const { data: neighbor } = await supabase
    .from("parts_inventory")
    .select("id, display_order")
    .eq("user_id", user.id)
    .is("deleted_at", null)
    .filter("display_order", op, cur.display_order)
    .order("display_order", { ascending: direction !== "up" })
    .limit(1)
    .maybeSingle();
  if (!neighbor) return;

  const TEMP = -999_999_999;
  await supabase
    .from("parts_inventory")
    .update({ display_order: TEMP })
    .eq("id", cur.id)
    .eq("user_id", user.id);
  await supabase
    .from("parts_inventory")
    .update({ display_order: cur.display_order })
    .eq("id", neighbor.id)
    .eq("user_id", user.id);
  await supabase
    .from("parts_inventory")
    .update({ display_order: neighbor.display_order })
    .eq("id", cur.id)
    .eq("user_id", user.id);

  revalidatePath("/dashboard/parts-inventory");
  return undefined;
}

// 入庫登録: stock_quantity を加算し、stock_movements に 'in' として記録。
// quantity は 0 より大きい正数のみ受け付ける。
export type StockInPayload = {
  part_id: string;
  quantity: number;
  unit_cost: number | null;
  memo: string | null;
};

export async function registerStockIn(
  payload: StockInPayload,
): Promise<{ error: string } | { success: true }> {
  if (!payload.part_id) return { error: "対象部品が指定されていません。" };
  if (!Number.isFinite(payload.quantity) || payload.quantity <= 0) {
    return { error: "入庫数は 0 より大きい数値で入力してください。" };
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "認証エラー: 再度ログインしてください。" };

  const { data: cur } = await supabase
    .from("parts_inventory")
    .select("stock_quantity")
    .eq("id", payload.part_id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (!cur) return { error: "対象部品が見つかりません。" };

  const nextQty = Number(cur.stock_quantity) + payload.quantity;

  const { error: updErr } = await supabase
    .from("parts_inventory")
    .update({ stock_quantity: nextQty })
    .eq("id", payload.part_id)
    .eq("user_id", user.id);
  if (updErr) return { error: `在庫更新に失敗しました: ${updErr.message}` };

  const { error: movErr } = await supabase.from("stock_movements").insert({
    user_id: user.id,
    part_id: payload.part_id,
    movement_type: "in" satisfies MovementType,
    quantity: payload.quantity,
    unit_cost: payload.unit_cost,
    memo: payload.memo,
  });
  if (movErr) {
    // 履歴記録に失敗した場合、在庫は加算済み。整合性は失われるが
    // 障害ログは Supabase 側に残るので運用で復旧する想定。
    return { error: `履歴記録に失敗しました: ${movErr.message}` };
  }

  revalidatePath("/dashboard/parts-inventory");
  return { success: true };
}

// 棚卸調整: stock_quantity を絶対値で上書きし、差分を 'adjust' で履歴記録。
// new_quantity は ≥0 を許容（0 = 在庫なしに修正、もあり得る）。
export type StockAdjustPayload = {
  part_id: string;
  new_quantity: number;
  memo: string | null;
};

export async function adjustStock(
  payload: StockAdjustPayload,
): Promise<{ error: string } | { success: true; delta: number }> {
  if (!payload.part_id) return { error: "対象部品が指定されていません。" };
  if (!Number.isFinite(payload.new_quantity) || payload.new_quantity < 0) {
    return { error: "実在庫数は 0 以上の数値で入力してください。" };
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "認証エラー: 再度ログインしてください。" };

  const { data: cur } = await supabase
    .from("parts_inventory")
    .select("stock_quantity")
    .eq("id", payload.part_id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (!cur) return { error: "対象部品が見つかりません。" };

  const delta = payload.new_quantity - Number(cur.stock_quantity);

  // 差分 0 のときは何もしないで成功扱い（履歴も増やさない）。
  if (delta === 0) return { success: true, delta: 0 };

  const { error: updErr } = await supabase
    .from("parts_inventory")
    .update({ stock_quantity: payload.new_quantity })
    .eq("id", payload.part_id)
    .eq("user_id", user.id);
  if (updErr) return { error: `在庫更新に失敗しました: ${updErr.message}` };

  const { error: movErr } = await supabase.from("stock_movements").insert({
    user_id: user.id,
    part_id: payload.part_id,
    movement_type: "adjust" satisfies MovementType,
    quantity: delta,
    memo: payload.memo,
  });
  if (movErr) {
    return { error: `履歴記録に失敗しました: ${movErr.message}` };
  }

  revalidatePath("/dashboard/parts-inventory");
  return { success: true, delta };
}

// form action 用の薄いラッパー（削除ボタンから hidden id を受けて呼ぶ）。
export async function softDeletePartFormAction(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  await softDeletePart(id);
}
