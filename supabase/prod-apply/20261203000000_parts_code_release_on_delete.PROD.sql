-- ============================================================
-- 【本番適用】社内品番の「永久欠番」をやめる＝削除済み部品の番号を空き番号にする
--   migration: supabase/migrations/20261203000000_parts_code_release_on_delete.sql と同一内容
--   DECISIONS §4 2026-12-01（社内品番の空き番号化）参照
--
-- 何をするか（DDL と関数の差し替えのみ。テナントのデータ行は1行も変更しない）:
--   (1) 一意インデックス parts_inventory_user_internal_code_uniq（削除済みも含めて一意）を
--       parts_inventory_user_internal_code_active_uniq（削除されていない行だけ一意）に差し替える。
--   (2) app_category_renumber（カテゴリ記号変更で配下部品の社内品番を振り直すトリガ関数）が
--       削除済み部品を触らないようにする。
--
-- 変えないこと: 自動採番の続き番号（parts_code_counters）・削除済み行に残る社内品番の値・
--   在庫引当RPC・在庫数計算・orders.items・PDF・Stripe・マイページ。
--   user_id は index のキー / 関数の条件に含まれるため他テナントへの影響なし。
--
-- ★Supabase SQL Editor で実行。
--   手順: 【1】事前SELECT で現状確認 → 【2】BEGIN〜COMMIT（本体＋検証＋台帳）→ 【3】事後SELECT で確認。
--   ※ 事前に DRYRUN（20261203000000_parts_code_release_DRYRUN.sql）を流して PASS を確認してから実行する。
-- ============================================================

-- ============================================================
-- 【1】事前SELECT（現状確認）
--   ・index_before      … 旧インデックスがあるか（期待 1）
--   ・index_after_before… 新インデックスが既にあるか（期待 0・再実行時は 1）
--   ・renumber_fn       … 関数があるか（期待 1）
--   ・deleted_with_code … 削除済みで社内品番を持つ部品の件数（＝今回開放される番号の候補数）
--   ・active_dup        … 有効部品の中での社内品番の重複（期待 0。1以上なら中止して調査）
-- ============================================================
SELECT
  (SELECT count(*) FROM pg_class WHERE relname='parts_inventory_user_internal_code_uniq')        AS index_before,
  (SELECT count(*) FROM pg_class WHERE relname='parts_inventory_user_internal_code_active_uniq') AS index_after_before,
  (SELECT count(*) FROM pg_proc  WHERE proname='app_category_renumber')                          AS renumber_fn,
  (SELECT count(*) FROM public.parts_inventory
     WHERE deleted_at IS NOT NULL AND internal_code IS NOT NULL)                                 AS deleted_with_code,
  (SELECT count(*) FROM (
     SELECT user_id, internal_code FROM public.parts_inventory
       WHERE deleted_at IS NULL AND internal_code IS NOT NULL
       GROUP BY user_id, internal_code HAVING count(*) > 1) d)                                   AS active_dup;

-- 参考：今回「空き番号」になる社内品番の一覧（削除済みが持っていて、有効部品が誰も使っていない番号）
SELECT d.user_id, d.internal_code AS freed_code, d.name AS deleted_part_name
FROM public.parts_inventory d
WHERE d.deleted_at IS NOT NULL
  AND d.internal_code IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.parts_inventory a
     WHERE a.user_id = d.user_id AND a.internal_code = d.internal_code AND a.deleted_at IS NULL)
ORDER BY d.user_id, d.internal_code;

-- ============================================================
-- 【2】本体（1トランザクション）
-- ============================================================
BEGIN;

-- 適用前のスナップショット（データ行が1行も変わっていないことを検証で突き合わせる）
CREATE TEMP TABLE _snap_before ON COMMIT DROP AS
SELECT
  (SELECT count(*) FROM public.parts_inventory)                                 AS parts_rows,
  (SELECT count(*) FROM public.parts_inventory WHERE internal_code IS NOT NULL) AS parts_with_code,
  (SELECT coalesce(sum(next_seq), 0) FROM public.parts_code_counters)           AS counters_sum,
  (SELECT count(*) FROM public.parts_code_counters)                             AS counters_rows;

-- ------------------------------------------------------------
-- (1) 一意インデックスを「有効行のみ」に差し替え
-- ------------------------------------------------------------
DROP INDEX IF EXISTS public.parts_inventory_user_internal_code_uniq;

CREATE UNIQUE INDEX IF NOT EXISTS parts_inventory_user_internal_code_active_uniq
  ON public.parts_inventory (user_id, internal_code)
  WHERE internal_code IS NOT NULL AND deleted_at IS NULL;

-- ------------------------------------------------------------
-- (2) カテゴリ記号変更時の振り直しは有効部品だけ
--     （20261129000000 の関数本体と同一・WHERE に deleted_at IS NULL を追加しただけ）
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.app_category_renumber()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $fn$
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
      UPDATE public.parts_inventory SET internal_code = v_code
        WHERE id = r.id AND user_id = NEW.user_id;
    END IF;
  END LOOP;
  RETURN NULL;
END;
$fn$;

-- ============================================================
-- 検証（1つでも外れたら RAISE EXCEPTION ＝ トランザクションごと取り消し）
-- ============================================================
DO $verify$
DECLARE
  v_fail text := '';
  v_def  text;
  v_src  text;
  v_b    record;
BEGIN
  -- a) 旧インデックスが消えている
  IF EXISTS (SELECT 1 FROM pg_class WHERE relname='parts_inventory_user_internal_code_uniq') THEN
    v_fail := v_fail || E'\n - 旧インデックス parts_inventory_user_internal_code_uniq が残っている';
  END IF;

  -- b) 新インデックスが存在し、UNIQUE かつ「internal_code IS NOT NULL AND deleted_at IS NULL」条件付き
  SELECT pg_get_indexdef(i.oid) INTO v_def
    FROM pg_class i WHERE i.relname='parts_inventory_user_internal_code_active_uniq';
  IF v_def IS NULL THEN
    v_fail := v_fail || E'\n - 新インデックス parts_inventory_user_internal_code_active_uniq が作られていない';
  ELSE
    IF position('UNIQUE' in v_def) = 0                    THEN v_fail := v_fail || E'\n - 新インデックスが UNIQUE でない: ' || v_def; END IF;
    IF position('deleted_at IS NULL' in v_def) = 0        THEN v_fail := v_fail || E'\n - 新インデックスに deleted_at IS NULL 条件が無い: ' || v_def; END IF;
    IF position('internal_code IS NOT NULL' in v_def) = 0 THEN v_fail := v_fail || E'\n - 新インデックスに internal_code IS NOT NULL 条件が無い: ' || v_def; END IF;
    IF position('user_id' in v_def) = 0                   THEN v_fail := v_fail || E'\n - 新インデックスのキーに user_id が無い: ' || v_def; END IF;
  END IF;

  -- c) app_category_renumber が削除済みを除外している＋テナント条件が残っている
  SELECT prosrc INTO v_src FROM pg_proc WHERE proname='app_category_renumber';
  IF v_src IS NULL THEN
    v_fail := v_fail || E'\n - app_category_renumber が存在しない';
  ELSE
    IF position('p.deleted_at IS NULL' in v_src) = 0 THEN
      v_fail := v_fail || E'\n - app_category_renumber に p.deleted_at IS NULL が入っていない';
    END IF;
    IF position('NEW.user_id' in v_src) = 0 THEN
      v_fail := v_fail || E'\n - app_category_renumber の user_id 条件が消えている（テナント分離の危険）';
    END IF;
  END IF;

  -- d) 既存トリガが外れていないこと（今回は張り替えていない）
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='part_categories_renumber' AND NOT tgisinternal) THEN
    v_fail := v_fail || E'\n - トリガ part_categories_renumber が無い';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='parts_inventory_assign_code_ins' AND NOT tgisinternal) THEN
    v_fail := v_fail || E'\n - トリガ parts_inventory_assign_code_ins が無い';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='parts_inventory_assign_code_upd' AND NOT tgisinternal) THEN
    v_fail := v_fail || E'\n - トリガ parts_inventory_assign_code_upd が無い';
  END IF;

  -- e) 不変式: 有効部品の中で社内品番は一意（テナント内）
  IF EXISTS (
    SELECT 1 FROM public.parts_inventory
     WHERE deleted_at IS NULL AND internal_code IS NOT NULL
     GROUP BY user_id, internal_code HAVING count(*) > 1
  ) THEN
    v_fail := v_fail || E'\n - 有効部品の社内品番が重複している（新インデックスと矛盾）';
  END IF;

  -- f) データ行は1行も変えていない（件数・社内品番保有数・カウンタが適用前と同じ）
  SELECT * INTO v_b FROM _snap_before;
  IF (SELECT count(*) FROM public.parts_inventory) <> v_b.parts_rows THEN
    v_fail := v_fail || E'\n - parts_inventory の件数が変わった';
  END IF;
  IF (SELECT count(*) FROM public.parts_inventory WHERE internal_code IS NOT NULL) <> v_b.parts_with_code THEN
    v_fail := v_fail || E'\n - 社内品番を持つ部品の件数が変わった';
  END IF;
  IF (SELECT coalesce(sum(next_seq),0) FROM public.parts_code_counters) <> v_b.counters_sum THEN
    v_fail := v_fail || E'\n - parts_code_counters の next_seq 合計が変わった（カウンタを動かしてはいけない）';
  END IF;
  IF (SELECT count(*) FROM public.parts_code_counters) <> v_b.counters_rows THEN
    v_fail := v_fail || E'\n - parts_code_counters の行数が変わった';
  END IF;

  IF v_fail <> '' THEN
    RAISE EXCEPTION E'検証失敗（すべて取り消します）:%', v_fail;
  END IF;
  RAISE NOTICE '検証OK: 有効行のみの一意インデックス＋削除済みを振り直さない renumber。データ行・カウンタは不変。';
END $verify$;

-- 台帳登録（マイグレーション履歴）
INSERT INTO supabase_migrations.schema_migrations (version, name)
VALUES ('20261203000000', 'parts_code_release_on_delete')
ON CONFLICT DO NOTHING;

COMMIT;

-- ============================================================
-- 【3】事後SELECT（差し替わったか・台帳に載ったか）
--   期待: old_index_after=0 / new_index_after=1 / renumber_skips_deleted=true / ledger_logged=1
--         active_dup_after=0 / deleted_with_code は【1】と同じ（削除済み行の番号は消していない）
-- ============================================================
SELECT
  (SELECT count(*) FROM pg_class WHERE relname='parts_inventory_user_internal_code_uniq')        AS old_index_after,
  (SELECT count(*) FROM pg_class WHERE relname='parts_inventory_user_internal_code_active_uniq') AS new_index_after,
  (SELECT pg_get_indexdef(i.oid) FROM pg_class i
     WHERE i.relname='parts_inventory_user_internal_code_active_uniq')                           AS new_index_def,
  (SELECT position('p.deleted_at IS NULL' in prosrc) > 0 FROM pg_proc
     WHERE proname='app_category_renumber')                                                      AS renumber_skips_deleted,
  (SELECT count(*) FROM public.parts_inventory
     WHERE deleted_at IS NOT NULL AND internal_code IS NOT NULL)                                 AS deleted_with_code,
  (SELECT count(*) FROM (
     SELECT user_id, internal_code FROM public.parts_inventory
       WHERE deleted_at IS NULL AND internal_code IS NOT NULL
       GROUP BY user_id, internal_code HAVING count(*) > 1) d)                                   AS active_dup_after,
  (SELECT count(*) FROM supabase_migrations.schema_migrations WHERE version='20261203000000')     AS ledger_logged;
