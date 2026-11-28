-- ===========================================================================
-- PROD 手動適用用: commit_sheet_import（Googleスプレッドシート→アプリ 一括反映・第2段）
-- Supabase SQL Editor で「事前SELECT → 本体(BEGIN/COMMIT) → 事後SELECT」の順に実行。
-- ※ Claude Code は prod に書き込まない。適用は小野寺が手動で行う。
-- ※ 本体を適用してから、コードを main に push すること（DB先・コード後）。
-- ※ 本体トランザクション内の検証 DO$$ が不一致を見つけると RAISE → 自動 ROLLBACK（部分適用されない）。
-- ===========================================================================


-- ---------------------------------------------------------------------------
-- 【1】事前確認 SELECT（本体を流す前に実行）
-- ---------------------------------------------------------------------------
SELECT
  to_regprocedure('public.commit_sheet_import(jsonb)') IS NOT NULL AS fn_exists,       -- false 期待（初回）
  to_regclass('public.parts_inventory')          IS NOT NULL      AS parts_ok,         -- true 期待
  to_regclass('public.parts_inventory_variants') IS NOT NULL      AS variants_ok,      -- true 期待
  to_regclass('public.work_menu_items')          IS NOT NULL      AS menus_ok;         -- true 期待


-- ---------------------------------------------------------------------------
-- 【2】本体（トランザクション）。CREATE OR REPLACE のため二重実行しても安全。
-- ---------------------------------------------------------------------------
BEGIN;

CREATE OR REPLACE FUNCTION public.commit_sheet_import(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_uid     uuid := auth.uid();
  v_rec     jsonb;
  v_table   text;
  v_id      uuid;
  v_set     jsonb;
  v_exp     jsonb;
  v_part    public.parts_inventory%ROWTYPE;
  v_var     public.parts_inventory_variants%ROWTYPE;
  v_menu    public.work_menu_items%ROWTYPE;
  v_new_id  uuid;
  v_part_id uuid;
  v_order   integer;
  v_updated integer := 0;
  v_created integer := 0;
  v_tags    text[];
  v_gcount  integer;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'not authenticated';
  END IF;
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'invalid payload';
  END IF;

  -- ============ 既存行の更新 ============
  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'updates', '[]'::jsonb))
  LOOP
    v_table := v_rec->>'table';
    v_id    := NULLIF(v_rec->>'id', '')::uuid;
    v_set   := coalesce(v_rec->'set', '{}'::jsonb);
    v_exp   := coalesce(v_rec->'expected', '{}'::jsonb);
    IF v_id IS NULL THEN RAISE EXCEPTION 'id required for update'; END IF;

    IF v_table = 'parts_inventory' THEN
      SELECT * INTO v_part FROM public.parts_inventory
        WHERE id = v_id AND user_id = v_uid AND deleted_at IS NULL FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'STALE: parts_inventory % (見つからない/削除済み)', v_id; END IF;

      IF v_exp ? 'name'          AND v_part.name          IS DISTINCT FROM (v_exp->>'name')                       THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'external_code' AND v_part.external_code IS DISTINCT FROM (v_exp->>'external_code')              THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'cost_price'    AND v_part.cost_price     IS DISTINCT FROM (v_exp->>'cost_price')::numeric       THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'category_id'   AND v_part.category_id    IS DISTINCT FROM NULLIF(v_exp->>'category_id','')::uuid THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'track_stock'   AND v_part.track_stock    IS DISTINCT FROM (v_exp->>'track_stock')::boolean      THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'reorder_point' AND v_part.reorder_point  IS DISTINCT FROM (v_exp->>'reorder_point')::numeric    THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'supplier'      AND v_part.supplier       IS DISTINCT FROM (v_exp->>'supplier')                  THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'unit'          AND v_part.unit           IS DISTINCT FROM (v_exp->>'unit')                      THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'show_in_detail' AND v_part.show_in_detail IS DISTINCT FROM (v_exp->>'show_in_detail')::boolean  THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'memo'          AND v_part.memo           IS DISTINCT FROM (v_exp->>'memo')                      THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;

      UPDATE public.parts_inventory SET
        name           = CASE WHEN v_set ? 'name'           THEN v_set->>'name'                          ELSE name END,
        external_code  = CASE WHEN v_set ? 'external_code'  THEN v_set->>'external_code'                 ELSE external_code END,
        cost_price     = CASE WHEN v_set ? 'cost_price'     THEN (v_set->>'cost_price')::numeric         ELSE cost_price END,
        category_id    = CASE WHEN v_set ? 'category_id'    THEN NULLIF(v_set->>'category_id','')::uuid  ELSE category_id END,
        track_stock    = CASE WHEN v_set ? 'track_stock'    THEN (v_set->>'track_stock')::boolean        ELSE track_stock END,
        reorder_point  = CASE WHEN v_set ? 'reorder_point'  THEN (v_set->>'reorder_point')::numeric      ELSE reorder_point END,
        supplier       = CASE WHEN v_set ? 'supplier'       THEN v_set->>'supplier'                      ELSE supplier END,
        unit           = CASE WHEN v_set ? 'unit'           THEN v_set->>'unit'                          ELSE unit END,
        show_in_detail = CASE WHEN v_set ? 'show_in_detail' THEN (v_set->>'show_in_detail')::boolean     ELSE show_in_detail END,
        memo           = CASE WHEN v_set ? 'memo'           THEN v_set->>'memo'                          ELSE memo END
      WHERE id = v_id AND user_id = v_uid;
      v_updated := v_updated + 1;

    ELSIF v_table = 'parts_inventory_variants' THEN
      SELECT * INTO v_var FROM public.parts_inventory_variants
        WHERE id = v_id AND user_id = v_uid AND deleted_at IS NULL FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'STALE: variant % (見つからない/削除済み)', v_id; END IF;

      IF v_exp ? 'part_number' AND v_var.part_number IS DISTINCT FROM (v_exp->>'part_number')              THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'list_price'  AND v_var.list_price  IS DISTINCT FROM (v_exp->>'list_price')::numeric       THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'markup_rate' AND v_var.markup_rate IS DISTINCT FROM (v_exp->>'markup_rate')::numeric      THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'maker'       AND v_var.maker       IS DISTINCT FROM (v_exp->>'maker')                     THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'note'        AND v_var.note        IS DISTINCT FROM (v_exp->>'note')                      THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'vehicle_tags' AND jsonb_typeof(v_exp->'vehicle_tags') = 'array'
         AND v_var.vehicle_tags IS DISTINCT FROM ARRAY(SELECT jsonb_array_elements_text(v_exp->'vehicle_tags'))
      THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;

      UPDATE public.parts_inventory_variants SET
        part_number = CASE WHEN v_set ? 'part_number' THEN v_set->>'part_number'            ELSE part_number END,
        list_price  = CASE WHEN v_set ? 'list_price'  THEN (v_set->>'list_price')::numeric  ELSE list_price END,
        markup_rate = CASE WHEN v_set ? 'markup_rate' THEN (v_set->>'markup_rate')::numeric ELSE markup_rate END,
        maker       = CASE WHEN v_set ? 'maker'       THEN v_set->>'maker'                  ELSE maker END,
        note        = CASE WHEN v_set ? 'note'        THEN v_set->>'note'                   ELSE note END,
        vehicle_tags = CASE WHEN jsonb_typeof(v_set->'vehicle_tags') = 'array'
                            THEN ARRAY(SELECT jsonb_array_elements_text(v_set->'vehicle_tags'))
                            ELSE vehicle_tags END
      WHERE id = v_id AND user_id = v_uid;

      SELECT count(*) INTO v_gcount FROM public.parts_inventory_variants
        WHERE part_id = v_var.part_id AND user_id = v_uid AND deleted_at IS NULL AND cardinality(vehicle_tags) = 0;
      IF v_gcount > 1 THEN RAISE EXCEPTION '汎用売り方（車種空）は1部品に1つまでです: part %', v_var.part_id; END IF;
      v_updated := v_updated + 1;

    ELSIF v_table = 'work_menu_items' THEN
      SELECT * INTO v_menu FROM public.work_menu_items
        WHERE id = v_id AND user_id = v_uid AND deleted_at IS NULL FOR UPDATE;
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

    ELSE
      RAISE EXCEPTION 'unknown table in update: %', v_table;
    END IF;
  END LOOP;

  -- ============ 新規部品（本体 + 売り方1件） ============
  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'new_parts', '[]'::jsonb))
  LOOP
    v_set := coalesce(v_rec->'part', '{}'::jsonb);
    SELECT coalesce(max(display_order) + 1, 0) INTO v_order FROM public.parts_inventory WHERE user_id = v_uid;
    -- stock_quantity / reserved_quantity は列の既定値(0)に任せる＝RPC は在庫列を一切書かない。
    INSERT INTO public.parts_inventory
      (user_id, name, external_code, cost_price, category_id, track_stock, reorder_point, supplier, unit, show_in_detail, memo, display_order)
    VALUES (
      v_uid, v_set->>'name', v_set->>'external_code', coalesce((v_set->>'cost_price')::numeric, 0),
      NULLIF(v_set->>'category_id','')::uuid, coalesce((v_set->>'track_stock')::boolean, false),
      coalesce((v_set->>'reorder_point')::numeric, 0), v_set->>'supplier', v_set->>'unit',
      coalesce((v_set->>'show_in_detail')::boolean, true), v_set->>'memo', v_order
    )
    RETURNING id INTO v_new_id;

    v_set := coalesce(v_rec->'variant', '{}'::jsonb);
    IF jsonb_typeof(v_set->'vehicle_tags') = 'array' THEN
      v_tags := ARRAY(SELECT jsonb_array_elements_text(v_set->'vehicle_tags'));
    ELSE
      v_tags := '{}'::text[];
    END IF;
    INSERT INTO public.parts_inventory_variants
      (user_id, part_id, part_number, list_price, markup_rate, vehicle_tags, maker, note, display_order)
    VALUES (
      v_uid, v_new_id, v_set->>'part_number', (v_set->>'list_price')::numeric, (v_set->>'markup_rate')::numeric,
      v_tags, v_set->>'maker', v_set->>'note', 0
    );
    v_created := v_created + 1;
  END LOOP;

  -- ============ 既存部品への売り方追加 ============
  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'new_variants', '[]'::jsonb))
  LOOP
    v_part_id := NULLIF(v_rec->>'part_id', '')::uuid;
    IF v_part_id IS NULL THEN RAISE EXCEPTION 'part_id required for new variant'; END IF;
    PERFORM 1 FROM public.parts_inventory
      WHERE id = v_part_id AND user_id = v_uid AND deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'STALE: parts_inventory % (親部品が見つからない/削除済み)', v_part_id; END IF;

    SELECT coalesce(max(display_order) + 1, 0) INTO v_order
      FROM public.parts_inventory_variants WHERE part_id = v_part_id AND user_id = v_uid;
    v_set := coalesce(v_rec->'variant', '{}'::jsonb);
    IF jsonb_typeof(v_set->'vehicle_tags') = 'array' THEN
      v_tags := ARRAY(SELECT jsonb_array_elements_text(v_set->'vehicle_tags'));
    ELSE
      v_tags := '{}'::text[];
    END IF;
    INSERT INTO public.parts_inventory_variants
      (user_id, part_id, part_number, list_price, markup_rate, vehicle_tags, maker, note, display_order)
    VALUES (
      v_uid, v_part_id, v_set->>'part_number', (v_set->>'list_price')::numeric, (v_set->>'markup_rate')::numeric,
      v_tags, v_set->>'maker', v_set->>'note', v_order
    );

    SELECT count(*) INTO v_gcount FROM public.parts_inventory_variants
      WHERE part_id = v_part_id AND user_id = v_uid AND deleted_at IS NULL AND cardinality(vehicle_tags) = 0;
    IF v_gcount > 1 THEN RAISE EXCEPTION '汎用売り方（車種空）は1部品に1つまでです: part %', v_part_id; END IF;
    v_created := v_created + 1;
  END LOOP;

  -- ============ 新規メニュー ============
  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'new_menus', '[]'::jsonb))
  LOOP
    v_set := coalesce(v_rec->'menu', '{}'::jsonb);
    SELECT coalesce(max(display_order) + 1, 0) INTO v_order FROM public.work_menu_items WHERE user_id = v_uid;
    INSERT INTO public.work_menu_items
      (user_id, work_name, item_category_id, default_quantity, default_unit_price, labor_cost_price,
       markup_rate, tax_category, default_labor_cost, default_parts_cost, parts_cost_price,
       category, tax_free, part_name, linked_part_id, memo, display_order)
    VALUES (
      v_uid, v_set->>'work_name', NULLIF(v_set->>'item_category_id','')::uuid, 1,
      coalesce((v_set->>'default_unit_price')::numeric, 0), coalesce((v_set->>'labor_cost_price')::numeric, 0),
      (v_set->>'markup_rate')::numeric, coalesce(v_set->>'tax_category', 'taxable'),
      coalesce((v_set->>'default_labor_cost')::numeric, 0), coalesce((v_set->>'default_parts_cost')::numeric, 0),
      coalesce((v_set->>'parts_cost_price')::numeric, 0), coalesce(v_set->>'category', 'normal'),
      coalesce((v_set->>'tax_free')::boolean, false), NULL, NULL, NULL, v_order
    );
    v_created := v_created + 1;
  END LOOP;

  RETURN jsonb_build_object('updated', v_updated, 'created', v_created);
END;
$$;

REVOKE ALL ON FUNCTION public.commit_sheet_import(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.commit_sheet_import(jsonb) TO authenticated;

-- 検証: 関数の存在・SECURITY INVOKER(prosecdef=false)・authenticated の EXECUTE 権限。
-- どれか不一致なら RAISE → このトランザクション全体が自動 ROLLBACK（部分適用されない）。
DO $verify$
DECLARE
  v_oid oid;
  v_secdef boolean;
  v_can_exec boolean;
BEGIN
  SELECT oid, prosecdef INTO v_oid, v_secdef
    FROM pg_proc WHERE oid = 'public.commit_sheet_import(jsonb)'::regprocedure;
  IF v_oid IS NULL THEN
    RAISE EXCEPTION '検証失敗: commit_sheet_import が作成されていません';
  END IF;
  IF v_secdef IS TRUE THEN
    RAISE EXCEPTION '検証失敗: SECURITY DEFINER になっています（INVOKER であるべき）';
  END IF;
  v_can_exec := has_function_privilege('authenticated', v_oid, 'EXECUTE');
  IF NOT v_can_exec THEN
    RAISE EXCEPTION '検証失敗: authenticated に EXECUTE 権限がありません';
  END IF;
  RAISE NOTICE '検証OK: commit_sheet_import 作成済み・SECURITY INVOKER・authenticated EXECUTE 付与済み';
END
$verify$;

-- マイグレーション台帳に登録（CLI 管理との整合。version はファイル名の数値プレフィクス）。
INSERT INTO supabase_migrations.schema_migrations (version, name)
VALUES ('20261128000000', 'create_commit_sheet_import')
ON CONFLICT (version) DO NOTHING;

COMMIT;


-- ---------------------------------------------------------------------------
-- 【3】事後確認 SELECT（本体の後に実行）
--   期待値: fn_exists=true / is_invoker=true / authed_execute=true / ledger_logged=true
-- ---------------------------------------------------------------------------
SELECT
  to_regprocedure('public.commit_sheet_import(jsonb)') IS NOT NULL AS fn_exists,
  NOT (SELECT prosecdef FROM pg_proc
         WHERE oid = 'public.commit_sheet_import(jsonb)'::regprocedure) AS is_invoker,
  has_function_privilege('authenticated',
    'public.commit_sheet_import(jsonb)'::regprocedure, 'EXECUTE')    AS authed_execute,
  EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations
            WHERE version = '20261128000000')                        AS ledger_logged;
