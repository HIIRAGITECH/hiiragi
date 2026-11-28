"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import {
  exportInventorySheet,
  refreshPriceSheet,
  type InventoryResult,
  type RefreshResult,
} from "./sheet-export-actions";

// 金額表/部品マスターの Google スプレッドシート連携ボタン。
// 部品在庫一覧と設定画面の両方から使う共有クライアントコンポーネント。
//  ・スプレッドシートを最新にする（アプリ→シート）
//  ・シートから反映（シート→アプリ・確認画面へ）
//  ・決算在庫を書き出す（基準日）
// Google 未連携のときはボタンを出さず、設定への案内リンクを出す。

function todayLocal(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

type Msg =
  | { kind: "success"; text: string; url: string; note?: string }
  | { kind: "guard"; count: number } // 未反映の変更があり上書きガード中
  | { kind: "error"; text: string }
  | null;

export default function PriceSheetExport({
  googleConnected,
}: {
  googleConnected: boolean;
}) {
  const [pending, startTransition] = useTransition();
  const [running, setRunning] = useState<"refresh" | "inventory" | null>(null);
  const [baseDate, setBaseDate] = useState<string>(todayLocal());
  const [msg, setMsg] = useState<Msg>(null);

  if (!googleConnected) {
    return (
      <div className="rounded-lg border border-[var(--color-line)] bg-white p-4">
        <div className="font-medium mb-1">金額表（Googleスプレッドシート）</div>
        <p className="wos-gloss">
          金額表・部品マスターをスプレッドシートに書き出す／取り込むには、先に Google ドライブ連携が必要です。
        </p>
        <Link href="/dashboard/settings" className="mt-2 inline-block wos-btn-ghost wos-btn-sm">
          設定で Google 連携する →
        </Link>
      </div>
    );
  }

  function onRefresh(force: boolean) {
    setMsg(null);
    setRunning("refresh");
    startTransition(async () => {
      let res: RefreshResult;
      try {
        res = await refreshPriceSheet(force);
      } catch {
        setRunning(null);
        setMsg({ kind: "error", text: "書き出しに失敗しました。時間をおいて再度お試しください。" });
        return;
      }
      setRunning(null);
      if (res.ok) {
        const note = res.multiple
          ? "※ 目印付きの金額表が複数見つかりました。最終更新が新しいものを使っています。不要なシートは Google ドライブで削除してください。"
          : undefined;
        setMsg({
          kind: "success",
          text: `スプレッドシートを最新にしました（部品 ${res.partsRows} 行 / 作業メニュー ${res.menuRows} 行）。`,
          url: res.url,
          note,
        });
      } else if (res.code === "needs_confirm") {
        setMsg({ kind: "guard", count: res.unapplied });
      } else {
        setMsg({ kind: "error", text: res.message });
      }
    });
  }

  function onExportInventory() {
    setMsg(null);
    setRunning("inventory");
    startTransition(async () => {
      let res: InventoryResult;
      try {
        res = await exportInventorySheet(baseDate);
      } catch {
        setRunning(null);
        setMsg({ kind: "error", text: "書き出しに失敗しました。時間をおいて再度お試しください。" });
        return;
      }
      setRunning(null);
      if (res.ok) {
        setMsg({
          kind: "success",
          text: `決算在庫タブ「${res.tabTitle}」を書き出しました（${res.partsRows} 件 / 評価額合計 ¥${res.totalValuation.toLocaleString("ja-JP")}）。`,
          url: res.url,
        });
      } else {
        setMsg({ kind: "error", text: res.message });
      }
    });
  }

  return (
    <div className="rounded-lg border border-[var(--color-line)] bg-white p-4">
      <div className="font-medium mb-1">金額表（Googleスプレッドシート）</div>
      <p className="wos-gloss mb-3">
        部品マスターと作業メニューの金額表を、ご自身の Google ドライブのスプレッドシートへ書き出し／そこで編集した内容をアプリへ取り込みます。
      </p>

      <div className="flex flex-wrap items-end gap-3">
        <button type="button" onClick={() => onRefresh(false)} disabled={pending} className="wos-btn wos-btn-sm">
          {running === "refresh" ? "書き出し中…" : "スプレッドシートを最新にする"}
        </button>

        <Link href="/dashboard/parts-inventory/sheet-import" className="wos-btn-ghost wos-btn-sm">
          シートから反映
        </Link>

        <div className="flex items-end gap-2">
          <label className="flex flex-col text-xs text-[var(--color-ink-mid)]">
            基準日
            <input
              type="date"
              value={baseDate}
              max={todayLocal()}
              onChange={(e) => setBaseDate(e.target.value)}
              className="wos-input mt-0.5"
            />
          </label>
          <button type="button" onClick={onExportInventory} disabled={pending} className="wos-btn-ghost wos-btn-sm">
            {running === "inventory" ? "書き出し中…" : "決算在庫を書き出す"}
          </button>
        </div>
      </div>

      {msg && (
        <div className="mt-3 text-sm">
          {msg.kind === "success" && (
            <div className="text-green-700">
              <div>{msg.text}</div>
              {msg.note && <div className="mt-1 text-[var(--color-warn)]">{msg.note}</div>}
              <a href={msg.url} target="_blank" rel="noopener noreferrer" className="mt-1 inline-block underline">
                スプレッドシートを開く ↗
              </a>
            </div>
          )}
          {msg.kind === "guard" && (
            <div className="wos-alert warn">
              <div>
                シートに未反映の変更が <strong>{msg.count}</strong> 件あります。先に「シートから反映」で取り込むか、
                破棄して上書きするか選んでください。
              </div>
              <div className="mt-2 flex gap-2">
                <Link href="/dashboard/parts-inventory/sheet-import" className="wos-btn-ghost wos-btn-xs">
                  シートから反映する
                </Link>
                <button
                  type="button"
                  onClick={() => onRefresh(true)}
                  disabled={pending}
                  className="wos-btn-danger wos-btn-xs"
                >
                  変更を破棄して上書きする
                </button>
              </div>
            </div>
          )}
          {msg.kind === "error" && <p className="wos-alert warn">{msg.text}</p>}
        </div>
      )}
    </div>
  );
}
