"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState, useTransition, type ReactNode } from "react";
import { commitSheetImport } from "../sheet-import-actions";
import type {
  CommitImportResult,
  ImportPlan,
  ImportSelection,
  UpdateItem,
} from "@/lib/google/sheet-import-types";

// 取り込み確認画面。「手を動かす順」でグループ表示する:
//   ①要確認 → 新しいカテゴリ → 新規部品 → 仕入れ品番の追加・付け替え → 削除 → 棚卸・入庫 →
//   社内品番の変更 → 変更あり → 変更なし → 取り込まない。（並び順は自動＝取り込みでは扱わない）
// ①が未解決の間は確定ボタンを押せない。確定するまで DB には一切書き込まない。

type AmbChoice = { action: "new_part" | "attach" | "skip" | ""; partId: string };

export default function ImportConfirm({ plan }: { plan: ImportPlan }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<CommitImportResult | null>(null);

  const [conflictChoice, setConflictChoice] = useState<Record<string, "sheet" | "app">>({});
  const mkInclude = (keys: string[]) => Object.fromEntries(keys.map((k) => [k, true]));
  const [reflectInclude, setReflectInclude] = useState<Record<string, boolean>>(() =>
    mkInclude(plan.reflectUpdates.map((u) => u.key)),
  );
  const [newPartInclude, setNewPartInclude] = useState<Record<string, boolean>>(() =>
    mkInclude(plan.newParts.map((n) => n.key)),
  );
  const [newVarInclude, setNewVarInclude] = useState<Record<string, boolean>>(() =>
    mkInclude(plan.newVariants.map((n) => n.key)),
  );
  const [reparentInclude, setReparentInclude] = useState<Record<string, boolean>>(() =>
    mkInclude(plan.reparents.map((r) => r.key)),
  );
  const [splitInclude, setSplitInclude] = useState<Record<string, boolean>>(() =>
    mkInclude(plan.splits.map((s) => s.key)),
  );
  const [renameInclude, setRenameInclude] = useState<Record<string, boolean>>(() =>
    mkInclude(plan.renames.map((r) => r.key)),
  );
  const [deletionInclude, setDeletionInclude] = useState<Record<string, boolean>>(() =>
    mkInclude(plan.deletions.map((d) => d.key)),
  );
  const [stocktakeInclude, setStocktakeInclude] = useState<Record<string, boolean>>(() =>
    mkInclude(plan.stocktakes.map((s) => s.key)),
  );
  const [stockinInclude, setStockinInclude] = useState<Record<string, boolean>>(() =>
    mkInclude(plan.stockins.map((s) => s.key)),
  );
  const [newMenuInclude, setNewMenuInclude] = useState<Record<string, boolean>>(() =>
    mkInclude(plan.newMenus.map((n) => n.key)),
  );
  const [ambChoice, setAmbChoice] = useState<Record<string, AmbChoice>>(() =>
    Object.fromEntries(plan.ambiguous.map((a) => [a.key, { action: "", partId: "" }])),
  );

  // 社内品番でつながった組（入れ替え・循環・空いた番号の利用）はまとめて ON/OFF する。
  //   片方だけ反映すると反映後に番号が重複して取り込み全体が失敗するため。
  const groupKeys = useMemo(() => {
    const m = new Map<string, string[]>();
    const add = (g: string | undefined, k: string) => {
      if (g) (m.get(g) ?? m.set(g, []).get(g)!).push(k);
    };
    for (const r of plan.renames) add(r.codeGroup, r.key);
    for (const sp of plan.splits) add(sp.codeGroup, sp.key);
    for (const n of plan.newParts) add(n.codeGroup, n.key);
    for (const d of plan.deletions) add(d.codeGroup, d.key);
    return m;
  }, [plan]);
  function toggle(
    setter: (fn: (s: Record<string, boolean>) => Record<string, boolean>) => void,
    key: string,
    group: string | undefined,
    v: boolean,
  ) {
    if (!group) {
      setter((s) => ({ ...s, [key]: v }));
      return;
    }
    const keys = groupKeys.get(group) ?? [key];
    const apply = (s: Record<string, boolean>) => {
      const next = { ...s };
      for (const k of keys) if (k in next) next[k] = v;
      return next;
    };
    setRenameInclude(apply);
    setSplitInclude(apply);
    setNewPartInclude(apply);
    setDeletionInclude(apply);
  }
  const groupNote = "社内品番の入れ替え・循環でつながっているため、まとめて反映します（片方だけは選べません）。";

  const blocked = useMemo(() => {
    if (plan.errors.length > 0) return true;
    if (plan.conflicts.some((c) => !conflictChoice[c.key])) return true;
    if (
      plan.ambiguous.some((a) => {
        const c = ambChoice[a.key];
        if (!c || !c.action) return true;
        if (c.action === "attach" && !c.partId) return true;
        return false;
      })
    )
      return true;
    return false;
  }, [plan, conflictChoice, ambChoice]);

  function buildSelection(): ImportSelection {
    const updates: ImportSelection["updates"] = [];
    const newParts: ImportSelection["newParts"] = [];
    const newVariants: ImportSelection["newVariants"] = [];

    for (const u of plan.reflectUpdates) {
      if (reflectInclude[u.key]) updates.push({ entity: u.entity, targetId: u.targetId, set: u.set, expected: u.expected });
    }
    for (const u of plan.conflicts) {
      if (conflictChoice[u.key] === "sheet") updates.push({ entity: u.entity, targetId: u.targetId, set: u.set, expected: u.expected });
    }
    for (const n of plan.newParts) {
      if (newPartInclude[n.key] && n.part) {
        const variants = n.variants ?? (n.variant ? [n.variant] : []);
        newParts.push({ part: n.part, variants, internalCode: n.internalCode ?? null, categoryPath: n.categoryPath });
      }
    }
    for (const n of plan.newVariants) {
      if (newVarInclude[n.key] && n.attachPartId && n.variant) newVariants.push({ partId: n.attachPartId, variant: n.variant });
    }
    for (const a of plan.ambiguous) {
      const c = ambChoice[a.key];
      if (!c) continue;
      if (c.action === "new_part" && a.part && a.variant) newParts.push({ part: a.part, variants: [a.variant], internalCode: null, categoryPath: a.categoryPath });
      else if (c.action === "attach" && c.partId && a.variant) newVariants.push({ partId: c.partId, variant: a.variant });
    }
    const newMenus: ImportSelection["newMenus"] = [];
    for (const n of plan.newMenus) {
      if (newMenuInclude[n.key] && n.menu) newMenus.push({ menu: n.menu });
    }

    return {
      updates,
      newCategories: plan.newCategories, // 新カテゴリは前提なので常に作成する
      newParts,
      newVariants,
      reparents: plan.reparents.filter((r) => reparentInclude[r.key]),
      splits: plan.splits.filter((s) => splitInclude[s.key]),
      renames: plan.renames.filter((r) => renameInclude[r.key]),
      deletions: plan.deletions.filter((d) => deletionInclude[d.key]),
      stocktakes: plan.stocktakes.filter((s) => stocktakeInclude[s.key]),
      stockins: plan.stockins.filter((s) => stockinInclude[s.key]),
      newMenus,
    };
  }

  function onCommit() {
    setResult(null);
    const selection = buildSelection();
    startTransition(async () => {
      let res: CommitImportResult;
      try {
        res = await commitSheetImport(selection);
      } catch {
        setResult({ ok: false, code: "error", message: "取り込みに失敗しました。時間をおいて再度お試しください。" });
        return;
      }
      setResult(res);
      if (res.ok) router.refresh();
    });
  }

  const addVariantCount = plan.newVariants.length + plan.reparents.length + plan.splits.length;
  const stockCount = plan.stocktakes.length + plan.stockins.length;

  if (result?.ok) {
    return (
      <>
        <Pagehead />
        <div className="px-4 sm:px-8 pt-4 max-w-2xl">
          <p className="text-green-700">
            取り込みました（更新 {result.updated} 件 / 追加 {result.created} 件）。スプレッドシートも最新化しました。
          </p>
          <div className="mt-3 flex gap-2">
            <Link href="/dashboard/parts-inventory" className="wos-btn wos-btn-sm">
              部品在庫へ戻る
            </Link>
            <a href={plan.url} target="_blank" rel="noopener noreferrer" className="wos-btn-ghost wos-btn-sm">
              スプレッドシートを開く ↗
            </a>
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <Pagehead />
      <div className="px-4 sm:px-8 pt-4 pb-10 max-w-3xl space-y-5">
        {plan.multiple && (
          <p className="wos-alert warn">
            目印付きの金額表が複数見つかりました。最終更新が新しいものを読み込んでいます。
          </p>
        )}

        {/* ① 要確認 */}
        {(plan.errors.length > 0 || plan.conflicts.length > 0 || plan.ambiguous.length > 0) && (
          <Section title="① 要確認" count={plan.errors.length + plan.conflicts.length + plan.ambiguous.length} tone="warn">
            {plan.errors.map((e, i) => (
              <div key={`err${i}`} className="wos-alert warn">
                <strong>{e.title}</strong>: {e.message}
              </div>
            ))}
            {plan.conflicts.map((c) => (
              <div key={c.key} className="rounded border border-[var(--color-line)] p-3">
                <div className="font-medium">{c.title}</div>
                <FieldList item={c} />
                <div className="mt-2 flex gap-4 text-sm">
                  <label className="flex items-center gap-1">
                    <input type="radio" name={c.key} checked={conflictChoice[c.key] === "sheet"} onChange={() => setConflictChoice((s) => ({ ...s, [c.key]: "sheet" }))} />
                    シートの値で上書き
                  </label>
                  <label className="flex items-center gap-1">
                    <input type="radio" name={c.key} checked={conflictChoice[c.key] === "app"} onChange={() => setConflictChoice((s) => ({ ...s, [c.key]: "app" }))} />
                    アプリの値を残す（取り込まない）
                  </label>
                </div>
              </div>
            ))}
            {plan.ambiguous.map((a) => (
              <div key={a.key} className="rounded border border-[var(--color-line)] p-3">
                <div className="font-medium">{a.title}</div>
                <div className="wos-gloss">{a.summary}</div>
                <div className="mt-2 space-y-1 text-sm">
                  <label className="flex items-center gap-1">
                    <input type="radio" name={a.key} checked={ambChoice[a.key]?.action === "new_part"} onChange={() => setAmbChoice((s) => ({ ...s, [a.key]: { action: "new_part", partId: "" } }))} />
                    新規部品として登録
                  </label>
                  <label className="flex items-center gap-1">
                    <input type="radio" name={a.key} checked={ambChoice[a.key]?.action === "attach"} onChange={() => setAmbChoice((s) => ({ ...s, [a.key]: { action: "attach", partId: a.candidates[0]?.partId ?? "" } }))} />
                    既存部品に売り方として追加:
                    <select className="wos-input ml-1" disabled={ambChoice[a.key]?.action !== "attach"} value={ambChoice[a.key]?.partId ?? ""} onChange={(e) => setAmbChoice((s) => ({ ...s, [a.key]: { action: "attach", partId: e.target.value } }))}>
                      <option value="">選択…</option>
                      {a.candidates.map((cand) => (
                        <option key={cand.partId} value={cand.partId}>
                          {cand.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex items-center gap-1">
                    <input type="radio" name={a.key} checked={ambChoice[a.key]?.action === "skip"} onChange={() => setAmbChoice((s) => ({ ...s, [a.key]: { action: "skip", partId: "" } }))} />
                    取り込まない
                  </label>
                </div>
              </div>
            ))}
          </Section>
        )}

        {/* 新しいカテゴリ */}
        {plan.newCategories.length > 0 && (
          <Section title="② 新しいカテゴリ" count={plan.newCategories.length}>
            {plan.newCategories.map((c) => (
              <div key={c.key} className="rounded border border-[var(--color-line)] p-3">
                <div className="font-medium">{c.path.join(" › ")}</div>
                {c.warning && <div className="text-[var(--color-warn)] text-sm">⚠ {c.warning}</div>}
              </div>
            ))}
            <p className="wos-gloss">これらのカテゴリを作ってから部品に付けます（記号はアプリで付けてください）。</p>
          </Section>
        )}

        {/* 新規部品 */}
        {plan.newParts.length > 0 && (
          <Section title="③ 新規部品" count={plan.newParts.length}>
            {plan.newParts.map((n) => (
              <ToggleRow key={n.key} checked={newPartInclude[n.key]} onChange={(v) => toggle(setNewPartInclude, n.key, n.codeGroup, v)} title={n.title} summary={n.summary} warning={n.warning} note={n.codeGroup ? groupNote : undefined} />
            ))}
          </Section>
        )}

        {/* 仕入れ品番の追加・付け替え */}
        {addVariantCount > 0 && (
          <Section title="④ 仕入れ品番の追加・付け替え" count={addVariantCount}>
            {plan.newVariants.map((n) => (
              <ToggleRow key={n.key} checked={newVarInclude[n.key]} onChange={(v) => setNewVarInclude((s) => ({ ...s, [n.key]: v }))} title={n.title} summary={n.summary} />
            ))}
            {plan.reparents.map((r) => (
              <ToggleRow key={r.key} checked={reparentInclude[r.key]} onChange={(v) => setReparentInclude((s) => ({ ...s, [r.key]: v }))} title={r.title} summary="仕入れ品番（売り方）を別の部品へ付け替えます。" />
            ))}
            {plan.splits.map((s) => (
              <ToggleRow key={s.key} checked={splitInclude[s.key]} onChange={(v) => toggle(setSplitInclude, s.key, s.codeGroup, v)} title={s.title} summary={`売り方 ${s.moves.length} 件を新しい部品に切り出します。`} note={s.codeGroup ? groupNote : undefined} />
            ))}
          </Section>
        )}

        {/* 削除 */}
        {plan.deletions.length > 0 && (
          <Section title="⑤ 削除" count={plan.deletions.length} tone="warn">
            {plan.deletions.map((d) => (
              <ToggleRow key={d.key} checked={deletionInclude[d.key]} onChange={(v) => toggle(setDeletionInclude, d.key, d.codeGroup, v)} title={d.title} summary="アプリの削除（非表示化）と同じです。あとから復元できます。" warning={d.warning} note={d.codeGroup ? groupNote : undefined} />
            ))}
          </Section>
        )}

        {/* 棚卸・入庫 */}
        {stockCount > 0 && (
          <Section title="⑥ 棚卸・入庫" count={stockCount}>
            {plan.stocktakes.map((s) => (
              <ToggleRow key={s.key} checked={stocktakeInclude[s.key]} onChange={(v) => setStocktakeInclude((st) => ({ ...st, [s.key]: v }))} title={s.title} summary={`在庫 ${s.fromQty} → ${s.toQty}（棚卸）`} />
            ))}
            {plan.stockins.map((s) => (
              <ToggleRow key={s.key} checked={stockinInclude[s.key]} onChange={(v) => setStockinInclude((st) => ({ ...st, [s.key]: v }))} title={s.title} summary={`在庫 ${s.fromQty} → ${s.fromQty + s.addQty}（入庫+${s.addQty}${s.unitCost != null ? ` / 単価 ¥${s.unitCost.toLocaleString("ja-JP")}` : ""}）`} />
            ))}
          </Section>
        )}

        {/* 社内品番の変更 */}
        {plan.renames.length > 0 && (
          <Section title="⑦ 社内品番の変更" count={plan.renames.length}>
            {plan.renames.map((r) => (
              <ToggleRow key={r.key} checked={renameInclude[r.key]} onChange={(v) => toggle(setRenameInclude, r.key, r.codeGroup, v)} title={r.title} summary="この部品の社内品番を変えます（売り方はそのまま）。" note={r.codeGroup ? groupNote : undefined} />
            ))}
          </Section>
        )}

        {/* 変更あり */}
        {plan.reflectUpdates.length > 0 && (
          <Section title="⑧ 変更あり" count={plan.reflectUpdates.length}>
            {plan.reflectUpdates.map((u) => (
              <div key={u.key} className="rounded border border-[var(--color-line)] p-3">
                <label className="flex items-start gap-2">
                  <input type="checkbox" className="mt-1" checked={!!reflectInclude[u.key]} onChange={(e) => setReflectInclude((s) => ({ ...s, [u.key]: e.target.checked }))} />
                  <span className="flex-1">
                    <span className="font-medium">{u.title}</span>
                    <FieldList item={u} />
                  </span>
                </label>
              </div>
            ))}
          </Section>
        )}

        {/* 新規メニュー */}
        {plan.newMenus.length > 0 && (
          <Section title="⑨ 新規メニュー" count={plan.newMenus.length}>
            {plan.newMenus.map((n) => (
              <ToggleRow key={n.key} checked={newMenuInclude[n.key]} onChange={(v) => setNewMenuInclude((s) => ({ ...s, [n.key]: v }))} title={n.title} summary={n.summary} />
            ))}
          </Section>
        )}

        {/* 変更なし */}
        {plan.unchangedCount > 0 && <div className="wos-gloss">変更なし: {plan.unchangedCount} 件</div>}

        {/* 取り込まない */}
        {plan.removed.length > 0 && (
          <div className="wos-gloss">
            取り込まない（シートから消えた／アプリで削除済み ＝ 行を消しても削除されません・削除は「削除」列で）: {plan.removed.length} 件
            <ul className="mt-1 list-disc pl-5">
              {plan.removed.slice(0, 20).map((r, i) => (
                <li key={i}>{r.title}</li>
              ))}
              {plan.removed.length > 20 && <li>ほか {plan.removed.length - 20} 件</li>}
            </ul>
          </div>
        )}

        {result && !result.ok && <p className="wos-alert warn">{result.message}</p>}

        <div className="flex items-center gap-3 border-t border-[var(--color-line)] pt-4">
          <button type="button" onClick={onCommit} disabled={pending || blocked} className="wos-btn wos-btn-sm">
            {pending ? "取り込み中…" : "この内容で取り込む"}
          </button>
          <Link href="/dashboard/parts-inventory" className="wos-btn-ghost wos-btn-sm">
            やめる
          </Link>
          {blocked && <span className="text-xs text-[var(--color-warn)]">「① 要確認」を解決すると取り込めます。</span>}
        </div>
      </div>
    </>
  );
}

function Pagehead() {
  return (
    <div className="wos-pagehead">
      <div className="min-w-0 flex-1">
        <div className="wos-crumbs">工房 ／ 部品在庫 ／ シートから反映</div>
        <h1>シートから反映</h1>
        <div className="wos-gloss">スプレッドシートで編集した内容をアプリに取り込みます。確定するまで保存されません。</div>
      </div>
    </div>
  );
}

function Section({ title, count, tone, children }: { title: string; count: number; tone?: "warn"; children: ReactNode }) {
  return (
    <div>
      <div className="mb-2 flex items-center gap-2">
        <span className={`font-medium ${tone === "warn" ? "text-[var(--color-warn)]" : ""}`}>{title}</span>
        <span className="rounded-full border border-[var(--color-line)] px-2 text-xs">{count}</span>
      </div>
      <div className="space-y-2">{children}</div>
    </div>
  );
}

function FieldList({ item }: { item: UpdateItem }) {
  return (
    <ul className="mt-1 text-sm text-[var(--color-ink-mid)]">
      {item.fields.map((f, i) => (
        <li key={i} className={f.conflict ? "text-[var(--color-warn)]" : undefined}>
          {f.label}: {f.fromText} → {f.toText}
        </li>
      ))}
    </ul>
  );
}

function ToggleRow({ checked, onChange, title, summary, warning, note }: { checked: boolean; onChange: (v: boolean) => void; title: string; summary: string; warning?: string; note?: string }) {
  return (
    <label className="flex items-start gap-2 rounded border border-[var(--color-line)] p-3">
      <input type="checkbox" className="mt-1" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="flex-1">
        <span className="font-medium">{title}</span>
        <span className="block wos-gloss">{summary}</span>
        {warning && <span className="block text-[var(--color-warn)]">⚠ {warning}</span>}
        {note && <span className="block text-xs text-[var(--color-ink-mid)]">🔗 {note}</span>}
      </span>
    </label>
  );
}
