-- ===========================================================================
-- PROD 手動適用用: 部品マスター見直し 段階3（仕入れ品番を 1階 external_code → 2階 part_number へ）
-- Supabase SQL Editor で「事前SELECT → 本体(BEGIN/COMMIT) → 事後SELECT」の順に実行。
-- ※ Claude Code は prod に書き込まない。適用は小野寺が手動で行う（DB先・コード後）。
-- ※ 本体の検証 DO$$ が不一致を見つけると RAISE → 自動 ROLLBACK（部分適用されない）。
-- ※ バックフィルはテナント ef2412c7-7f41-4892-9cf1-f9549b057528 限定・idempotent（再実行可）。
-- 内容は supabase/migrations/20261130000000_parts_master_v2_stage3.sql と同一（＋台帳登録）。
-- ===========================================================================

-- 置換マクロなし。uid は各文に直書き（'ef2412c7-7f41-4892-9cf1-f9549b057528'）。

-- ---------------------------------------------------------------------------
-- 【1】事前確認 SELECT（本体を流す前に）。A/B/C/D の件数 = 15 / 1 / 4 / 1 期待。
-- ---------------------------------------------------------------------------
WITH p AS (
  SELECT p.id, p.external_code, lower(btrim(normalize(coalesce(p.external_code,''),NFKC))) ext_norm
  FROM parts_inventory p
  WHERE p.user_id='ef2412c7-7f41-4892-9cf1-f9549b057528' AND p.deleted_at IS NULL
),
agg AS (
  SELECT part_id,
    count(*) FILTER (WHERE deleted_at IS NULL AND part_number IS NOT NULL AND btrim(part_number)<>'') pn_count,
    bool_or(deleted_at IS NULL AND lower(btrim(normalize(coalesce(part_number,''),NFKC))) = (SELECT ext_norm FROM p WHERE p.id=v.part_id)) any_eq,
    bool_or(deleted_at IS NULL AND part_number IS NOT NULL AND btrim(part_number)<>'' AND lower(btrim(normalize(coalesce(part_number,''),NFKC))) <> (SELECT ext_norm FROM p WHERE p.id=v.part_id)) any_diff
  FROM parts_inventory_variants v GROUP BY part_id
)
SELECT
  count(*) FILTER (WHERE p.external_code IS NOT NULL AND btrim(p.external_code)<>'' AND coalesce(a.pn_count,0)=0) AS cat_a,
  count(*) FILTER (WHERE p.external_code IS NOT NULL AND btrim(p.external_code)<>'' AND coalesce(a.pn_count,0)>0 AND a.any_eq AND NOT a.any_diff) AS cat_b,
  count(*) FILTER (WHERE p.external_code IS NOT NULL AND btrim(p.external_code)<>'' AND a.any_diff) AS cat_c,
  count(*) FILTER (WHERE p.external_code IS NULL OR btrim(p.external_code)='') AS cat_d
FROM p LEFT JOIN agg a ON a.part_id=p.id;


-- ---------------------------------------------------------------------------
-- 【2】本体（トランザクション）
-- ---------------------------------------------------------------------------
BEGIN;

-- (1) バックフィル（テナント限定・idempotent）
DO $backfill$
DECLARE v_uid uuid := 'ef2412c7-7f41-4892-9cf1-f9549b057528';
BEGIN
  -- 段階1+2 からの漏れ対策: display_name が空の有効部品は管理名(name)で埋める（idempotent）。
  UPDATE public.parts_inventory SET display_name = name
  WHERE user_id = v_uid AND deleted_at IS NULL AND (display_name IS NULL OR btrim(display_name) = '');

  -- A
  WITH a_parts AS (
    SELECT p.id, p.external_code FROM public.parts_inventory p
    WHERE p.user_id=v_uid AND p.deleted_at IS NULL
      AND p.external_code IS NOT NULL AND btrim(p.external_code)<>''
      AND NOT EXISTS (SELECT 1 FROM public.parts_inventory_variants v
          WHERE v.part_id=p.id AND v.deleted_at IS NULL AND v.part_number IS NOT NULL AND btrim(v.part_number)<>'')
  ),
  target AS (
    SELECT ap.id part_id, ap.external_code,
      (SELECT v.id FROM public.parts_inventory_variants v WHERE v.part_id=ap.id AND v.deleted_at IS NULL
        ORDER BY (cardinality(v.vehicle_tags)=0) DESC, v.display_order ASC LIMIT 1) variant_id
    FROM a_parts ap
  )
  UPDATE public.parts_inventory_variants v SET part_number=t.external_code
  FROM target t WHERE v.id=t.variant_id AND t.variant_id IS NOT NULL;

  -- C（汎用なし）
  INSERT INTO public.parts_inventory_variants
    (user_id, part_id, part_number, list_price, markup_rate, vehicle_tags, maker, note, display_order)
  SELECT v_uid, p.id, p.external_code, NULL, NULL, '{}'::text[], NULL, NULL,
    (SELECT coalesce(min(v.display_order),0)-1 FROM public.parts_inventory_variants v WHERE v.part_id=p.id AND v.deleted_at IS NULL)
  FROM public.parts_inventory p
  WHERE p.user_id=v_uid AND p.deleted_at IS NULL
    AND p.external_code IS NOT NULL AND btrim(p.external_code)<>''
    AND EXISTS (SELECT 1 FROM public.parts_inventory_variants v WHERE v.part_id=p.id AND v.deleted_at IS NULL AND v.part_number IS NOT NULL AND btrim(v.part_number)<>'')
    AND NOT EXISTS (SELECT 1 FROM public.parts_inventory_variants v WHERE v.part_id=p.id AND v.deleted_at IS NULL
        AND lower(btrim(normalize(coalesce(v.part_number,''),NFKC)))=lower(btrim(normalize(p.external_code,NFKC))))
    AND NOT EXISTS (SELECT 1 FROM public.parts_inventory_variants v WHERE v.part_id=p.id AND v.deleted_at IS NULL AND cardinality(v.vehicle_tags)=0);

  -- C（汎用あり）→ memo
  UPDATE public.parts_inventory p
  SET memo = coalesce(nullif(btrim(p.memo),'') || E'\n','') || '仕入れ品番（旧）: ' || p.external_code
  WHERE p.user_id=v_uid AND p.deleted_at IS NULL
    AND p.external_code IS NOT NULL AND btrim(p.external_code)<>''
    AND EXISTS (SELECT 1 FROM public.parts_inventory_variants v WHERE v.part_id=p.id AND v.deleted_at IS NULL AND v.part_number IS NOT NULL AND btrim(v.part_number)<>'')
    AND NOT EXISTS (SELECT 1 FROM public.parts_inventory_variants v WHERE v.part_id=p.id AND v.deleted_at IS NULL
        AND lower(btrim(normalize(coalesce(v.part_number,''),NFKC)))=lower(btrim(normalize(p.external_code,NFKC))))
    AND EXISTS (SELECT 1 FROM public.parts_inventory_variants v WHERE v.part_id=p.id AND v.deleted_at IS NULL AND cardinality(v.vehicle_tags)=0)
    AND position('仕入れ品番（旧）: '||p.external_code IN coalesce(p.memo,''))=0;
END $backfill$;

-- (1-検証)
DO $verify$
DECLARE v_uid uuid := 'ef2412c7-7f41-4892-9cf1-f9549b057528'; v_unmig integer; v_dup integer; v_nodisp integer;
BEGIN
  SELECT count(*) INTO v_nodisp FROM public.parts_inventory
  WHERE user_id=v_uid AND deleted_at IS NULL AND (display_name IS NULL OR btrim(display_name)='');
  IF v_nodisp>0 THEN RAISE EXCEPTION '検証失敗: 表示名が空の有効部品が % 件', v_nodisp; END IF;
  SELECT count(*) INTO v_unmig FROM public.parts_inventory p
  WHERE p.user_id=v_uid AND p.deleted_at IS NULL AND p.external_code IS NOT NULL AND btrim(p.external_code)<>''
    AND NOT EXISTS (SELECT 1 FROM public.parts_inventory_variants v WHERE v.part_id=p.id AND v.deleted_at IS NULL
        AND lower(btrim(normalize(coalesce(v.part_number,''),NFKC)))=lower(btrim(normalize(p.external_code,NFKC))))
    AND position('仕入れ品番（旧）: '||p.external_code IN coalesce(p.memo,''))=0;
  IF v_unmig>0 THEN RAISE EXCEPTION '検証失敗: 未移行の部品が % 件', v_unmig; END IF;
  SELECT count(*) INTO v_dup FROM (
    SELECT v.part_id FROM public.parts_inventory_variants v JOIN public.parts_inventory p ON p.id=v.part_id
    WHERE p.user_id=v_uid AND p.deleted_at IS NULL AND v.deleted_at IS NULL AND cardinality(v.vehicle_tags)=0
    GROUP BY v.part_id HAVING count(*)>1) q;
  IF v_dup>0 THEN RAISE EXCEPTION '検証失敗: 汎用2枚以上が % 件', v_dup; END IF;
  RAISE NOTICE '検証OK: バックフィル完了（未移行0・汎用重複0）';
END $verify$;

-- (2) commit_paste_stock_in：新規登録は 2階 part_number へ
CREATE OR REPLACE FUNCTION public.commit_paste_stock_in(
  p_delivery_note_no text, p_supplier text, p_note text, p_lines jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid(); v_batch_id uuid; v_line jsonb; v_action text;
  v_part_id uuid; v_qty numeric; v_unit_cost numeric; v_name text; v_new_id uuid;
  v_order integer; v_created integer := 0; v_updated integer := 0;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines)=0 THEN RAISE EXCEPTION 'no lines to commit'; END IF;
  INSERT INTO public.parts_stock_in_batches (user_id, delivery_note_no, supplier, note)
  VALUES (v_uid, NULLIF(btrim(coalesce(p_delivery_note_no,'')),''), NULLIF(btrim(coalesce(p_supplier,'')),''), NULLIF(btrim(coalesce(p_note,'')),''))
  RETURNING id INTO v_batch_id;
  FOR v_line IN SELECT jsonb_array_elements(p_lines) LOOP
    v_action := v_line->>'action';
    v_qty := NULLIF(v_line->>'quantity','')::numeric;
    IF v_qty IS NULL OR v_qty<=0 THEN RAISE EXCEPTION 'invalid quantity in line: %', v_line; END IF;
    v_unit_cost := NULLIF(v_line->>'unit_cost','')::numeric;
    IF v_unit_cost IS NOT NULL AND v_unit_cost<0 THEN RAISE EXCEPTION 'invalid unit_cost in line: %', v_line; END IF;
    IF v_action='existing' THEN
      v_part_id := NULLIF(v_line->>'part_id','')::uuid;
      IF v_part_id IS NULL THEN RAISE EXCEPTION 'part_id required for existing line'; END IF;
      PERFORM 1 FROM public.parts_inventory WHERE id=v_part_id AND user_id=v_uid AND deleted_at IS NULL FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'part not found or not owned: %', v_part_id; END IF;
      UPDATE public.parts_inventory SET stock_quantity=stock_quantity+v_qty,
        cost_price=CASE WHEN coalesce((v_line->>'update_cost')::boolean,false) AND v_unit_cost IS NOT NULL THEN v_unit_cost ELSE cost_price END
        WHERE id=v_part_id AND user_id=v_uid;
      INSERT INTO public.stock_movements (user_id, part_id, movement_type, quantity, unit_cost, memo, batch_id)
      VALUES (v_uid, v_part_id, 'in', v_qty, v_unit_cost, '貼り付け入庫', v_batch_id);
      v_updated := v_updated+1;
    ELSIF v_action='new' THEN
      v_name := NULLIF(btrim(coalesce(v_line->>'name','')),'');
      IF v_name IS NULL THEN RAISE EXCEPTION 'name required for new line'; END IF;
      SELECT coalesce(min(display_order)-1,0) INTO v_order FROM public.parts_inventory WHERE user_id=v_uid;
      INSERT INTO public.parts_inventory (user_id, name, display_name, unit, supplier, cost_price, stock_quantity, track_stock, display_order)
      VALUES (v_uid, v_name, coalesce(nullif(btrim(coalesce(v_line->>'display_name','')),''), v_name),
        NULLIF(btrim(coalesce(v_line->>'unit','')),''), NULLIF(btrim(coalesce(v_line->>'supplier','')),''), coalesce(v_unit_cost,0), v_qty, false, v_order)
      RETURNING id INTO v_new_id;
      INSERT INTO public.parts_inventory_variants (user_id, part_id, part_number, list_price, markup_rate, vehicle_tags, display_order)
      VALUES (v_uid, v_new_id, NULLIF(btrim(coalesce(v_line->>'part_number', v_line->>'external_code', '')),''), NULL, NULL, '{}'::text[], 0);
      INSERT INTO public.stock_movements (user_id, part_id, movement_type, quantity, unit_cost, memo, batch_id)
      VALUES (v_uid, v_new_id, 'in', v_qty, v_unit_cost, '貼り付け入庫（新規登録）', v_batch_id);
      v_created := v_created+1;
    ELSE RAISE EXCEPTION 'unknown action: %', v_action; END IF;
  END LOOP;
  RETURN jsonb_build_object('batch_id', v_batch_id, 'created', v_created, 'updated', v_updated);
END; $$;
REVOKE ALL ON FUNCTION public.commit_paste_stock_in(text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.commit_paste_stock_in(text, text, text, jsonb) TO authenticated;

-- (3) commit_sheet_import：parts_inventory の許可リストから external_code を外す
CREATE OR REPLACE FUNCTION public.commit_sheet_import(p_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid(); v_rec jsonb; v_table text; v_id uuid; v_set jsonb; v_exp jsonb;
  v_part public.parts_inventory%ROWTYPE; v_var public.parts_inventory_variants%ROWTYPE; v_menu public.work_menu_items%ROWTYPE;
  v_new_id uuid; v_part_id uuid; v_order integer; v_updated integer := 0; v_created integer := 0; v_tags text[]; v_gcount integer;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN RAISE EXCEPTION 'invalid payload'; END IF;
  FOR v_rec IN SELECT jsonb_array_elements(coalesce(p_payload->'updates','[]'::jsonb)) LOOP
    v_table := v_rec->>'table'; v_id := NULLIF(v_rec->>'id','')::uuid;
    v_set := coalesce(v_rec->'set','{}'::jsonb); v_exp := coalesce(v_rec->'expected','{}'::jsonb);
    IF v_id IS NULL THEN RAISE EXCEPTION 'id required for update'; END IF;
    IF v_table='parts_inventory' THEN
      SELECT * INTO v_part FROM public.parts_inventory WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'STALE: parts_inventory % (見つからない/削除済み)', v_id; END IF;
      IF v_exp ? 'name'          AND v_part.name          IS DISTINCT FROM (v_exp->>'name')                       THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'display_name'  AND v_part.display_name  IS DISTINCT FROM (v_exp->>'display_name')               THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
      IF v_exp ? 'dimension'     AND v_part.dimension     IS DISTINCT FROM (v_exp->>'dimension')                  THEN RAISE EXCEPTION 'STALE: parts_inventory %', v_id; END IF;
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
        display_name   = CASE WHEN v_set ? 'display_name'   THEN v_set->>'display_name'                  ELSE display_name END,
        dimension      = CASE WHEN v_set ? 'dimension'      THEN v_set->>'dimension'                     ELSE dimension END,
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
    ELSIF v_table='parts_inventory_variants' THEN
      SELECT * INTO v_var FROM public.parts_inventory_variants WHERE id=v_id AND user_id=v_uid AND deleted_at IS NULL FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'STALE: variant % (見つからない/削除済み)', v_id; END IF;
      IF v_exp ? 'part_number' AND v_var.part_number IS DISTINCT FROM (v_exp->>'part_number')              THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'list_price'  AND v_var.list_price  IS DISTINCT FROM (v_exp->>'list_price')::numeric       THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'markup_rate' AND v_var.markup_rate IS DISTINCT FROM (v_exp->>'markup_rate')::numeric      THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'maker'       AND v_var.maker       IS DISTINCT FROM (v_exp->>'maker')                     THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'note'        AND v_var.note        IS DISTINCT FROM (v_exp->>'note')                      THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      IF v_exp ? 'vehicle_tags' AND jsonb_typeof(v_exp->'vehicle_tags')='array'
         AND v_var.vehicle_tags IS DISTINCT FROM ARRAY(SELECT jsonb_array_elements_text(v_exp->'vehicle_tags')) THEN RAISE EXCEPTION 'STALE: variant %', v_id; END IF;
      UPDATE public.parts_inventory_variants SET
        part_number = CASE WHEN v_set ? 'part_number' THEN v_set->>'part_number'            ELSE part_number END,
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
    ELSIF v_table='work_menu_items' THEN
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
    SELECT coalesce(max(display_order)+1,0) INTO v_order FROM public.parts_inventory WHERE user_id=v_uid;
    INSERT INTO public.parts_inventory
      (user_id, name, display_name, dimension, cost_price, category_id, track_stock, reorder_point, supplier, unit, show_in_detail, memo, display_order)
    VALUES (v_uid, v_set->>'name', v_set->>'display_name', v_set->>'dimension',
      coalesce((v_set->>'cost_price')::numeric,0), NULLIF(v_set->>'category_id','')::uuid,
      coalesce((v_set->>'track_stock')::boolean,false), coalesce((v_set->>'reorder_point')::numeric,0),
      v_set->>'supplier', v_set->>'unit', coalesce((v_set->>'show_in_detail')::boolean,true), v_set->>'memo', v_order)
    RETURNING id INTO v_new_id;
    v_set := coalesce(v_rec->'variant','{}'::jsonb);
    IF jsonb_typeof(v_set->'vehicle_tags')='array' THEN v_tags := ARRAY(SELECT jsonb_array_elements_text(v_set->'vehicle_tags')); ELSE v_tags := '{}'::text[]; END IF;
    INSERT INTO public.parts_inventory_variants (user_id, part_id, part_number, list_price, markup_rate, vehicle_tags, maker, note, display_order)
    VALUES (v_uid, v_new_id, v_set->>'part_number', (v_set->>'list_price')::numeric, (v_set->>'markup_rate')::numeric, v_tags, v_set->>'maker', v_set->>'note', 0);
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
    INSERT INTO public.parts_inventory_variants (user_id, part_id, part_number, list_price, markup_rate, vehicle_tags, maker, note, display_order)
    VALUES (v_uid, v_part_id, v_set->>'part_number', (v_set->>'list_price')::numeric, (v_set->>'markup_rate')::numeric, v_tags, v_set->>'maker', v_set->>'note', v_order);
    SELECT count(*) INTO v_gcount FROM public.parts_inventory_variants WHERE part_id=v_part_id AND user_id=v_uid AND deleted_at IS NULL AND cardinality(vehicle_tags)=0;
    IF v_gcount > 1 THEN RAISE EXCEPTION '汎用売り方（車種空）は1部品に1つまでです: part %', v_part_id; END IF;
    v_created := v_created + 1;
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

  RETURN jsonb_build_object('updated', v_updated, 'created', v_created);
END; $$;
REVOKE ALL ON FUNCTION public.commit_sheet_import(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.commit_sheet_import(jsonb) TO authenticated;

-- 台帳登録
INSERT INTO supabase_migrations.schema_migrations (version, name)
VALUES ('20261130000000', 'parts_master_v2_stage3') ON CONFLICT (version) DO NOTHING;

COMMIT;


-- ---------------------------------------------------------------------------
-- 【3】事後確認 SELECT
--   期待: unmigrated=0 / dup_generic=0 / paste_ok=true / sheet_ok=true / ledger_logged=true
-- ---------------------------------------------------------------------------
SELECT
  (SELECT count(*) FROM parts_inventory p
     WHERE p.user_id='ef2412c7-7f41-4892-9cf1-f9549b057528' AND p.deleted_at IS NULL
       AND p.external_code IS NOT NULL AND btrim(p.external_code)<>''
       AND NOT EXISTS (SELECT 1 FROM parts_inventory_variants v WHERE v.part_id=p.id AND v.deleted_at IS NULL
           AND lower(btrim(normalize(coalesce(v.part_number,''),NFKC)))=lower(btrim(normalize(p.external_code,NFKC))))
       AND position('仕入れ品番（旧）: '||p.external_code IN coalesce(p.memo,''))=0) AS unmigrated,
  (SELECT count(*) FROM (SELECT v.part_id FROM parts_inventory_variants v JOIN parts_inventory p ON p.id=v.part_id
      WHERE p.user_id='ef2412c7-7f41-4892-9cf1-f9549b057528' AND p.deleted_at IS NULL AND v.deleted_at IS NULL AND cardinality(v.vehicle_tags)=0
      GROUP BY v.part_id HAVING count(*)>1) q) AS dup_generic,
  (SELECT count(*)=0 FROM parts_inventory
     WHERE user_id='ef2412c7-7f41-4892-9cf1-f9549b057528' AND deleted_at IS NULL
       AND (display_name IS NULL OR btrim(display_name)='')) AS display_name_ok,
  to_regprocedure('public.commit_paste_stock_in(text,text,text,jsonb)') IS NOT NULL AS paste_ok,
  to_regprocedure('public.commit_sheet_import(jsonb)') IS NOT NULL AS sheet_ok,
  EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version='20261130000000') AS ledger_logged;
