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

// 取り込み確認画面。貼り付け入庫と同じ「手を動かす順」でグループ表示する:
//   ①要確認（入力エラー・衝突・新規の行き先）→②新規部品→③売り方追加→④新規メニュー→
//   ⑤変更あり→⑥変更なし（件数のみ）→⑦取り込まない（件数のみ）。
// ①が未解決の間は確定ボタンを押せない。確定するまで DB には一切書き込まない。

type AmbChoice = { action: "new_part" | "attach" | "skip" | ""; partId: string };

export default function ImportConfirm({ plan }: { plan: ImportPlan }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<CommitImportResult | null>(null);

  // 解決状態。
  const [conflictChoice, setConflictChoice] = useState<Record<string, "sheet" | "app">>({});
  const [reflectInclude, setReflectInclude] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(plan.reflectUpdates.map((u) => [u.key, true])),
  );
  const [newPartInclude, setNewPartInclude] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(plan.newParts.map((n) => [n.key, true])),
  );
  const [newVarInclude, setNewVarInclude] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(plan.newVariants.map((n) => [n.key, true])),
  );
  const [newMenuInclude, setNewMenuInclude] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(plan.newMenus.map((n) => [n.key, true])),
  );
  const [ambChoice, setAmbChoice] = useState<Record<string, AmbChoice>>(() =>
    Object.fromEntries(plan.ambiguous.map((a) => [a.key, { action: "", partId: "" }])),
  );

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
    const newMenus: ImportSelection["newMenus"] = [];

    for (const u of plan.reflectUpdates) {
      if (reflectInclude[u.key]) {
        updates.push({ entity: u.entity, targetId: u.targetId, set: u.set, expected: u.expected });
      }
    }
    for (const u of plan.conflicts) {
      if (conflictChoice[u.key] === "sheet") {
        updates.push({ entity: u.entity, targetId: u.targetId, set: u.set, expected: u.expected });
      }
    }
    for (const n of plan.newParts) {
      if (newPartInclude[n.key] && n.part && n.variant) newParts.push({ part: n.part, variant: n.variant });
    }
    for (const n of plan.newVariants) {
      if (newVarInclude[n.key] && n.attachPartId && n.variant) {
        newVariants.push({ partId: n.attachPartId, variant: n.variant });
      }
    }
    for (const n of plan.newMenus) {
      if (newMenuInclude[n.key] && n.menu) newMenus.push({ menu: n.menu });
    }
    for (const a of plan.ambiguous) {
      const c = ambChoice[a.key];
      if (!c) continue;
      if (c.action === "new_part" && a.part && a.variant) newParts.push({ part: a.part, variant: a.variant });
      else if (c.action === "attach" && c.partId && a.variant) newVariants.push({ partId: c.partId, variant: a.variant });
    }
    return { updates, newParts, newVariants, newMenus };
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

  const totalSelectable =
    plan.reflectUpdates.length +
    plan.conflicts.length +
    plan.newParts.length +
    plan.newVariants.length +
    plan.newMenus.length +
    plan.ambiguous.length;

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

        {totalSelectable === 0 && plan.removed.length === 0 && (
          <p className="wos-gloss">シートに取り込める変更はありませんでした。</p>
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
                    <input
                      type="radio"
                      name={c.key}
                      checked={conflictChoice[c.key] === "sheet"}
                      onChange={() => setConflictChoice((s) => ({ ...s, [c.key]: "sheet" }))}
                    />
                    シートの値で上書き
                  </label>
                  <label className="flex items-center gap-1">
                    <input
                      type="radio"
                      name={c.key}
                      checked={conflictChoice[c.key] === "app"}
                      onChange={() => setConflictChoice((s) => ({ ...s, [c.key]: "app" }))}
                    />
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
                    <input
                      type="radio"
                      name={a.key}
                      checked={ambChoice[a.key]?.action === "new_part"}
                      onChange={() => setAmbChoice((s) => ({ ...s, [a.key]: { action: "new_part", partId: "" } }))}
                    />
                    新規部品として登録
                  </label>
                  <label className="flex items-center gap-1">
                    <input
                      type="radio"
                      name={a.key}
                      checked={ambChoice[a.key]?.action === "attach"}
                      onChange={() =>
                        setAmbChoice((s) => ({ ...s, [a.key]: { action: "attach", partId: a.candidates[0]?.partId ?? "" } }))
                      }
                    />
                    既存部品に売り方として追加:
                    <select
                      className="wos-input ml-1"
                      disabled={ambChoice[a.key]?.action !== "attach"}
                      value={ambChoice[a.key]?.partId ?? ""}
                      onChange={(e) => setAmbChoice((s) => ({ ...s, [a.key]: { action: "attach", partId: e.target.value } }))}
                    >
                      <option value="">選択…</option>
                      {a.candidates.map((cand) => (
                        <option key={cand.partId} value={cand.partId}>
                          {cand.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex items-center gap-1">
                    <input
                      type="radio"
                      name={a.key}
                      checked={ambChoice[a.key]?.action === "skip"}
                      onChange={() => setAmbChoice((s) => ({ ...s, [a.key]: { action: "skip", partId: "" } }))}
                    />
                    取り込まない
                  </label>
                </div>
              </div>
            ))}
          </Section>
        )}

        {/* ② 新規部品 */}
        {plan.newParts.length > 0 && (
          <Section title="② 新規部品" count={plan.newParts.length}>
            {plan.newParts.map((n) => (
              <ToggleRow
                key={n.key}
                checked={newPartInclude[n.key]}
                onChange={(v) => setNewPartInclude((s) => ({ ...s, [n.key]: v }))}
                title={n.title}
                summary={n.summary}
                warning={n.warning}
              />
            ))}
          </Section>
        )}

        {/* ③ 売り方追加 */}
        {plan.newVariants.length > 0 && (
          <Section title="③ 売り方追加" count={plan.newVariants.length}>
            {plan.newVariants.map((n) => (
              <ToggleRow
                key={n.key}
                checked={newVarInclude[n.key]}
                onChange={(v) => setNewVarInclude((s) => ({ ...s, [n.key]: v }))}
                title={n.title}
                summary={n.summary}
              />
            ))}
          </Section>
        )}

        {/* ④ 新規メニュー */}
        {plan.newMenus.length > 0 && (
          <Section title="④ 新規メニュー" count={plan.newMenus.length}>
            {plan.newMenus.map((n) => (
              <ToggleRow
                key={n.key}
                checked={newMenuInclude[n.key]}
                onChange={(v) => setNewMenuInclude((s) => ({ ...s, [n.key]: v }))}
                title={n.title}
                summary={n.summary}
              />
            ))}
          </Section>
        )}

        {/* ⑤ 変更あり */}
        {plan.reflectUpdates.length > 0 && (
          <Section title="⑤ 変更あり" count={plan.reflectUpdates.length}>
            {plan.reflectUpdates.map((u) => (
              <div key={u.key} className="rounded border border-[var(--color-line)] p-3">
                <label className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={!!reflectInclude[u.key]}
                    onChange={(e) => setReflectInclude((s) => ({ ...s, [u.key]: e.target.checked }))}
                  />
                  <span className="flex-1">
                    <span className="font-medium">{u.title}</span>
                    <FieldList item={u} />
                  </span>
                </label>
              </div>
            ))}
          </Section>
        )}

        {/* ⑥ 変更なし */}
        {plan.unchangedCount > 0 && (
          <div className="wos-gloss">⑥ 変更なし: {plan.unchangedCount} 件</div>
        )}

        {/* ⑦ 取り込まない（シートから消えた／アプリで削除済み） */}
        {plan.removed.length > 0 && (
          <div className="wos-gloss">
            ⑦ 取り込まない（シートから消えた／アプリで削除済み ＝ 削除はアプリで行ってください）: {plan.removed.length} 件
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

function Section({
  title,
  count,
  tone,
  children,
}: {
  title: string;
  count: number;
  tone?: "warn";
  children: ReactNode;
}) {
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

function ToggleRow({
  checked,
  onChange,
  title,
  summary,
  warning,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  title: string;
  summary: string;
  warning?: string;
}) {
  return (
    <label className="flex items-start gap-2 rounded border border-[var(--color-line)] p-3">
      <input type="checkbox" className="mt-1" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="flex-1">
        <span className="font-medium">{title}</span>
        <span className="block wos-gloss">{summary}</span>
        {warning && <span className="block text-[var(--color-warn)]">⚠ {warning}</span>}
      </span>
    </label>
  );
}
