import { useRef, useState } from 'react';
import { useWatchList } from '@/hooks/useWatchList';
import { useStrategyParams } from '@/hooks/useStrategyParams';
import { useColorBlind } from '@/hooks/useColorBlind';
import { useWinRateStore } from '@/hooks/useWinRateStore';
import { extractWinRateRecords } from '@/lib/winrate-import';
import { STOCK_ROWS, STOCK_INDEX_BUILT_AT } from '@/lib/stock-index';

/**
 * 本地数据备份（需求：本地优先 + 提供导出/导入 JSON 备份）
 * 覆盖：自选股、战法参数覆盖、色盲模式开关、战法胜率记录（P5a 并入）。
 * 模型 Key 不导出（加密存本地，导出等于明文泄露，故明确排除并说明）。
 */
export function DataBackup({ onClose }: { onClose: () => void }) {
  const wl = useWatchList();
  const sp = useStrategyParams();
  const cb = useColorBlind();
  const wr = useWinRateStore();
  const fileRef = useRef<HTMLInputElement>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const snapshot = () => ({
    app: 'A股博弈雷达',
    version: 1,
    exportedAt: new Date().toISOString(),
    watchlist: JSON.parse(wl.exportJson()),
    strategyParams: JSON.parse(sp.exportJson()),
    colorBlind: cb.on,
    winRate: JSON.parse(wr.exportWinRateJson()),
    excluded: ['模型 API Key（加密存本地，不随备份导出）'],
  });

  const doExport = () => {
    const blob = new Blob([JSON.stringify(snapshot(), null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `astock-radar-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setMsg('已导出到本地下载目录');
  };

  const doImport = async (file: File) => {
    try {
      const cleanText = (await file.text()).replace(/^\uFEFF/, '');
      const data = JSON.parse(cleanText);
      const parts: string[] = [];

      // 战法胜率：兼容完整备份包（winRate.records）与纯 winrate 导出（顶层 records）
      if (extractWinRateRecords(data).length > 0) {
        const summary = wr.importWinRateJson(cleanText);
        if (summary.ok) parts.push(`成功导入 ${summary.added} 条记录，合并去重后共 ${summary.total} 条`);
        else parts.push('战法胜率导入失败：' + (summary.reason ?? '未知原因'));
      }

      if (data?.watchlist?.items) {
        wl.importJson(JSON.stringify(data.watchlist));
        parts.push('自选股 ' + (data.watchlist.items.length ?? 0) + ' 条');
      }
      if (data?.strategyParams?.params) {
        sp.importJson(JSON.stringify(data.strategyParams));
        parts.push('战法参数 ' + Object.keys(data.strategyParams.params).length + ' 个');
      }
      if (typeof data?.colorBlind === 'boolean' && data.colorBlind !== cb.on) cb.toggle();

      setMsg(parts.length ? parts.join(' · ') : '导入完成（无可识别数据）');
    } catch (e) {
      setMsg('导入失败：' + String((e as Error).message || e));
    }
  };

  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <header className="modal-head">
          <h3>本地数据备份</h3>
          <span className="spacer" />
          <button className="btn" onClick={onClose}>关闭</button>
        </header>

        <div className="backup-body">
          <div className="backup-row">
            <button className="btn primary" onClick={doExport}>导出 JSON</button>
            <button className="btn" onClick={() => fileRef.current?.click()}>导入 JSON</button>
            <input
              ref={fileRef}
              type="file"
              accept="application/json,.json"
              style={{ display: 'none' }}
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) doImport(f);
                e.target.value = '';
              }}
            />
          </div>

          <ul className="backup-list">
            <li>自选股：{wl.items.length} 条</li>
            <li>战法参数覆盖：{Object.keys(sp.params).length} 个战法</li>
            <li>色盲友好模式：{cb.on ? '开' : '关'}</li>
            <li>战法胜率记录：{wr.records.length} 条</li>
            <li className="muted">模型 API Key 不导出（本机加密存储，导出即等于明文泄露）</li>
          </ul>

          <div className="backup-dict">
            <div className="backup-dict-head">股票字典（代码 / 名称 / 拼音联想）</div>
            <div className="backup-dict-meta">
              <span>条数：<b>{STOCK_ROWS.length}</b> 只</span>
              <span>更新时间：<b>{STOCK_INDEX_BUILT_AT ? new Date(STOCK_INDEX_BUILT_AT).toLocaleString('zh-CN') : '未知'}</b></span>
            </div>
            <div className="backup-dict-note muted">
              字典为随包静态文件，新股上市 / 更名 / 退市后需重建才能在搜索中命中。
              桌面版不提供在线重建（重建依赖 pinyin-pro 与联网数据源）；在开发机项目根目录执行：
              <code>node scripts/build-stock-index.mjs</code>
              生成 <code>src/assets/stock-index.json</code> 后重新打包即可生效。
            </div>
          </div>

          {!wl.storageOk && <div className="alert warn">本机 localStorage 不可用，备份功能受限</div>}
          {msg && <div className="alert info">{msg}</div>}
        </div>
      </div>
    </div>
  );
}
