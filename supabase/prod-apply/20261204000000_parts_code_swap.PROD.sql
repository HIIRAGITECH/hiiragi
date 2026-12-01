-- ============================================================
-- 【本番適用】社内品番の「入れ替え・ずらし」を1回の操作でできるようにする
--   migration: supabase/migrations/20261204000000_parts_code_swap.sql と同一内容
--   DECISIONS §4 2026-12-01（社内品番の入れ替え）参照
--
-- 何をするか（関数の差し替え・追加のみ。テナントのデータ行は1行も変更しない）:
--   (1) commit_sheet_import … 部品の削除を先に・名札の変更を「全部はずしてから付け直す」2段階に。
--                            最終重複は DUPCODE: の日本語エラー（全体取り消し）。
--   (2) app_swap_part_codes … 新規 RPC。アプリの部品フォームから2部品の番号を1回で入れ替える。
--
-- 変えないこと: 楽観ロック・カウンタ前進（greatest）・user_id 条件・他の操作の中身・
--   在庫引当RPC・在庫数計算・orders.items・PDF・Stripe・マイページ。
--
-- ★Supabase SQL Editor で実行。
--   手順: DRYRUN（20261204000000_parts_code_swap_DRYRUN.sql）で PASS 17 / FAIL 0 を確認
--         → DRYRUN_check で残存0 → 【1】事前SELECT → 【2】BEGIN〜COMMIT → 【3】事後SELECT。
-- ============================================================

-- ============================================================
-- 【1】事前SELECT（現状確認）
--   期待: commit_fn=1 / commit_has_2stage=false / swap_fn=0 / active_idx=1 / active_dup=0 / ledger_before=0
-- ============================================================
SELECT
  (SELECT count(*) FROM pg_proc WHERE proname='commit_sheet_import')                                 AS commit_fn,
  (SELECT bool_or(position('(1c)' in prosrc) > 0) FROM pg_proc WHERE proname='commit_sheet_import')  AS commit_has_2stage,
  (SELECT count(*) FROM pg_proc WHERE proname='app_swap_part_codes')                                 AS swap_fn,
  (SELECT count(*) FROM pg_class WHERE relname='parts_inventory_user_internal_code_active_uniq')     AS active_idx,
  (SELECT count(*) FROM (
     SELECT user_id, internal_code FROM public.parts_inventory
       WHERE deleted_at IS NULL AND internal_code IS NOT NULL
       GROUP BY user_id, internal_code HAVING count(*) > 1) d)                                       AS active_dup,
  (SELECT count(*) FROM supabase_migrations.schema_migrations WHERE version='20261204000000')         AS ledger_before;

-- ============================================================
-- 【2】本体（1トランザクション）
-- ============================================================
BEGIN;

-- 適用前のスナップショット（データ行が1行も変わっていないことを検証で突き合わせる）
CREATE TEMP TABLE _snap_before ON COMMIT DROP AS
SELECT
  (SELECT count(*) FROM public.parts_inventory)                                                     AS parts_rows,
  (SELECT md5(coalesce(string_agg(id::text || ':' || coalesce(internal_code,''), ',' ORDER BY id), ''))
     FROM public.parts_inventory)                                                                   AS codes_hash,
  (SELECT coalesce(sum(next_seq), 0) FROM public.parts_code_counters)                               AS counters_sum,
  (SELECT count(*) FROM public.parts_code_counters)                                                 AS counters_rows;

-- ============================================================
-- 社内品番の「入れ替え・ずらし」を1回の操作でできるようにする（アプリ・シート共通）
--   DECISIONS §4 2026-12-01（社内品番の入れ替え）参照。
--
-- 背景:
--   commit_sheet_import は名札の変更（renames）を1行ずつ UPDATE していたため、
--   001⇔003 の入れ替えや 001→004→006→001 の循環は、途中で一意インデックス
--   parts_inventory_user_internal_code_active_uniq に当たってロールバックしていた。
--   アプリの部品フォームも、使用中の番号は入れられない（空き番号への避難が必要）。
--
-- 変更:
--   (1) commit_sheet_import（20261202000000 の本体に次の3点だけ加えたもの）
--       (1b) 部品の削除を先に行う（削除される部品の番号＝手放す番号を、同じ反映で別の部品に付けられる）。
--       (1c) 名札の変更：1段目で対象部品を全部ロック＋楽観ロック確認＋internal_code を NULL に。
--            2段目（(6)）で新しい番号を付ける。新規(2)・切り出し(5)の番号付けも 1段目の後なので、
--            手放された番号をそのまま使える。
--       最後に一意違反を「DUPCODE: …」の日本語メッセージに置き換える（エラーコード 23505 のまま・全体取り消し）。
--   (2) app_swap_part_codes（新規 RPC）：アプリの部品フォームから2部品の社内品番を1回で入れ替える。
--       auth.uid() で所有確認・2行を id 順に FOR UPDATE・楽観ロック（両方の今の番号）・2段階更新。
--
-- 変えないこと:
--   - 楽観ロック（expected_code）・カウンタ前進（app_advance_part_counter＝greatest）・user_id 条件。
--   - 入れ替え・循環では番号は既存のものどうしなので、カウンタは進まない。
--   - その他の操作（更新・新規・売り方追加・付け替え・切り出し・棚卸・入庫・メニュー・並び順）の中身。
--   - 在庫引当RPC・在庫数計算・orders.items・PDF・Stripe・マイページ。
-- ============================================================

-- ------------------------------------------------------------
-- (1) commit_sheet_import（全面差し替え・変更点は (1b)(1c)(6)(7)の部品削除・末尾 EXCEPTION のみ）
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.commit_sheet_import(p_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_rec jsonb; v_table text; v_id uuid; v_set jsonb; v_exp jsonb;
  v_part public.parts_inventory%ROWTYPE;
  v_var public.parts_inventory_variants%ROWTYPE;
  v_menu public.work_menu_items%ROWTYPE;
  v_new_id uuid; v_part_id uuid; v_order integer; v_updated integer := 0; v_created integer := 0;
  v_tags text[]; v_gcount integer;
  v_cat_id uuid; v_from numeric; v_to numeric; v_delta numeric; v_add numeric;
  v_move jsonb; v_auto_code text;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN RAISE EXCEPTION 'invalid payload'; END IF;

  -- ===== (0) 新しいカテゴリ（前提なので最初に作る） =====
  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'new_categories','[]'::jsonb)) LOOP
    PERFORM public.app_resolve_category_path(v_uid, ARRAY(SELECT jsonb_array_elements_text(v_rec->'path')));
    v_created := v_created + 1;
  END LOOP;

  -- ===== (1) 既存の更新（part / variant / menu） =====
  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'updates','[]'::jsonb)) LOOP
    v_table := v_rec->>'table'; v_id := NULLIF(v_rec->>'id','')::uuid;
    v_set := coalesce(v_rec->'set','{}'::jsonb); v_exp := coalesce(v_rec->'expected','{}'::jsonb);
    IF v_id IS NULL THEN RAISE EXCEPTION 'id required for update'; END IF;
    IF v_table = 'parts_inventory' THEN
      SELECT * INTO v_part FROM public.parts_inventory WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'STALE: parts_inventory % (見つからない/削除済み)', v_id; END IF;
      IF v_exp ? 'name'          AND v_part.name          IS DISTINCT FROM (v_exp->>'name')                       THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'display_name'  AND v_part.display_name  IS DISTINCT FROM (v_exp->>'display_name')               THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'dimension'     AND v_part.dimension     IS DISTINCT FROM (v_exp->>'dimension')                  THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'category_id'   AND v_part.category_id   IS DISTINCT FROM NULLIF(v_exp->>'category_id','')::uuid  THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'track_stock'   AND v_part.track_stock   IS DISTINCT FROM (v_exp->>'track_stock')::boolean       THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'reorder_point' AND v_part.reorder_point IS DISTINCT FROM (v_exp->>'reorder_point')::numeric     THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'supplier'      AND v_part.supplier      IS DISTINCT FROM (v_exp->>'supplier')                   THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'unit'          AND v_part.unit          IS DISTINCT FROM (v_exp->>'unit')                       THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'show_in_detail' AND v_part.show_in_detail IS DISTINCT FROM (v_exp->>'show_in_detail')::boolean  THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'memo'          AND v_part.memo          IS DISTINCT FROM (v_exp->>'memo')                       THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      -- カテゴリ: 新カテゴリのパス指定があれば解決して category_id に（category_id 変更は採番トリガが発火＝アプリと同じ）。
      IF v_set ? 'category_path' THEN
        v_cat_id := public.app_resolve_category_path(v_uid, ARRAY(SELECT jsonb_array_elements_text(v_set->'category_path')));
      ELSIF v_set ? 'category_id' THEN
        v_cat_id := NULLIF(v_set->>'category_id','')::uuid;
      ELSE
        v_cat_id := v_part.category_id;
      END IF;
      UPDATE public.parts_inventory SET
        name           = CASE WHEN v_set ? 'name'           THEN v_set->>'name'                          ELSE name END,
        display_name   = CASE WHEN v_set ? 'display_name'   THEN v_set->>'display_name'                  ELSE display_name END,
        dimension      = CASE WHEN v_set ? 'dimension'      THEN v_set->>'dimension'                     ELSE dimension END,
        category_id    = v_cat_id,
        track_stock    = CASE WHEN v_set ? 'track_stock'    THEN (v_set->>'track_stock')::boolean        ELSE track_stock END,
        reorder_point  = CASE WHEN v_set ? 'reorder_point'  THEN (v_set->>'reorder_point')::numeric      ELSE reorder_point END,
        supplier       = CASE WHEN v_set ? 'supplier'       THEN v_set->>'supplier'                      ELSE supplier END,
        unit           = CASE WHEN v_set ? 'unit'           THEN v_set->>'unit'                          ELSE unit END,
        show_in_detail = CASE WHEN v_set ? 'show_in_detail' THEN (v_set->>'show_in_detail')::boolean     ELSE show_in_detail END,
        memo           = CASE WHEN v_set ? 'memo'           THEN v_set->>'memo'                          ELSE memo END
      WHERE id = v_id AND user_id = v_uid;
      v_updated := v_updated + 1;
    ELSIF v_table = 'parts_inventory_variants' THEN
      SELECT * INTO v_var FROM public.parts_inventory_variants WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'STALE: variant % (見つからない/削除済み)', v_id; END IF;
      IF v_exp ? 'part_number' AND v_var.part_number IS DISTINCT FROM (v_exp->>'part_number')              THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'cost_price'  AND v_var.cost_price  IS DISTINCT FROM (v_exp->>'cost_price')::numeric       THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'list_price'  AND v_var.list_price  IS DISTINCT FROM (v_exp->>'list_price')::numeric       THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'markup_rate' AND v_var.markup_rate IS DISTINCT FROM (v_exp->>'markup_rate')::numeric      THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'maker'       AND v_var.maker       IS DISTINCT FROM (v_exp->>'maker')                     THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'note'        AND v_var.note        IS DISTINCT FROM (v_exp->>'note')                      THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'vehicle_tags' AND jsonb_typeof(v_exp->'vehicle_tags')='array'
         AND v_var.vehicle_tags IS DISTINCT FROM ARRAY(SELECT jsonb_array_elements_text(v_exp->'vehicle_tags')) THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      UPDATE public.parts_inventory_variants SET
        part_number = CASE WHEN v_set ? 'part_number' THEN v_set->>'part_number'            ELSE part_number END,
        cost_price  = CASE WHEN v_set ? 'cost_price'  THEN (v_set->>'cost_price')::numeric  ELSE cost_price END,
        list_price  = CASE WHEN v_set ? 'list_price'  THEN (v_set->>'list_price')::numeric  ELSE list_price END,
        markup_rate = CASE WHEN v_set ? 'markup_rate' THEN (v_set->>'markup_rate')::numeric ELSE markup_rate END,
        maker       = CASE WHEN v_set ? 'maker'       THEN v_set->>'maker'                  ELSE maker END,
        note        = CASE WHEN v_set ? 'note'        THEN v_set->>'note'                   ELSE note END,
        vehicle_tags = CASE WHEN jsonb_typeof(v_set->'vehicle_tags')='array'
                            THEN ARRAY(SELECT jsonb_array_elements_text(v_set->'vehicle_tags')) ELSE vehicle_tags END
      WHERE id = v_id AND user_id = v_uid;
      SELECT count(*) INTO v_gcount FROM public.parts_inventory_variants WHERE part_id=v_var.part_id AND user_id=v_uid AND deleted_at IS NULL AND cardinality(vehicle_tags)=0;
      IF v_gcount > 1 THEN RAISE EXCEPTION '汎用売り方（車種空）は1部品に1つまでです: part %', v_var.part_id; END IF;
      v_updated := v_updated + 1;
    ELSIF v_table = 'work_menu_items' THEN
      SELECT * INTO v_menu FROM public.work_menu_items WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'STALE: work_menu_items % (見つからない/削除済み)', v_id; END IF;
      IF v_exp ? 'work_name'          AND v_menu.work_name          IS DISTINCT FROM (v_exp->>'work_name')                      THEN RAISE EXCEPTION 'STALE: work_menu_items %', v_id; END IF;
      IF v_exp ? 'item_category_id'   AND v_menu.item_category_id   IS DISTINCT FROM NULLIF(v_exp->>'item_category_id','')::uuid THEN RAISE EXCEPTION 'STALE: work_menu_items %', v_id; END IF;
      IF v_exp ? 'default_unit_price' AND v_menu.default_unit_price IS DISTINCT FROM (v_exp->>'default_unit_price')::numeric    THEN RAISE EXCEPTION 'STALE: work_menu_items %', v_id; END IF;
      IF v_exp ? 'labor_cost_price'   AND v_menu.labor_cost_price   IS DISTINCT FROM (v_exp->>'labor_cost_price')::numeric      THEN RAISE EXCEPTION 'STALE: work_menu_items %', v_id; END IF;
      IF v_exp ? 'markup_rate'        AND v_menu.markup_rate        IS DISTINCT FROM (v_exp->>'markup_rate')::numeric           THEN RAISE EXCEPTION 'STALE: work_menu_items %', v_id; END IF;
      IF v_exp ? 'tax_category'       AND v_menu.tax_category       IS DISTINCT FROM (v_exp->>'tax_category')                   THEN RAISE EXCEPTION 'STALE: work_menu_items %', v_id; END IF;
      UPDATE public.work_menu_items SET
        work_name          = CASE WHEN v_set ? 'work_name'          THEN v_set->>'work_name'                           ELSE work_name END,
        item_category_id   = CASE WHEN v_set ? 'item_category_id'   THEN NULLIF(v_set->>'item_category_id','')::uuid   ELSE item_category_id END,
        default_unit_price = CASE WHEN v_set ? 'default_unit_price' THEN (v_set->>'default_unit_price')::numeric       ELSE default_unit_price END,
        labor_cost_price   = CASE WHEN v_set ? 'labor_cost_price'   THEN (v_set->>'labor_cost_price')::numeric         ELSE labor_cost_price END,
        markup_rate        = CASE WHEN v_set ? 'markup_rate'        THEN (v_set->>'markup_rate')::numeric              ELSE markup_rate END,
        tax_category       = CASE WHEN v_set ? 'tax_category'       THEN v_set->>'tax_category'                        ELSE tax_category END,
        default_labor_cost = CASE WHEN v_set ? 'default_labor_cost' THEN (v_set->>'default_labor_cost')::numeric       ELSE default_labor_cost END,
        default_parts_cost = CASE WHEN v_set ? 'default_parts_cost' THEN (v_set->>'default_parts_cost')::numeric       ELSE default_parts_cost END,
        parts_cost_price   = CASE WHEN v_set ? 'parts_cost_price'   THEN (v_set->>'parts_cost_price')::numeric         ELSE parts_cost_price END,
        category           = CASE WHEN v_set ? 'category'           THEN v_set->>'category'                            ELSE category END,
        tax_free           = CASE WHEN v_set ? 'tax_free'           THEN (v_set->>'tax_free')::boolean                 ELSE tax_free END
      WHERE id = v_id AND user_id = v_uid;
      v_updated := v_updated + 1;
    ELSE RAISE EXCEPTION 'unknown table in update: %', v_table; END IF;
  END LOOP;

  -- ===== (1b) 部品の削除だけ先に行う（2026-12-01 社内品番の入れ替え） =====
  --   削除される部品の社内品番は「手放す番号」。削除済み行は一意インデックスの対象外なので、
  --   先に削除しておけば、同じ番号を別の部品（名札の変更・切り出し・新規）に付けられる。
  --   削除済み行に残る社内品番の値は消さない（過去の記録として据え置き＝今までどおり）。
  --   売り方・メニューの削除は今までどおり (7) で行う。件数は (7) で数える。
  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'deletions','[]'::jsonb)) LOOP
    IF v_rec->>'table' = 'parts_inventory' THEN
      v_id := NULLIF(v_rec->>'id','')::uuid;
      IF v_id IS NULL THEN RAISE EXCEPTION 'id required for deletion'; END IF;
      UPDATE public.parts_inventory SET deleted_at = now() WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL;
    END IF;
  END LOOP;

  -- ===== (1c) 社内品番の変更：1段目＝番号を動かす部品の番号を先に全部はずす（2026-12-01） =====
  --   入れ替え（001⇔003）や循環（001→004→006→001）を1行ずつ UPDATE すると、途中で
  --   一意インデックス parts_inventory_user_internal_code_active_uniq に当たる。
  --   そこで、番号が変わる部品を全部ロックして楽観ロック（expected_code）を確かめ、
  --   いったん internal_code を NULL にする。新しい番号は (2)新規・(5)切り出し・(6)名札の変更 で付ける＝2段目。
  --   internal_code だけの UPDATE は採番トリガ（category_id 変更時のみ）を発火させない＝カウンタは動かない。
  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'renames','[]'::jsonb)) LOOP
    v_id := NULLIF(v_rec->>'part_id','')::uuid;
    IF v_id IS NULL THEN RAISE EXCEPTION 'rename needs part_id'; END IF;
    SELECT * INTO v_part FROM public.parts_inventory WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'STALE: parts_inventory % (見つからない/削除済み)', v_id; END IF;
    IF v_rec ? 'expected_code' AND v_part.internal_code IS DISTINCT FROM NULLIF(v_rec->>'expected_code','') THEN RAISE EXCEPTION 'STALE: parts_inventory % (社内品番が変わりました)', v_id; END IF;
    UPDATE public.parts_inventory SET internal_code = NULL WHERE id=v_id AND user_id=v_uid;
    -- カウンタ前進はここで先に行う（greatest＝最終値は今までと同じ）。こうしておくと、同じ反映の
    -- 新規・切り出しの自動採番が「これから名札に付ける番号」と重なることがない。
    PERFORM public.app_advance_part_counter(v_uid, btrim(v_rec->>'to_code'));
  END LOOP;

  -- ===== (2) 新規部品（1部品＋複数売り方・社内品番は手書きならカウンタ前進） =====
  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'new_parts','[]'::jsonb)) LOOP
    v_set := coalesce(v_rec->'part','{}'::jsonb);
    IF v_rec ? 'category_path' AND jsonb_typeof(v_rec->'category_path')='array' THEN
      v_cat_id := public.app_resolve_category_path(v_uid, ARRAY(SELECT jsonb_array_elements_text(v_rec->'category_path')));
    ELSE
      v_cat_id := NULLIF(v_set->>'category_id','')::uuid;
    END IF;
    SELECT coalesce(max(display_order)+1,0) INTO v_order FROM public.parts_inventory WHERE user_id=v_uid;
    -- 原価(1階)は書かない（売り方の仕入れ値からトリガで決まる）。社内品番は INSERT 時にトリガが自動採番。
    INSERT INTO public.parts_inventory
      (user_id, name, display_name, dimension, category_id, track_stock, reorder_point, supplier, unit, show_in_detail, memo, display_order)
    VALUES (v_uid, v_set->>'name', v_set->>'display_name', v_set->>'dimension', v_cat_id,
      coalesce((v_set->>'track_stock')::boolean,false), coalesce((v_set->>'reorder_point')::numeric,0),
      v_set->>'supplier', v_set->>'unit', coalesce((v_set->>'show_in_detail')::boolean,true), v_set->>'memo', v_order)
    RETURNING id INTO v_new_id;
    -- 手書き社内品番があれば上書き（internal_code の更新は採番トリガを発火させない）＋カウンタ前進。
    IF coalesce(btrim(v_rec->>'internal_code'),'') <> '' THEN
      UPDATE public.parts_inventory SET internal_code = btrim(v_rec->>'internal_code') WHERE id=v_new_id AND user_id=v_uid;
      PERFORM public.app_advance_part_counter(v_uid, btrim(v_rec->>'internal_code'));
    END IF;
    -- 売り方（複数・display_order は 0 始まりの並び）。
    DECLARE v_i integer := 0; v_v jsonb;
    BEGIN
      FOR v_v IN SELECT jsonb_array_elements(coalesce(v_rec->'variants','[]'::jsonb)) LOOP
        IF jsonb_typeof(v_v->'vehicle_tags')='array' THEN v_tags := ARRAY(SELECT jsonb_array_elements_text(v_v->'vehicle_tags')); ELSE v_tags := '{}'::text[]; END IF;
        INSERT INTO public.parts_inventory_variants (user_id, part_id, part_number, cost_price, list_price, markup_rate, vehicle_tags, maker, note, display_order)
        VALUES (v_uid, v_new_id, v_v->>'part_number', (v_v->>'cost_price')::numeric, (v_v->>'list_price')::numeric, (v_v->>'markup_rate')::numeric, v_tags, v_v->>'maker', v_v->>'note', v_i);
        v_i := v_i + 1;
      END LOOP;
    END;
    SELECT count(*) INTO v_gcount FROM public.parts_inventory_variants WHERE part_id=v_new_id AND user_id=v_uid AND deleted_at IS NULL AND cardinality(vehicle_tags)=0;
    IF v_gcount > 1 THEN RAISE EXCEPTION '汎用売り方（車種空）は1部品に1つまでです: 新規部品 %', v_set->>'name'; END IF;
    v_created := v_created + 1;
  END LOOP;

  -- ===== (3) 売り方追加（既存部品へ） =====
  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'new_variants','[]'::jsonb)) LOOP
    v_part_id := NULLIF(v_rec->>'part_id','')::uuid;
    IF v_part_id IS NULL THEN RAISE EXCEPTION 'part_id required for new variant'; END IF;
    PERFORM 1 FROM public.parts_inventory WHERE id=v_part_id AND user_id=v_uid AND deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'STALE: parts_inventory % (親部品が見つからない/削除済み)', v_part_id; END IF;
    SELECT coalesce(max(display_order)+1,0) INTO v_order FROM public.parts_inventory_variants WHERE part_id=v_part_id AND user_id=v_uid;
    v_set := coalesce(v_rec->'variant','{}'::jsonb);
    IF jsonb_typeof(v_set->'vehicle_tags')='array' THEN v_tags := ARRAY(SELECT jsonb_array_elements_text(v_set->'vehicle_tags')); ELSE v_tags := '{}'::text[]; END IF;
    INSERT INTO public.parts_inventory_variants (user_id, part_id, part_number, cost_price, list_price, markup_rate, vehicle_tags, maker, note, display_order)
    VALUES (v_uid, v_part_id, v_set->>'part_number', (v_set->>'cost_price')::numeric, (v_set->>'list_price')::numeric, (v_set->>'markup_rate')::numeric, v_tags, v_set->>'maker', v_set->>'note', v_order);
    SELECT count(*) INTO v_gcount FROM public.parts_inventory_variants WHERE part_id=v_part_id AND user_id=v_uid AND deleted_at IS NULL AND cardinality(vehicle_tags)=0;
    IF v_gcount > 1 THEN RAISE EXCEPTION '汎用売り方（車種空）は1部品に1つまでです: part %', v_part_id; END IF;
    v_created := v_created + 1;
  END LOOP;

  -- ===== (4) 付け替え（既存売り方を別の既存部品へ） =====
  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'reparents','[]'::jsonb)) LOOP
    v_id := NULLIF(v_rec->>'variant_id','')::uuid;
    v_part_id := NULLIF(v_rec->>'to_part_id','')::uuid;
    IF v_id IS NULL OR v_part_id IS NULL THEN RAISE EXCEPTION 'reparent needs variant_id and to_part_id'; END IF;
    SELECT * INTO v_var FROM public.parts_inventory_variants WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'STALE: variant % (付け替え元が見つからない)', v_id; END IF;
    IF v_rec ? 'expected_part_id' AND v_var.part_id IS DISTINCT FROM NULLIF(v_rec->>'expected_part_id','')::uuid THEN RAISE EXCEPTION 'STALE: variant % (所属が変わりました)', v_id; END IF;
    PERFORM 1 FROM public.parts_inventory WHERE id=v_part_id AND user_id=v_uid AND deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'STALE: parts_inventory % (付け替え先が見つからない)', v_part_id; END IF;
    v_set := coalesce(v_rec->'variant','{}'::jsonb);
    IF jsonb_typeof(v_set->'vehicle_tags')='array' THEN v_tags := ARRAY(SELECT jsonb_array_elements_text(v_set->'vehicle_tags')); ELSE v_tags := v_var.vehicle_tags; END IF;
    UPDATE public.parts_inventory_variants SET
      part_id = v_part_id,
      part_number = CASE WHEN v_set ? 'part_number' THEN v_set->>'part_number'            ELSE part_number END,
      cost_price  = CASE WHEN v_set ? 'cost_price'  THEN (v_set->>'cost_price')::numeric  ELSE cost_price END,
      list_price  = CASE WHEN v_set ? 'list_price'  THEN (v_set->>'list_price')::numeric  ELSE list_price END,
      markup_rate = CASE WHEN v_set ? 'markup_rate' THEN (v_set->>'markup_rate')::numeric ELSE markup_rate END,
      maker       = CASE WHEN v_set ? 'maker'       THEN v_set->>'maker'                  ELSE maker END,
      note        = CASE WHEN v_set ? 'note'        THEN v_set->>'note'                   ELSE note END,
      vehicle_tags = v_tags
    WHERE id = v_id AND user_id = v_uid;
    SELECT count(*) INTO v_gcount FROM public.parts_inventory_variants WHERE part_id=v_part_id AND user_id=v_uid AND deleted_at IS NULL AND cardinality(vehicle_tags)=0;
    IF v_gcount > 1 THEN RAISE EXCEPTION '汎用売り方（車種空）は1部品に1つまでです: part %', v_part_id; END IF;
    v_updated := v_updated + 1;
  END LOOP;

  -- ===== (5) 切り出し（既存売り方を新しい部品へ） =====
  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'splits','[]'::jsonb)) LOOP
    v_set := coalesce(v_rec->'part','{}'::jsonb);
    v_cat_id := NULLIF(v_set->>'category_id','')::uuid;
    SELECT coalesce(max(display_order)+1,0) INTO v_order FROM public.parts_inventory WHERE user_id=v_uid;
    INSERT INTO public.parts_inventory
      (user_id, name, display_name, dimension, category_id, track_stock, reorder_point, supplier, unit, show_in_detail, memo, display_order)
    VALUES (v_uid, v_set->>'name', v_set->>'display_name', v_set->>'dimension', v_cat_id,
      coalesce((v_set->>'track_stock')::boolean,false), coalesce((v_set->>'reorder_point')::numeric,0),
      v_set->>'supplier', v_set->>'unit', coalesce((v_set->>'show_in_detail')::boolean,true), v_set->>'memo', v_order)
    RETURNING id INTO v_new_id;
    IF coalesce(btrim(v_rec->>'internal_code'),'') <> '' THEN
      UPDATE public.parts_inventory SET internal_code = btrim(v_rec->>'internal_code') WHERE id=v_new_id AND user_id=v_uid;
      PERFORM public.app_advance_part_counter(v_uid, btrim(v_rec->>'internal_code'));
    END IF;
    FOR v_move IN SELECT jsonb_array_elements(coalesce(v_rec->'moves','[]'::jsonb)) LOOP
      v_id := NULLIF(v_move->>'variant_id','')::uuid;
      IF v_id IS NULL THEN RAISE EXCEPTION 'split move needs variant_id'; END IF;
      SELECT * INTO v_var FROM public.parts_inventory_variants WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'STALE: variant % (切り出し元が見つからない)', v_id; END IF;
      IF v_move ? 'expected_part_id' AND v_var.part_id IS DISTINCT FROM NULLIF(v_move->>'expected_part_id','')::uuid THEN RAISE EXCEPTION 'STALE: variant % (所属が変わりました)', v_id; END IF;
      v_set := coalesce(v_move->'variant','{}'::jsonb);
      IF jsonb_typeof(v_set->'vehicle_tags')='array' THEN v_tags := ARRAY(SELECT jsonb_array_elements_text(v_set->'vehicle_tags')); ELSE v_tags := v_var.vehicle_tags; END IF;
      UPDATE public.parts_inventory_variants SET
        part_id = v_new_id,
        part_number = CASE WHEN v_set ? 'part_number' THEN v_set->>'part_number'            ELSE part_number END,
        cost_price  = CASE WHEN v_set ? 'cost_price'  THEN (v_set->>'cost_price')::numeric  ELSE cost_price END,
        list_price  = CASE WHEN v_set ? 'list_price'  THEN (v_set->>'list_price')::numeric  ELSE list_price END,
        markup_rate = CASE WHEN v_set ? 'markup_rate' THEN (v_set->>'markup_rate')::numeric ELSE markup_rate END,
        maker       = CASE WHEN v_set ? 'maker'       THEN v_set->>'maker'                  ELSE maker END,
        note        = CASE WHEN v_set ? 'note'        THEN v_set->>'note'                   ELSE note END,
        vehicle_tags = v_tags
      WHERE id = v_id AND user_id = v_uid;
    END LOOP;
    SELECT count(*) INTO v_gcount FROM public.parts_inventory_variants WHERE part_id=v_new_id AND user_id=v_uid AND deleted_at IS NULL AND cardinality(vehicle_tags)=0;
    IF v_gcount > 1 THEN RAISE EXCEPTION '汎用売り方（車種空）は1部品に1つまでです: 切り出し部品 %', v_set->>'name'; END IF;
    v_created := v_created + 1;
  END LOOP;

  -- ===== (6) 社内品番の変更（名札）：2段目＝新しい番号を付ける =====
  --   ロック・楽観ロック・番号はずしは (1c) で済んでいる。ここでは新しい番号を付けるだけ。
  --   最終状態で番号が重複すれば一意インデックスで止まり、全体が取り消される（下の EXCEPTION で日本語化）。
  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'renames','[]'::jsonb)) LOOP
    v_id := NULLIF(v_rec->>'part_id','')::uuid;
    -- internal_code の直接更新は採番トリガを発火させない。カウンタ前進は (1c) で済み
    -- （greatest なので既存番号どうしの入れ替え・循環では進まない）。
    UPDATE public.parts_inventory SET internal_code = NULLIF(btrim(v_rec->>'to_code'),'') WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'STALE: parts_inventory % (見つからない/削除済み)', v_id; END IF;
    v_updated := v_updated + 1;
  END LOOP;

  -- ===== (7) 削除（ソフトデリート・アプリと同じ＝制約なし） =====
  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'deletions','[]'::jsonb)) LOOP
    v_table := v_rec->>'table'; v_id := NULLIF(v_rec->>'id','')::uuid;
    IF v_id IS NULL THEN RAISE EXCEPTION 'id required for deletion'; END IF;
    IF v_table = 'parts_inventory' THEN
      NULL; -- 部品の削除は (1b) で実施済み（ここでは件数だけ数える）
    ELSIF v_table = 'parts_inventory_variants' THEN
      UPDATE public.parts_inventory_variants SET deleted_at = now() WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL;
    ELSIF v_table = 'work_menu_items' THEN
      UPDATE public.work_menu_items SET deleted_at = now() WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL;
    ELSE RAISE EXCEPTION 'unknown table in deletion: %', v_table; END IF;
    v_updated := v_updated + 1;
  END LOOP;

  -- ===== (8) 棚卸（在庫数をその数に・差分を adjust で記録＝アプリ adjustStock と同じ） =====
  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'stocktakes','[]'::jsonb)) LOOP
    v_id := NULLIF(v_rec->>'part_id','')::uuid;
    v_to := (v_rec->>'to_qty')::numeric;
    IF v_id IS NULL OR v_to IS NULL OR v_to < 0 THEN RAISE EXCEPTION 'invalid stocktake'; END IF;
    SELECT * INTO v_part FROM public.parts_inventory WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'STALE: parts_inventory % (棚卸先が見つからない)', v_id; END IF;
    IF v_rec ? 'expected_qty' AND v_part.stock_quantity IS DISTINCT FROM (v_rec->>'expected_qty')::numeric THEN RAISE EXCEPTION 'STALE: parts_inventory % (在庫数が変わりました)', v_id; END IF;
    v_from := v_part.stock_quantity;
    v_delta := v_to - v_from;
    IF v_delta <> 0 THEN
      UPDATE public.parts_inventory SET stock_quantity = v_to WHERE id=v_id AND user_id=v_uid;
      INSERT INTO public.stock_movements (user_id, part_id, movement_type, quantity, memo)
      VALUES (v_uid, v_id, 'adjust', v_delta, 'シートから棚卸');
      v_updated := v_updated + 1;
    END IF;
  END LOOP;

  -- ===== (9) 入庫（在庫数に足す・in で記録・単価は仕入れ値） =====
  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'stockins','[]'::jsonb)) LOOP
    v_id := NULLIF(v_rec->>'part_id','')::uuid;
    v_add := (v_rec->>'add_qty')::numeric;
    IF v_id IS NULL OR v_add IS NULL OR v_add <= 0 THEN RAISE EXCEPTION 'invalid stockin'; END IF;
    SELECT * INTO v_part FROM public.parts_inventory WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'STALE: parts_inventory % (入庫先が見つからない)', v_id; END IF;
    IF v_rec ? 'expected_qty' AND v_part.stock_quantity IS DISTINCT FROM (v_rec->>'expected_qty')::numeric THEN RAISE EXCEPTION 'STALE: parts_inventory % (在庫数が変わりました)', v_id; END IF;
    UPDATE public.parts_inventory SET stock_quantity = stock_quantity + v_add WHERE id=v_id AND user_id=v_uid;
    INSERT INTO public.stock_movements (user_id, part_id, movement_type, quantity, unit_cost, memo)
    VALUES (v_uid, v_id, 'in', v_add, NULLIF(v_rec->>'unit_cost','')::numeric, 'シートから入庫');
    v_updated := v_updated + 1;
  END LOOP;

  -- ===== (10) 新規メニュー =====
  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'new_menus','[]'::jsonb)) LOOP
    v_set := coalesce(v_rec->'menu','{}'::jsonb);
    SELECT coalesce(max(display_order)+1,0) INTO v_order FROM public.work_menu_items WHERE user_id=v_uid;
    INSERT INTO public.work_menu_items
      (user_id, work_name, item_category_id, default_quantity, default_unit_price, labor_cost_price, markup_rate, tax_category,
       default_labor_cost, default_parts_cost, parts_cost_price, category, tax_free, part_name, linked_part_id, memo, display_order)
    VALUES (v_uid, v_set->>'work_name', NULLIF(v_set->>'item_category_id','')::uuid, 1,
      coalesce((v_set->>'default_unit_price')::numeric,0), coalesce((v_set->>'labor_cost_price')::numeric,0),
      (v_set->>'markup_rate')::numeric, coalesce(v_set->>'tax_category','taxable'),
      coalesce((v_set->>'default_labor_cost')::numeric,0), coalesce((v_set->>'default_parts_cost')::numeric,0),
      coalesce((v_set->>'parts_cost_price')::numeric,0), coalesce(v_set->>'category','normal'),
      coalesce((v_set->>'tax_free')::boolean,false), NULL, NULL, NULL, v_order);
    v_created := v_created + 1;
  END LOOP;

  -- ===== (11) 並び順（display_order をシートの順に） =====
  IF p_payload ? 'reorder' AND jsonb_typeof(p_payload->'reorder')='object' THEN
    FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload#>'{reorder,parts}','[]'::jsonb)) LOOP
      UPDATE public.parts_inventory SET display_order = (v_rec->>'order')::integer
        WHERE id = NULLIF(v_rec->>'id','')::uuid AND user_id = v_uid AND deleted_at IS NULL;
    END LOOP;
    FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload#>'{reorder,variants}','[]'::jsonb)) LOOP
      UPDATE public.parts_inventory_variants SET display_order = (v_rec->>'order')::integer
        WHERE id = NULLIF(v_rec->>'id','')::uuid AND user_id = v_uid AND deleted_at IS NULL;
    END LOOP;
    FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload#>'{reorder,menus}','[]'::jsonb)) LOOP
      UPDATE public.work_menu_items SET display_order = (v_rec->>'order')::integer
        WHERE id = NULLIF(v_rec->>'id','')::uuid AND user_id = v_uid AND deleted_at IS NULL;
    END LOOP;
  END IF;

  RETURN jsonb_build_object('updated', v_updated, 'created', v_created);
EXCEPTION
  -- 一意インデックス違反（主に社内品番の最終重複）は分かる言葉にして返す。エラーコードは 23505 のまま＝全体取り消し。
  WHEN unique_violation THEN
    RAISE EXCEPTION 'DUPCODE: 反映後に社内品番が重複します。入れ替え・循環は関係する部品をすべて一緒に反映してください。(%)', SQLERRM
      USING ERRCODE = 'unique_violation';
END; $$;
REVOKE ALL ON FUNCTION public.commit_sheet_import(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.commit_sheet_import(jsonb) TO authenticated;

-- ------------------------------------------------------------
-- (2) app_swap_part_codes：2つの部品の社内品番を入れ替える（アプリの部品フォーム用）
--   p_part_id         … 編集中の部品（入れ替え後に p_expected_other_code を持つ）
--   p_other_id        … その番号を今持っている部品（入れ替え後に p_expected_code を持つ）
--   p_expected_code   … 編集中の部品の今の番号（楽観ロック）
--   p_expected_other_code … 相手の部品の今の番号＝フォームに入れた番号（楽観ロック）
--   どちらかの番号が空（NULL）の部品とは入れ替えない（相手が番号なしになるのを防ぐ）。
--   番号は既存のものどうしなのでカウンタは動かさない。
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.app_swap_part_codes(
  p_part_id uuid, p_other_id uuid, p_expected_code text, p_expected_other_code text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_a public.parts_inventory%ROWTYPE;
  v_b public.parts_inventory%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  IF p_part_id IS NULL OR p_other_id IS NULL OR p_part_id = p_other_id THEN
    RAISE EXCEPTION '入れ替える2つの部品を指定してください';
  END IF;
  -- 2行を id 順にロック（同時に逆向きの入れ替えが来てもデッドロックしない）。
  PERFORM 1 FROM public.parts_inventory
    WHERE id IN (p_part_id, p_other_id) AND user_id = v_uid AND deleted_at IS NULL
    ORDER BY id FOR UPDATE;
  SELECT * INTO v_a FROM public.parts_inventory WHERE id = p_part_id AND user_id = v_uid AND deleted_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'STALE: parts_inventory % (見つからない/削除済み)', p_part_id; END IF;
  SELECT * INTO v_b FROM public.parts_inventory WHERE id = p_other_id AND user_id = v_uid AND deleted_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'STALE: parts_inventory % (見つからない/削除済み)', p_other_id; END IF;
  IF v_a.internal_code IS DISTINCT FROM NULLIF(btrim(p_expected_code), '')
     OR v_b.internal_code IS DISTINCT FROM NULLIF(btrim(p_expected_other_code), '') THEN
    RAISE EXCEPTION 'STALE: 社内品番が変わりました（もう一度開き直してください）';
  END IF;
  IF v_a.internal_code IS NULL OR v_b.internal_code IS NULL THEN
    RAISE EXCEPTION '社内品番が空の部品とは入れ替えできません';
  END IF;
  -- 2段階：いったん両方はずしてから付け直す（途中で一意インデックスに当たらない）。
  UPDATE public.parts_inventory SET internal_code = NULL
    WHERE id IN (p_part_id, p_other_id) AND user_id = v_uid;
  UPDATE public.parts_inventory SET internal_code = v_b.internal_code WHERE id = p_part_id  AND user_id = v_uid;
  UPDATE public.parts_inventory SET internal_code = v_a.internal_code WHERE id = p_other_id AND user_id = v_uid;
  RETURN jsonb_build_object('part_id', p_part_id, 'code', v_b.internal_code,
                            'other_id', p_other_id, 'other_code', v_a.internal_code);
END; $$;
-- Supabase は public の新しい関数に anon の実行権を自動で付けるので、anon からも明示的に外す
-- （中で auth.uid() が無ければ止まるが、ログイン前の人が呼べる入口は作らない）。
REVOKE ALL ON FUNCTION public.app_swap_part_codes(uuid, uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.app_swap_part_codes(uuid, uuid, text, text) TO authenticated;

-- ------------------------------------------------------------
-- 検証（どれか1つでも NG なら全部取り消し）
-- ------------------------------------------------------------
DO $verify$
DECLARE
  v_fail text := '';
  v_b record;
  v_src text;
BEGIN
  -- a) commit_sheet_import が新しい中身（2段階・削除先行・DUPCODE）になっている
  SELECT prosrc INTO v_src FROM pg_proc WHERE proname='commit_sheet_import';
  IF v_src IS NULL OR position('(1b)' in v_src) = 0 OR position('(1c)' in v_src) = 0 OR position('DUPCODE' in v_src) = 0 THEN
    v_fail := v_fail || E'\n - commit_sheet_import が差し替わっていない';
  END IF;
  IF (SELECT prosecdef FROM pg_proc WHERE proname='commit_sheet_import') THEN
    v_fail := v_fail || E'\n - commit_sheet_import が SECURITY DEFINER になっている（INVOKER のはず）';
  END IF;

  -- b) app_swap_part_codes がある・INVOKER・authenticated が実行可・anon は不可
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname='app_swap_part_codes') THEN
    v_fail := v_fail || E'\n - app_swap_part_codes が無い';
  ELSE
    IF (SELECT prosecdef FROM pg_proc WHERE proname='app_swap_part_codes') THEN
      v_fail := v_fail || E'\n - app_swap_part_codes が SECURITY DEFINER になっている';
    END IF;
    IF NOT has_function_privilege('authenticated', 'public.app_swap_part_codes(uuid, uuid, text, text)', 'EXECUTE') THEN
      v_fail := v_fail || E'\n - authenticated が app_swap_part_codes を実行できない';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon')
       AND has_function_privilege('anon', 'public.app_swap_part_codes(uuid, uuid, text, text)', 'EXECUTE') THEN
      v_fail := v_fail || E'\n - anon が app_swap_part_codes を実行できてしまう';
    END IF;
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.commit_sheet_import(jsonb)', 'EXECUTE') THEN
    v_fail := v_fail || E'\n - authenticated が commit_sheet_import を実行できない';
  END IF;

  -- c) 一意インデックスは有効行のみのまま
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname='parts_inventory_user_internal_code_active_uniq') THEN
    v_fail := v_fail || E'\n - 一意インデックス parts_inventory_user_internal_code_active_uniq が無い';
  END IF;

  -- d) データ行は1行も変えていない（件数・全部品の社内品番・カウンタが適用前と同じ）
  SELECT * INTO v_b FROM _snap_before;
  IF (SELECT count(*) FROM public.parts_inventory) <> v_b.parts_rows THEN
    v_fail := v_fail || E'\n - parts_inventory の件数が変わった';
  END IF;
  IF (SELECT md5(coalesce(string_agg(id::text || ':' || coalesce(internal_code,''), ',' ORDER BY id), ''))
        FROM public.parts_inventory) <> v_b.codes_hash THEN
    v_fail := v_fail || E'\n - 社内品番の値が変わった（関数差し替えだけのはず）';
  END IF;
  IF (SELECT coalesce(sum(next_seq),0) FROM public.parts_code_counters) <> v_b.counters_sum
     OR (SELECT count(*) FROM public.parts_code_counters) <> v_b.counters_rows THEN
    v_fail := v_fail || E'\n - parts_code_counters が変わった';
  END IF;

  IF v_fail <> '' THEN
    RAISE EXCEPTION E'検証失敗（すべて取り消します）:%', v_fail;
  END IF;
  RAISE NOTICE '検証OK: commit_sheet_import（2段階）＋ app_swap_part_codes。データ行・カウンタは不変。';
END $verify$;

-- 台帳登録（マイグレーション履歴）
INSERT INTO supabase_migrations.schema_migrations (version, name)
VALUES ('20261204000000', 'parts_code_swap')
ON CONFLICT DO NOTHING;

COMMIT;

-- ============================================================
-- 【3】事後SELECT
--   期待: commit_has_2stage=true / swap_fn=1 / swap_invoker=true / anon_can_swap=false / active_dup_after=0 / ledger_logged=1
-- ============================================================
SELECT
  (SELECT bool_or(position('(1c)' in prosrc) > 0) FROM pg_proc WHERE proname='commit_sheet_import')  AS commit_has_2stage,
  (SELECT count(*) FROM pg_proc WHERE proname='app_swap_part_codes')                                 AS swap_fn,
  (SELECT NOT prosecdef FROM pg_proc WHERE proname='app_swap_part_codes')                            AS swap_invoker,
  has_function_privilege('anon', 'public.app_swap_part_codes(uuid, uuid, text, text)', 'EXECUTE')    AS anon_can_swap,
  (SELECT count(*) FROM (
     SELECT user_id, internal_code FROM public.parts_inventory
       WHERE deleted_at IS NULL AND internal_code IS NOT NULL
       GROUP BY user_id, internal_code HAVING count(*) > 1) d)                                       AS active_dup_after,
  (SELECT count(*) FROM supabase_migrations.schema_migrations WHERE version='20261204000000')         AS ledger_logged;
