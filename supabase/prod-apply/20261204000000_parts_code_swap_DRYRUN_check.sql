-- ============================================================
-- 社内品番の入れ替え DRY RUN の後片付け確認（読み取りのみ）。
--   20261204000000_parts_code_swap_DRYRUN.sql は RAISE EXCEPTION で必ず全取り消しになるため、
--   「ZZテスト」始まりのデータ・ZZT1-ZZT2 のカウンタは1件も残らない。下の4つがすべて 0 なら OK。
--   swap_fn は DRYRUN 直後（本番適用前）=0、本番適用（PROD.sql）後=1 が期待値。
-- ============================================================
SELECT
  (SELECT count(*) FROM public.part_categories          WHERE name LIKE 'ZZテスト%')   AS cats_left,
  (SELECT count(*) FROM public.parts_inventory          WHERE name LIKE 'ZZテスト%')   AS parts_left,
  (SELECT count(*) FROM public.parts_inventory_variants WHERE part_number LIKE 'ZZ-%') AS variants_left,
  (SELECT count(*) FROM public.parts_code_counters      WHERE prefix = 'ZZT1-ZZT2')    AS zz_counters_left,
  (SELECT count(*) FROM pg_proc WHERE proname = 'app_swap_part_codes')                 AS swap_fn;
