/**
 * 启动通达信直连行情服务（主数据源）。
 *
 * 底层库迁移（2026-12-02）：tdx/server.py 已从 pytdx 换成 eltdx。
 * eltdx 装在托管 venv(envs/default)，系统 Python 装的是旧 pytdx，
 * 两者不在同一解释器里。这里按「先找装了 eltdx 的 venv，找不到再兜底」
 * 的顺序解析，避免 npm run dev 因为环境问题整个起不来。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

// eltdx 优先（托管 venv）；系统 Python 仅作兜底（老环境可能有 pytdx）
const CANDIDATES = [
  'C:\\Users\\tony\\.workbuddy\\binaries\\python\\envs\\default\\Scripts\\python.exe',
  'C:\\Users\\tony\\.workbuddy\\binaries\\python\\versions\\3.13.12\\python.exe',
  'python',
];

function findPython() {
  for (const p of CANDIDATES) {
    if (p === 'python') return p; // 兜底交给 PATH
    if (existsSync(p)) return p;
  }
  return 'python';
}

const py = findPython();
console.log('[tdx] python=' + py + ' (库: eltdx)');
const child = spawn(py, ['tdx/server.py'], { stdio: 'inherit', shell: false });

child.on('error', (e) => {
  console.error('[tdx] 启动失败：' + e.message);
  console.error('[tdx] 请确认已安装 eltdx： pip install eltdx -i https://pypi.org/simple');
});
child.on('exit', (code) => {
  console.log('[tdx] 退出 code=' + code);
});
