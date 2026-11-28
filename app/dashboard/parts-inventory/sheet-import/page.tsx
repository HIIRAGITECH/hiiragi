import type { Metadata } from "next";
import Link from "next/link";
import { loadImportPlan } from "../sheet-import-actions";
import ImportConfirm from "./confirm";

export const metadata: Metadata = {
  title: "シートから反映 | HIIRAGI",
};

// Googleスプレッドシート → アプリ取り込みの確認画面。
// サーバー側で読み取り＋3者比較してプランを作り（DBは書かない）、クライアントの確認UIに渡す。
export default async function SheetImportPage() {
  const res = await loadImportPlan();

  if (!res.ok) {
    return (
      <>
        <div className="wos-pagehead">
          <div className="min-w-0 flex-1">
            <div className="wos-crumbs">工房 ／ 部品在庫 ／ シートから反映</div>
            <h1>シートから反映</h1>
          </div>
        </div>
        <div className="px-4 sm:px-8 pt-4 max-w-2xl">
          <p className="wos-alert warn">{res.message}</p>
          <div className="mt-3 flex gap-2">
            {res.code === "not_connected" && (
              <Link href="/dashboard/settings" className="wos-btn-ghost wos-btn-sm">
                設定で Google 連携する →
              </Link>
            )}
            <Link href="/dashboard/parts-inventory" className="wos-btn-ghost wos-btn-sm">
              部品在庫へ戻る
            </Link>
          </div>
        </div>
      </>
    );
  }

  return <ImportConfirm plan={res.plan} />;
}
