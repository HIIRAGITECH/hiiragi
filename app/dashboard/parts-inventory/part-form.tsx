"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { useActionState, useState } from "react";
import type { PartCategory, PartsInventory } from "@/lib/types";
import CategorySelect from "./category-select";
import type { FormState } from "./actions";

type Props = {
  action: (state: FormState, formData: FormData) => Promise<FormState>;
  initial?: PartsInventory;
  // 部品カテゴリ 段階2: 大→中→小のカスケード選択に使うテナントのカテゴリ一覧。
  categories: PartCategory[];
  submitLabel: string;
  cancelHref: string;
  // 新規・編集とも、価格エディタ（VariantEditorFields）をここに渡し、本体と同じ <form> 内に
  // 同居させて単一の submit でまとめて保存する。新規は createPart、編集は updatePartAndVariants が
  // card_keys / card_<key>_* を読んで本体＋複数バリアントを一括で保存する。
  children?: ReactNode;
};

export default function PartForm({
  action,
  initial,
  categories,
  submitLabel,
  cancelHref,
  children,
}: Props) {
  const [state, formAction, pending] = useActionState<FormState, FormData>(
    action,
    undefined,
  );

  const isEdit = !!initial;

  const [showInDetail, setShowInDetail] = useState<boolean>(
    initial?.show_in_detail ?? true,
  );

  // 在庫を追跡するか。既定は「追跡しない」(false)。追跡する部品のみ発注点判定・欠品表示の対象になる。
  const [trackStock, setTrackStock] = useState<boolean>(
    initial?.track_stock ?? false,
  );

  // 賢いデフォルト: 管理名を打つと表示名にも同じ文字を入れる（全テナント共通・分岐なし）。
  // ユーザーが表示名を自分で書き換えたら、その画面を開いている間は追従しない。
  // 編集画面は「表示名＝管理名」なら追従状態で開始、違えば追従しない。新規は両方空＝追従。
  const [name, setName] = useState<string>(initial?.name ?? "");
  const [displayName, setDisplayName] = useState<string>(
    initial?.display_name ?? "",
  );
  const [displayFollows, setDisplayFollows] = useState<boolean>(
    (initial?.display_name ?? "") === (initial?.name ?? ""),
  );

  // 社内品番は制御入力にする（エラーで戻ったときも入れた値が残る＝入れ替えの確認に使う）。
  const [internalCode, setInternalCode] = useState<string>(initial?.internal_code ?? "");
  // 入れ替えの提案は、入力欄がその番号のままのときだけ出す（書き換えたら引っ込める）。
  const swap =
    state?.swap && internalCode.trim() === state.swap.code ? state.swap : undefined;

  function onNameChange(v: string) {
    setName(v);
    if (displayFollows) setDisplayName(v);
  }
  function onDisplayChange(v: string) {
    setDisplayName(v);
    setDisplayFollows(false); // 手で編集したら追従停止
  }

  // 段階4: 原価は売り方の仕入れ値の最安値で自動決定。フォームでは編集しない（確認ダイアログも不要）。
  return (
    <form action={formAction} className="wos-card space-y-5">
      <div className="grid gap-5 sm:grid-cols-2">
        <div>
          <label htmlFor="display_name" className="wos-label">
            表示名<span className="wos-req">*</span>
          </label>
          <input
            id="display_name"
            name="display_name"
            required
            value={displayName}
            onChange={(e) => onDisplayChange(e.target.value)}
            className="wos-input"
            placeholder="例: フォークオイル"
          />
          <p className="mt-1 text-xs text-[var(--color-ink-light)]">
            明細・請求書に出る名前。管理名と同じなら自動で入ります。寸法などを見せたくないときは書き換えてください。
          </p>
        </div>
        <div>
          <label htmlFor="name" className="wos-label">
            管理名（社内用）<span className="wos-req">*</span>
          </label>
          <input
            id="name"
            name="name"
            required
            value={name}
            onChange={(e) => onNameChange(e.target.value)}
            className="wos-input"
            placeholder="例: SHOWA フォークオイル SS-19 φ43"
          />
          <p className="mt-1 text-xs text-[var(--color-ink-light)]">
            社内の管理・検索用。寸法を含めてOK（お客様には出ません）。
          </p>
        </div>
      </div>

      <div className="grid gap-5 sm:grid-cols-2">
        <div>
          <label htmlFor="dimension" className="wos-label">
            寸法（社内用） <span className="text-xs text-[var(--color-ink-light)]">（任意）</span>
          </label>
          <input
            id="dimension"
            name="dimension"
            defaultValue={initial?.dimension ?? ""}
            className="wos-input"
            placeholder="例: 43/47/15"
          />
          <p className="mt-1 text-xs text-[var(--color-ink-light)]">
            お客様には出ません。
          </p>
        </div>
        <div>
          <label htmlFor="internal_code" className="wos-label">
            社内品番 <span className="text-xs text-[var(--color-ink-light)]">（空欄で自動）</span>
          </label>
          <input
            id="internal_code"
            name="internal_code"
            value={internalCode}
            onChange={(e) => setInternalCode(e.target.value)}
            className="wos-input"
            placeholder={isEdit ? "" : "空欄のままで自動採番（FF-SP-001）"}
          />
          <p className="mt-1 text-xs text-[var(--color-ink-light)]">
            部品の「名札」です。空欄ならカテゴリ記号から「FF-SP-001」の形で自動採番。手入力も可。削除した部品の番号は使えます。{isEdit ? "ほかの部品の番号を入れると、その部品と番号を入れ替えるか確認します。" : "今ある部品と同じ番号は使えません。"}
          </p>
        </div>
      </div>

      {/* 一階＝物理部品。原価・在庫はここで共通。仕入れ品番は価格カード（2階・売り方ごと）で入力する。
          旧 external_code は編集欄を廃止（値はDBに残す）。 */}
      <div className="grid gap-5 sm:grid-cols-2">
        <div>
          <span className="wos-label">原価（自動：仕入れ値の最安値）</span>
          <div className="bg-[var(--color-cream)] border border-[var(--color-line)] px-3 py-2 text-right text-sm text-[var(--color-ink-soft)]">
            {initial ? `¥${Number(initial.cost_price ?? 0).toLocaleString("ja-JP")}` : "—"}
          </div>
          <p className="mt-1 text-xs text-[var(--color-ink-light)]">
            価格カードの「仕入れ値」の最安値が自動で原価になります。ここでは編集できません。
          </p>
        </div>
      </div>

      {/* カテゴリ（部品カテゴリ 段階2）。部品本体(一階)の属性。二階建て価格には無関係。 */}
      <CategorySelect
        categories={categories}
        initialCategoryId={initial?.category_id ?? null}
      />

      {/* 二階＝売り方（価格カード）は新規・編集とも下部の VariantEditorFields（children）で入力する。
          社内品番・定価・掛率は売り方ごとの値。車種空（全車種共通）は1枚まで。売価(sale_price)は廃止。 */}

      {/* 「明細に出す」フラグは視覚的に隠す（要素は残し checked のまま送信する）。
          DOM から消すと pickBool が false を返し間接材料扱いになるため、隠すだけにする。 */}
      <div className="hidden" aria-hidden="true">
        <label className="flex cursor-pointer items-start gap-2 text-sm">
          <input
            type="checkbox"
            name="show_in_detail"
            checked={showInDetail}
            onChange={(e) => setShowInDetail(e.target.checked)}
            className="mt-1"
          />
          <span>
            <span className="font-semibold text-[var(--color-ink)]">
              明細に出す
            </span>
          </span>
        </label>
      </div>

      <div className="grid gap-5 sm:grid-cols-2">
        {isEdit ? (
          <div>
            <span className="wos-label">現在の在庫数</span>
            <div className="bg-[var(--color-cream)] border border-[var(--color-line)] px-3 py-2 text-right text-sm text-[var(--color-ink-soft)]">
              {initial?.stock_quantity ?? 0}
              {initial?.unit ? ` ${initial.unit}` : ""}
            </div>
            <p className="mt-1 text-xs text-[var(--color-ink-light)]">
              在庫数は一覧の「入庫」「棚卸」から変更してください。
            </p>
          </div>
        ) : (
          <div>
            <label htmlFor="initial_stock_quantity" className="wos-label">
              初期在庫数
            </label>
            <input
              id="initial_stock_quantity"
              name="initial_stock_quantity"
              type="number"
              inputMode="decimal"
              min={0}
              step={1}
              defaultValue={0}
              className="wos-input text-right"
            />
            <p className="mt-1 text-xs text-[var(--color-ink-light)]">
              登録時の在庫数。0 より大きい場合は入庫履歴として記録されます。
            </p>
          </div>
        )}

        <div>
          <label htmlFor="reorder_point" className="wos-label">
            発注点
          </label>
          <input
            id="reorder_point"
            name="reorder_point"
            type="number"
            inputMode="decimal"
            min={0}
            step={1}
            defaultValue={initial?.reorder_point ?? 0}
            className="wos-input text-right"
          />
          <p className="mt-1 text-xs text-[var(--color-ink-light)]">
            在庫がこの数を下回ったら一覧で発注バッジが付きます（在庫を追跡する部品のみ）。
          </p>
        </div>
      </div>

      {/* 在庫を追跡するか。既定は追跡しない。EC 販売用など数量を正確に保ちたい部品だけ ON にする。 */}
      <div className="border border-[var(--color-line)] bg-[var(--color-cream)] px-4 py-3">
        <label className="flex cursor-pointer items-start gap-2 text-sm">
          <input
            type="checkbox"
            name="track_stock"
            checked={trackStock}
            onChange={(e) => setTrackStock(e.target.checked)}
            className="mt-1"
          />
          <span>
            <span className="font-semibold text-[var(--color-ink)]">
              在庫を追跡する
            </span>
            <span className="mt-0.5 block text-xs text-[var(--color-ink-light)]">
              ON にすると発注点を割ったとき欠品・要発注として通知します（EC 販売用など在庫数を正確に保つ部品向け）。
              OFF（既定）の部品は在庫数を表示するだけで、発注点を割っても警告しません。
            </span>
          </span>
        </label>
      </div>

      <div className="grid gap-5 sm:grid-cols-2">
        <div>
          <label htmlFor="supplier" className="wos-label">
            仕入先 <span className="text-xs text-[var(--color-ink-light)]">（任意）</span>
          </label>
          <input
            id="supplier"
            name="supplier"
            defaultValue={initial?.supplier ?? ""}
            className="wos-input"
            placeholder="例: ショウワ商会"
          />
        </div>
        <div>
          <label htmlFor="unit" className="wos-label">
            単位 <span className="text-xs text-[var(--color-ink-light)]">（任意）</span>
          </label>
          <input
            id="unit"
            name="unit"
            defaultValue={initial?.unit ?? ""}
            className="wos-input"
            placeholder="例: 個 / 本 / L"
          />
        </div>
      </div>

      <div>
        <label htmlFor="memo" className="wos-label">
          メモ <span className="text-xs text-[var(--color-ink-light)]">（任意）</span>
        </label>
        <textarea
          id="memo"
          name="memo"
          rows={3}
          defaultValue={initial?.memo ?? ""}
          className="wos-textarea"
        />
      </div>

      {/* 編集画面: 価格エディタ（同じ <form> 内）。新規登録では children なし。 */}
      {children && (
        <div className="border-t border-[var(--color-line)] pt-5">{children}</div>
      )}

      {state?.error && !swap && (
        <p role="alert" className="wos-alert warn">
          {state.error}
        </p>
      )}

      <div className="flex items-center gap-3 pt-2">
        <button type="submit" disabled={pending} className="wos-btn wos-btn-sm">
          {pending ? "保存中…" : submitLabel}
        </button>
        <Link href={cancelHref} className="wos-btn-ghost wos-btn-sm">
          キャンセル
        </Link>
      </div>

      {/* 社内品番の入れ替え確認（編集画面）。メインの保存ボタンより後ろに置く
          （Enter キーの暗黙送信は最初の submit ボタンを押す＝入れ替えを勝手に実行しないため）。OK は swap=<相手ID>|<自分の今の番号> を付けて送り直す。 */}
      {swap && (
        <div role="alert" className="wos-alert warn space-y-2">
          <p>
            社内品番「{swap.code}」は「{swap.otherLabel}」で使われています。
            「{swap.otherLabel}」と番号を入れ替えますか？
          </p>
          <p className="text-xs">
            入れ替えると、この部品が「{swap.code}」、「{swap.otherLabel}」が「{swap.myCode}」になります。ほかの入力内容もあわせて保存します。
          </p>
          <div className="flex items-center gap-3">
            <button
              type="submit"
              name="swap"
              value={`${swap.otherId}|${swap.myCode}`}
              disabled={pending}
              className="wos-btn wos-btn-sm"
            >
              {pending ? "保存中…" : "入れ替えて保存"}
            </button>
            <button
              type="button"
              onClick={() => setInternalCode(initial?.internal_code ?? "")}
              disabled={pending}
              className="wos-btn-ghost wos-btn-sm"
            >
              入れ替えない（番号を元に戻す）
            </button>
          </div>
        </div>
      )}
    </form>
  );
}
