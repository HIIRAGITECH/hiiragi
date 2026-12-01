-- ============================================================
-- 社内品番（internal_code）の「永久欠番」をやめる＝削除済み部品の番号を空き番号にする
--   DECISIONS §4 2026-12-01（社内品番の空き番号化）参照。
--
-- 背景:
--   段階2（20261129000000）で張った一意インデックス
--     parts_inventory_user_internal_code_uniq ON (user_id, internal_code) WHERE internal_code IS NOT NULL
--   は「削除済み（deleted_at IS NOT NULL）の行」も重複判定に含めていた。
--   そのため一度削除した部品の社内品番は二度と使えない＝永久欠番になっていた。
--
-- 変更:
--   (1) 一意インデックスを「削除されていない行だけ」の部分ユニークに差し替える。
--       → 削除済み部品の番号は空き番号になり、手入力で別の部品に付けられる。
--       → 有効部品同士の重複は今までどおりブロックされる（テナント内一意は維持）。
--   (2) カテゴリ記号の変更で配下部品を振り直すトリガ（app_category_renumber）が
--       削除済み部品を触らないようにする。削除済みの行に残っている社内品番は
--       「過去の記録の表示用」なので書き換えない（＝カウンタの無駄消費も止まる）。
--
-- 変えないこと:
--   - 自動採番（parts_code_counters）は今までどおり続きから振る。空き番号の自動穴埋めはしない。
--   - 手入力で空き番号を使ってもカウンタは巻き戻さない（app_advance_part_counter の挙動そのまま）。
--   - 削除済み部品の行に残っている社内品番は消さない。
--   - 在庫引当RPC・在庫数計算・orders.items・PDF・Stripe・マイページには一切触れない。
--
-- user_id は両方の変更でキー/条件に含まれるため、他テナントへの影響はない。
-- ============================================================

-- ------------------------------------------------------------
-- (1) 一意インデックスを「有効行のみ」に差し替え
-- ------------------------------------------------------------
DROP INDEX IF EXISTS public.parts_inventory_user_internal_code_uniq;

CREATE UNIQUE INDEX IF NOT EXISTS parts_inventory_user_internal_code_active_uniq
  ON public.parts_inventory (user_id, internal_code)
  WHERE internal_code IS NOT NULL AND deleted_at IS NULL;

-- ------------------------------------------------------------
-- (2) カテゴリ記号変更時の振り直しは有効部品だけ
--     （関数本体は 20261129000000 と同一・WHERE に deleted_at IS NULL を追加しただけ）
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.app_category_renumber()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  r record;
  v_code text;
BEGIN
  FOR r IN
    WITH RECURSIVE sub AS (
      SELECT id FROM public.part_categories WHERE id = NEW.id AND user_id = NEW.user_id
      UNION ALL
      SELECT c.id FROM public.part_categories c
        JOIN sub s ON c.parent_id = s.id AND c.user_id = NEW.user_id
    )
    SELECT p.id, p.category_id, p.internal_code
      FROM public.parts_inventory p
      WHERE p.user_id = NEW.user_id
        AND p.category_id IN (SELECT id FROM sub)
        AND p.deleted_at IS NULL   -- 追加: 削除済みの番号は過去の記録として据え置く
  LOOP
    v_code := public.app_compute_internal_code(NEW.user_id, r.category_id, r.internal_code);
    IF v_code IS DISTINCT FROM r.internal_code THEN
      -- internal_code のみ更新＝ category_id は変えないので parts の採番トリガは発火しない。
      UPDATE public.parts_inventory SET internal_code = v_code
        WHERE id = r.id AND user_id = NEW.user_id;
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;

-- トリガ本体（AFTER UPDATE OF code）は 20261129000000 のまま。張り替え不要。
