-- ============================================================
-- sheet-parity 本番前テスト（DRY RUN）。Supabase SQL Editor で実行。
--   全体を BEGIN; … ROLLBACK; で囲むため、何も永続しない（途中でエラーが出ても残らない）。
--   先頭で 20261202000000 の本体（関数3つ）をトランザクション内に作る（ROLLBACK で消える）。
--   SET LOCAL ROLE authenticated ＋ request.jwt.claims（sub=テナント）でアプリと同じ権限・RLS で呼ぶ。
--   テストデータは名前が「ZZテスト」で始まるものだけ。既存の本物データには一切触れない。
--   最後に項目ごとの PASS/FAIL 表を出し、ROLLBACK 後に「ZZテスト」が残っていないことを確認する。
--
--   ※ COMMIT は書かない。必ず ROLLBACK で終わる。
-- ============================================================

BEGIN;

-- ============================================================
-- (A) 本体の補助関数＋ commit_sheet_import（migration 20261202000000 と同一・ROLLBACK で消える）
-- ============================================================
CREATE OR REPLACE FUNCTION public.app_resolve_category_path(p_user uuid, p_path text[])
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  v_parent uuid := NULL; v_cur uuid := NULL; v_name text; i int; v_order integer;
BEGIN
  IF p_path IS NULL OR array_length(p_path, 1) IS NULL THEN RETURN NULL; END IF;
  IF array_length(p_path, 1) > 3 THEN RAISE EXCEPTION 'カテゴリは3階層までです'; END IF;
  FOR i IN 1 .. array_length(p_path, 1) LOOP
    v_name := btrim(p_path[i]);
    IF v_name = '' THEN RAISE EXCEPTION 'カテゴリ名が空です'; END IF;
    SELECT id INTO v_cur FROM public.part_categories
      WHERE user_id = p_user AND ((v_parent IS NULL AND parent_id IS NULL) OR parent_id = v_parent) AND btrim(name) = v_name
      LIMIT 1;
    IF v_cur IS NULL THEN
      SELECT coalesce(max(sort_order) + 1, 0) INTO v_order FROM public.part_categories
        WHERE user_id = p_user AND ((v_parent IS NULL AND parent_id IS NULL) OR parent_id = v_parent);
      INSERT INTO public.part_categories (user_id, parent_id, name, level, sort_order)
        VALUES (p_user, v_parent, v_name, i, v_order) RETURNING id INTO v_cur;
    END IF;
    v_parent := v_cur;
  END LOOP;
  RETURN v_cur;
END; $$;
GRANT EXECUTE ON FUNCTION public.app_resolve_category_path(uuid, text[]) TO authenticated;

CREATE OR REPLACE FUNCTION public.app_advance_part_counter(p_user uuid, p_code text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE m text[]; v_prefix text; v_num integer;
BEGIN
  IF p_code IS NULL THEN RETURN; END IF;
  m := regexp_match(btrim(p_code), '^([^-]+-[^-]+)-0*([0-9]+)$');
  IF m IS NULL THEN RETURN; END IF;
  v_prefix := m[1]; v_num := m[2]::integer;
  INSERT INTO public.parts_code_counters (user_id, prefix, next_seq) VALUES (p_user, v_prefix, v_num)
  ON CONFLICT (user_id, prefix) DO UPDATE SET next_seq = greatest(public.parts_code_counters.next_seq, v_num);
END; $$;
GRANT EXECUTE ON FUNCTION public.app_advance_part_counter(uuid, text) TO authenticated;

-- commit_sheet_import 本体（migration と同一）。長いのでそのまま貼り付け。
CREATE OR REPLACE FUNCTION public.commit_sheet_import(p_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_rec jsonb; v_table text; v_id uuid; v_set jsonb; v_exp jsonb;
  v_part public.parts_inventory%ROWTYPE; v_var public.parts_inventory_variants%ROWTYPE; v_menu public.work_menu_items%ROWTYPE;
  v_new_id uuid; v_part_id uuid; v_order integer; v_updated integer := 0; v_created integer := 0;
  v_tags text[]; v_gcount integer; v_cat_id uuid; v_from numeric; v_to numeric; v_delta numeric; v_add numeric; v_move jsonb;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN RAISE EXCEPTION 'invalid payload'; END IF;

  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'new_categories','[]'::jsonb)) LOOP
    PERFORM public.app_resolve_category_path(v_uid, ARRAY(SELECT jsonb_array_elements_text(v_rec->'path')));
    v_created := v_created + 1;
  END LOOP;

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
      IF v_set ? 'category_path' THEN
        v_cat_id := public.app_resolve_category_path(v_uid, ARRAY(SELECT jsonb_array_elements_text(v_set->'category_path')));
      ELSIF v_set ? 'category_id' THEN v_cat_id := NULLIF(v_set->>'category_id','')::uuid;
      ELSE v_cat_id := v_part.category_id; END IF;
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

  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'new_parts','[]'::jsonb)) LOOP
    v_set := coalesce(v_rec->'part','{}'::jsonb);
    IF v_rec ? 'category_path' AND jsonb_typeof(v_rec->'category_path')='array' THEN
      v_cat_id := public.app_resolve_category_path(v_uid, ARRAY(SELECT jsonb_array_elements_text(v_rec->'category_path')));
    ELSE v_cat_id := NULLIF(v_set->>'category_id','')::uuid; END IF;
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

  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'reparents','[]'::jsonb)) LOOP
    v_id := NULLIF(v_rec->>'variant_id','')::uuid; v_part_id := NULLIF(v_rec->>'to_part_id','')::uuid;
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

  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'splits','[]'::jsonb)) LOOP
    v_set := coalesce(v_rec->'part','{}'::jsonb); v_cat_id := NULLIF(v_set->>'category_id','')::uuid;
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

  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'renames','[]'::jsonb)) LOOP
    v_id := NULLIF(v_rec->>'part_id','')::uuid;
    IF v_id IS NULL THEN RAISE EXCEPTION 'rename needs part_id'; END IF;
    SELECT * INTO v_part FROM public.parts_inventory WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'STALE: parts_inventory % (見つからない/削除済み)', v_id; END IF;
    IF v_rec ? 'expected_code' AND v_part.internal_code IS DISTINCT FROM NULLIF(v_rec->>'expected_code','') THEN RAISE EXCEPTION 'STALE: parts_inventory % (社内品番が変わりました)', v_id; END IF;
    UPDATE public.parts_inventory SET internal_code = NULLIF(btrim(v_rec->>'to_code'),'') WHERE id=v_id AND user_id=v_uid;
    PERFORM public.app_advance_part_counter(v_uid, btrim(v_rec->>'to_code'));
    v_updated := v_updated + 1;
  END LOOP;

  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'deletions','[]'::jsonb)) LOOP
    v_table := v_rec->>'table'; v_id := NULLIF(v_rec->>'id','')::uuid;
    IF v_id IS NULL THEN RAISE EXCEPTION 'id required for deletion'; END IF;
    IF v_table = 'parts_inventory' THEN
      UPDATE public.parts_inventory SET deleted_at = now() WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL;
    ELSIF v_table = 'parts_inventory_variants' THEN
      UPDATE public.parts_inventory_variants SET deleted_at = now() WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL;
    ELSIF v_table = 'work_menu_items' THEN
      UPDATE public.work_menu_items SET deleted_at = now() WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL;
    ELSE RAISE EXCEPTION 'unknown table in deletion: %', v_table; END IF;
    v_updated := v_updated + 1;
  END LOOP;

  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'stocktakes','[]'::jsonb)) LOOP
    v_id := NULLIF(v_rec->>'part_id','')::uuid; v_to := (v_rec->>'to_qty')::numeric;
    IF v_id IS NULL OR v_to IS NULL OR v_to < 0 THEN RAISE EXCEPTION 'invalid stocktake'; END IF;
    SELECT * INTO v_part FROM public.parts_inventory WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'STALE: parts_inventory % (棚卸先が見つからない)', v_id; END IF;
    IF v_rec ? 'expected_qty' AND v_part.stock_quantity IS DISTINCT FROM (v_rec->>'expected_qty')::numeric THEN RAISE EXCEPTION 'STALE: parts_inventory % (在庫数が変わりました)', v_id; END IF;
    v_from := v_part.stock_quantity; v_delta := v_to - v_from;
    IF v_delta <> 0 THEN
      UPDATE public.parts_inventory SET stock_quantity = v_to WHERE id=v_id AND user_id=v_uid;
      INSERT INTO public.stock_movements (user_id, part_id, movement_type, quantity, memo) VALUES (v_uid, v_id, 'adjust', v_delta, 'シートから棚卸');
      v_updated := v_updated + 1;
    END IF;
  END LOOP;

  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'stockins','[]'::jsonb)) LOOP
    v_id := NULLIF(v_rec->>'part_id','')::uuid; v_add := (v_rec->>'add_qty')::numeric;
    IF v_id IS NULL OR v_add IS NULL OR v_add <= 0 THEN RAISE EXCEPTION 'invalid stockin'; END IF;
    SELECT * INTO v_part FROM public.parts_inventory WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'STALE: parts_inventory % (入庫先が見つからない)', v_id; END IF;
    IF v_rec ? 'expected_qty' AND v_part.stock_quantity IS DISTINCT FROM (v_rec->>'expected_qty')::numeric THEN RAISE EXCEPTION 'STALE: parts_inventory % (在庫数が変わりました)', v_id; END IF;
    UPDATE public.parts_inventory SET stock_quantity = stock_quantity + v_add WHERE id=v_id AND user_id=v_uid;
    INSERT INTO public.stock_movements (user_id, part_id, movement_type, quantity, unit_cost, memo) VALUES (v_uid, v_id, 'in', v_add, NULLIF(v_rec->>'unit_cost','')::numeric, 'シートから入庫');
    v_updated := v_updated + 1;
  END LOOP;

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

  IF p_payload ? 'reorder' AND jsonb_typeof(p_payload->'reorder')='object' THEN
    FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload#>'{reorder,parts}','[]'::jsonb)) LOOP
      UPDATE public.parts_inventory SET display_order = (v_rec->>'order')::integer WHERE id = NULLIF(v_rec->>'id','')::uuid AND user_id = v_uid AND deleted_at IS NULL;
    END LOOP;
    FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload#>'{reorder,variants}','[]'::jsonb)) LOOP
      UPDATE public.parts_inventory_variants SET display_order = (v_rec->>'order')::integer WHERE id = NULLIF(v_rec->>'id','')::uuid AND user_id = v_uid AND deleted_at IS NULL;
    END LOOP;
    FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload#>'{reorder,menus}','[]'::jsonb)) LOOP
      UPDATE public.work_menu_items SET display_order = (v_rec->>'order')::integer WHERE id = NULLIF(v_rec->>'id','')::uuid AND user_id = v_uid AND deleted_at IS NULL;
    END LOOP;
  END IF;

  RETURN jsonb_build_object('updated', v_updated, 'created', v_created);
END; $$;
REVOKE ALL ON FUNCTION public.commit_sheet_import(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.commit_sheet_import(jsonb) TO authenticated;

-- ============================================================
-- (B) 結果テーブル（postgres ロールで作り、authenticated に権限付与）
-- ============================================================
CREATE TEMP TABLE _r (ord int, item text, pass boolean, detail text) ON COMMIT DROP;
GRANT ALL ON _r TO authenticated;

-- ============================================================
-- (C) アプリと同じ権限・RLS に切り替え（テナント ef2412c7…）
-- ============================================================
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'ef2412c7-7f41-4892-9cf1-f9549b057528', true);
SELECT set_config('request.jwt.claims', '{"sub":"ef2412c7-7f41-4892-9cf1-f9549b057528","role":"authenticated"}', true);

-- ============================================================
-- (D) テストデータ作成＋各シナリオ実行（1つの DO ブロック・authenticated 権限）
-- ============================================================
DO $test$
DECLARE
  v_uid uuid := auth.uid();
  v_big uuid; v_mid uuid; v_small uuid;
  v_p1 uuid; v_p2 uuid; v_pA uuid; v_pB uuid; v_pK1 uuid; v_pK2 uuid;
  v_v_gen1 uuid; v_v_move uuid; v_v_cadd uuid; v_v_p2 uuid; v_v_k1 uuid; v_v_k2 uuid;
  v_menu uuid;
  v_code text; v_num int; v_cost numeric; v_qty numeric; v_cnt int; v_ord int; v_tmp numeric;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'auth.uid() が NULL です（jwt 設定を確認）'; END IF;

  -- カテゴリ ZZテスト大(ZZ) › ZZテスト中(TT)
  INSERT INTO public.part_categories (user_id, parent_id, name, level, sort_order, code)
    VALUES (v_uid, NULL, 'ZZテスト大', 1, 9000, 'ZZ') RETURNING id INTO v_big;
  INSERT INTO public.part_categories (user_id, parent_id, name, level, sort_order, code)
    VALUES (v_uid, v_big, 'ZZテスト中', 2, 0, 'TT') RETURNING id INTO v_mid;
  -- 既存部品 P1（ZZ-TT 配下 → 自動 ZZ-TT-001）＋売り方（汎用100・車種50・付け替え用）
  INSERT INTO public.parts_inventory (user_id, name, display_name, category_id, track_stock, display_order)
    VALUES (v_uid, 'ZZテスト既存1', 'ZZテスト既存1', v_mid, true, 9001) RETURNING id INTO v_p1;
  INSERT INTO public.parts_inventory_variants (user_id, part_id, part_number, cost_price, vehicle_tags, display_order)
    VALUES (v_uid, v_p1, 'ZZ-P1-GEN', 100, '{}'::text[], 0) RETURNING id INTO v_v_gen1;
  INSERT INTO public.parts_inventory_variants (user_id, part_id, part_number, cost_price, vehicle_tags, display_order)
    VALUES (v_uid, v_p1, 'ZZ-P1-MV', 50, ARRAY['ZZ車X'], 1) RETURNING id INTO v_v_move;

  -- 既存部品 P2（ZZ-TT 配下 → 自動 ZZ-TT-002）＋汎用売り方200
  INSERT INTO public.parts_inventory (user_id, name, display_name, category_id, track_stock, display_order)
    VALUES (v_uid, 'ZZテスト既存2', 'ZZテスト既存2', v_mid, true, 9002) RETURNING id INTO v_p2;
  INSERT INTO public.parts_inventory_variants (user_id, part_id, part_number, cost_price, vehicle_tags, display_order)
    VALUES (v_uid, v_p2, 'ZZ-P2-GEN', 200, '{}'::text[], 0) RETURNING id INTO v_v_p2;

  -- メニュー（item_category_id は nullable＝RPC の new_menus と同じ扱い）
  INSERT INTO public.work_menu_items (user_id, work_name, item_category_id, default_quantity, default_unit_price, labor_cost_price, tax_category, default_labor_cost, default_parts_cost, parts_cost_price, category, tax_free, display_order)
    VALUES (v_uid, 'ZZテストメニュー', NULL, 1, 1000, 300, 'taxable', 1000, 0, 0, 'normal', false, 9000) RETURNING id INTO v_menu;

  -- ---- a. 手書き社内品番つきの新規部品（売り方2件：汎用＋車種） ----
  PERFORM public.commit_sheet_import(jsonb_build_object('new_parts', jsonb_build_array(jsonb_build_object(
    'part', jsonb_build_object('name','ZZテスト新A','display_name','ZZテスト新A','category_id', v_mid::text, 'track_stock', true),
    'internal_code','ZZ-TT-900',
    'variants', jsonb_build_array(
      jsonb_build_object('part_number','ZZ-A-GEN','cost_price','300','vehicle_tags', jsonb_build_array()),
      jsonb_build_object('part_number','ZZ-A-V','cost_price','250','vehicle_tags', jsonb_build_array('ZZ車A'))
    )
  ))));
  SELECT id, internal_code INTO v_pA, v_code FROM public.parts_inventory WHERE user_id=v_uid AND name='ZZテスト新A';
  SELECT count(*) INTO v_cnt FROM public.parts_inventory_variants WHERE part_id=v_pA AND deleted_at IS NULL;
  SELECT next_seq INTO v_num FROM public.parts_code_counters WHERE user_id=v_uid AND prefix='ZZ-TT';
  INSERT INTO _r VALUES (1,'a 手書き番号の新規部品(売り方2)', v_code='ZZ-TT-900' AND v_cnt=2 AND v_num>=900,
    format('code=%s variants=%s counter=%s（期待 ZZ-TT-900 / 2 / >=900）', v_code, v_cnt, v_num));

  -- ---- b. 自動採番の新規部品（手書きの次番号） ----
  PERFORM public.commit_sheet_import(jsonb_build_object('new_parts', jsonb_build_array(jsonb_build_object(
    'part', jsonb_build_object('name','ZZテスト新B','display_name','ZZテスト新B','category_id', v_mid::text),
    'internal_code', NULL,
    'variants', jsonb_build_array(jsonb_build_object('part_number','ZZ-B-GEN','cost_price','400','vehicle_tags', jsonb_build_array()))
  ))));
  SELECT internal_code INTO v_code FROM public.parts_inventory WHERE user_id=v_uid AND name='ZZテスト新B';
  INSERT INTO _r VALUES (2,'b 自動採番は手書きの次番号', v_code='ZZ-TT-901', format('code=%s（期待 ZZ-TT-901）', v_code));

  -- ---- c. 既存部品へ社内品番で売り方追加（P1 に車種Cの売り方） ----
  PERFORM public.commit_sheet_import(jsonb_build_object('new_variants', jsonb_build_array(jsonb_build_object(
    'part_id', v_p1::text, 'variant', jsonb_build_object('part_number','ZZ-P1-C','vehicle_tags', jsonb_build_array('ZZ車C'))
  ))));
  SELECT id INTO v_v_cadd FROM public.parts_inventory_variants WHERE part_id=v_p1 AND part_number='ZZ-P1-C' AND deleted_at IS NULL;
  SELECT count(*) INTO v_cnt FROM public.parts_inventory_variants WHERE part_id=v_p1 AND deleted_at IS NULL;
  INSERT INTO _r VALUES (3,'c 既存部品へ売り方追加', v_v_cadd IS NOT NULL AND v_cnt=3, format('P1 変種数=%s（期待3）', v_cnt));

  -- ---- d. 付け替え（P1 の 車種50 売り方 → P2）→ 両部品の原価が再計算 ----
  PERFORM public.commit_sheet_import(jsonb_build_object('reparents', jsonb_build_array(jsonb_build_object(
    'variant_id', v_v_move::text, 'to_part_id', v_p2::text, 'expected_part_id', v_p1::text,
    'variant', jsonb_build_object('part_number','ZZ-P1-MV','cost_price','50','vehicle_tags', jsonb_build_array('ZZ車X'))
  ))));
  SELECT cost_price INTO v_cost FROM public.parts_inventory WHERE id=v_p1;
  SELECT cost_price INTO v_tmp FROM public.parts_inventory WHERE id=v_p2;
  INSERT INTO _r VALUES (4,'d 付け替え＋原価自動再計算', v_cost=100 AND v_tmp=50,
    format('P1原価=%s（期待100・最安100）/ P2原価=%s（期待50・最安50）', v_cost, v_tmp));

  -- ---- e. 切り出し（P1 の 汎用100 売り方 → 新番号 ZZ-TT-700 の新部品） ----
  PERFORM public.commit_sheet_import(jsonb_build_object('splits', jsonb_build_array(jsonb_build_object(
    'internal_code','ZZ-TT-700',
    'part', jsonb_build_object('name','ZZテスト切出','display_name','ZZテスト切出','category_id', v_mid::text),
    'moves', jsonb_build_array(jsonb_build_object('variant_id', v_v_gen1::text, 'expected_part_id', v_p1::text,
      'variant', jsonb_build_object('part_number','ZZ-P1-GEN','cost_price','100','vehicle_tags', jsonb_build_array())))
  ))));
  SELECT id INTO v_pB FROM public.parts_inventory WHERE user_id=v_uid AND internal_code='ZZ-TT-700';
  INSERT INTO _r VALUES (5,'e 切り出し（新部品へ）',
    v_pB IS NOT NULL AND (SELECT part_id FROM public.parts_inventory_variants WHERE id=v_v_gen1)=v_pB,
    format('新部品(ZZ-TT-700)=%s・汎用売り方の所属が新部品か', coalesce(v_pB::text,'なし')));

  -- ---- f. 社内品番の変更（rename：P2 → ZZ-TT-600） ----
  PERFORM public.commit_sheet_import(jsonb_build_object('renames', jsonb_build_array(jsonb_build_object(
    'part_id', v_p2::text, 'to_code','ZZ-TT-600', 'expected_code','ZZ-TT-002'
  ))));
  SELECT internal_code INTO v_code FROM public.parts_inventory WHERE id=v_p2;
  INSERT INTO _r VALUES (6,'f 社内品番の変更(rename)', v_code='ZZ-TT-600', format('P2 code=%s（期待 ZZ-TT-600）', v_code));

  -- ---- h. 棚卸（P1 を 5 に）＋入庫（新A に +3） ----
  SELECT stock_quantity INTO v_qty FROM public.parts_inventory WHERE id=v_p1;
  PERFORM public.commit_sheet_import(jsonb_build_object('stocktakes', jsonb_build_array(jsonb_build_object(
    'part_id', v_p1::text, 'to_qty', 5, 'expected_qty', v_qty))));
  SELECT stock_quantity INTO v_qty FROM public.parts_inventory WHERE id=v_p1;
  SELECT count(*) INTO v_cnt FROM public.stock_movements WHERE part_id=v_p1 AND movement_type='adjust' AND memo='シートから棚卸';
  INSERT INTO _r VALUES (8,'h-1 棚卸（在庫=5・adjust記録）', v_qty=5 AND v_cnt>=1, format('在庫=%s / adjust記録=%s件', v_qty, v_cnt));

  SELECT stock_quantity INTO v_qty FROM public.parts_inventory WHERE id=v_pA;
  PERFORM public.commit_sheet_import(jsonb_build_object('stockins', jsonb_build_array(jsonb_build_object(
    'part_id', v_pA::text, 'add_qty', 3, 'unit_cost', '250', 'expected_qty', v_qty))));
  SELECT stock_quantity INTO v_tmp FROM public.parts_inventory WHERE id=v_pA;
  SELECT count(*) INTO v_cnt FROM public.stock_movements WHERE part_id=v_pA AND movement_type='in' AND memo='シートから入庫';
  INSERT INTO _r VALUES (9,'h-2 入庫（+3・in記録）', v_tmp=v_qty+3 AND v_cnt>=1, format('在庫 %s→%s / in記録=%s件', v_qty, v_tmp, v_cnt));

  -- ---- i. 新しいカテゴリのパス（大›中›小）を作って部品に付ける ----
  PERFORM public.commit_sheet_import(jsonb_build_object(
    'new_categories', jsonb_build_array(jsonb_build_object('path', jsonb_build_array('ZZテスト大','ZZテスト中','ZZテスト小X'))),
    'new_parts', jsonb_build_array(jsonb_build_object(
      'part', jsonb_build_object('name','ZZテスト新C','display_name','ZZテスト新C'),
      'category_path', jsonb_build_array('ZZテスト大','ZZテスト中','ZZテスト小X'),
      'internal_code', NULL,
      'variants', jsonb_build_array(jsonb_build_object('part_number','ZZ-C-GEN','cost_price','111','vehicle_tags', jsonb_build_array()))
    ))
  ));
  SELECT id INTO v_small FROM public.part_categories WHERE user_id=v_uid AND name='ZZテスト小X' AND parent_id=v_mid AND level=3;
  INSERT INTO _r VALUES (10,'i 新カテゴリ(大›中›小)を作って付与',
    v_small IS NOT NULL AND (SELECT category_id FROM public.parts_inventory WHERE user_id=v_uid AND name='ZZテスト新C')=v_small,
    format('小カテゴリ作成=%s・部品に付与されたか', coalesce(v_small::text,'なし')));

  -- ---- j. 並び順の反映（P1 と P2 の display_order を入れ替え） ----
  PERFORM public.commit_sheet_import(jsonb_build_object('reorder', jsonb_build_object(
    'parts', jsonb_build_array(jsonb_build_object('id', v_p2::text,'order',0), jsonb_build_object('id', v_p1::text,'order',1)),
    'variants', jsonb_build_array(), 'menus', jsonb_build_array())));
  SELECT display_order INTO v_ord FROM public.parts_inventory WHERE id=v_p2;
  SELECT display_order INTO v_cnt FROM public.parts_inventory WHERE id=v_p1;
  INSERT INTO _r VALUES (11,'j 並び順の反映', v_ord=0 AND v_cnt=1, format('P2 order=%s（期待0）/ P1 order=%s（期待1）', v_ord, v_cnt));

  -- ---- g. 削除（売り方・部品・メニュー） ----
  PERFORM public.commit_sheet_import(jsonb_build_object('deletions', jsonb_build_array(
    jsonb_build_object('table','parts_inventory_variants','id', v_v_cadd::text),
    jsonb_build_object('table','parts_inventory','id', v_p1::text),
    jsonb_build_object('table','work_menu_items','id', v_menu::text)
  )));
  INSERT INTO _r VALUES (7,'g 削除（売り方・部品・メニュー）',
    (SELECT deleted_at IS NOT NULL FROM public.parts_inventory_variants WHERE id=v_v_cadd)
    AND (SELECT deleted_at IS NOT NULL FROM public.parts_inventory WHERE id=v_p1)
    AND (SELECT deleted_at IS NOT NULL FROM public.work_menu_items WHERE id=v_menu),
    'それぞれ deleted_at がセットされたか');

  -- ---- k. 汎用が2つになる付け替え → エラーになること ----
  -- 2部品を作り、どちらも汎用売り方を持たせ、片方の汎用を他方へ付け替えようとする。
  INSERT INTO public.parts_inventory (user_id, name, display_name, display_order) VALUES (v_uid,'ZZテストK1','ZZテストK1',9100) RETURNING id INTO v_pK1;
  INSERT INTO public.parts_inventory (user_id, name, display_name, display_order) VALUES (v_uid,'ZZテストK2','ZZテストK2',9101) RETURNING id INTO v_pK2;
  INSERT INTO public.parts_inventory_variants (user_id, part_id, part_number, vehicle_tags, display_order) VALUES (v_uid, v_pK1,'ZZ-K1-GEN','{}'::text[],0) RETURNING id INTO v_v_k1;
  INSERT INTO public.parts_inventory_variants (user_id, part_id, part_number, vehicle_tags, display_order) VALUES (v_uid, v_pK2,'ZZ-K2-GEN','{}'::text[],0) RETURNING id INTO v_v_k2;
  BEGIN
    PERFORM public.commit_sheet_import(jsonb_build_object('reparents', jsonb_build_array(jsonb_build_object(
      'variant_id', v_v_k1::text, 'to_part_id', v_pK2::text, 'expected_part_id', v_pK1::text,
      'variant', jsonb_build_object('vehicle_tags', jsonb_build_array())))));
    INSERT INTO _r VALUES (12,'k 汎用2つになる付け替え→エラー', false, '例外が出ませんでした（期待：エラー）');
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO _r VALUES (12,'k 汎用2つになる付け替え→エラー', position('汎用' in SQLERRM) > 0, '期待どおりエラー: '||SQLERRM);
  END;

  -- ---- l. expected_qty 不一致 → STALE エラー ----
  BEGIN
    PERFORM public.commit_sheet_import(jsonb_build_object('stocktakes', jsonb_build_array(jsonb_build_object(
      'part_id', v_pA::text, 'to_qty', 99, 'expected_qty', -12345))));
    INSERT INTO _r VALUES (13,'l expected不一致→STALEエラー', false, '例外が出ませんでした（期待：STALE）');
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO _r VALUES (13,'l expected不一致→STALEエラー', position('STALE' in SQLERRM) > 0, '期待どおりエラー: '||SQLERRM);
  END;

END $test$;

-- ============================================================
-- (E) 結果表（ROLLBACK 前に出す＝temp は tx 終了で消えるため）
-- ============================================================
SELECT ord, item, CASE WHEN pass THEN 'PASS' ELSE 'FAIL' END AS result, detail
FROM _r ORDER BY ord;

RESET ROLE;

ROLLBACK;

-- ============================================================
-- (F) ROLLBACK 後の確認：ZZテスト のデータが残っていないこと（すべて 0 なら OK）
-- ============================================================
SELECT
  (SELECT count(*) FROM public.part_categories   WHERE name LIKE 'ZZテスト%') AS cats_left,
  (SELECT count(*) FROM public.parts_inventory    WHERE name LIKE 'ZZテスト%') AS parts_left,
  (SELECT count(*) FROM public.parts_inventory_variants WHERE part_number LIKE 'ZZ-%') AS variants_left,
  (SELECT count(*) FROM public.work_menu_items    WHERE work_name LIKE 'ZZテスト%') AS menus_left,
  (SELECT count(*) FROM public.parts_code_counters WHERE prefix='ZZ-TT') AS zz_counter_left;
