import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { CodexConfig } from '../config/profile-schema';
import { mergeProcessEnv } from '../platform/spawn';
import { agyProcessEnv } from './agy';
import { StdioRpc, rpcObject } from './stdio-rpc';

export interface QuotaRow {
  name: string;
  percent?: number;
  amount?: number;
  resetsAt?: number;
}

function numberBetween(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

export function codexQuotaRows(payload: unknown): QuotaRow[] {
  const { rateLimits, rateLimitsByLimitId } = rpcObject(payload);
  const grouped = Object.values(rpcObject(rateLimitsByLimitId));
  const buckets = grouped.length ? grouped : [rateLimits];
  const rows: QuotaRow[] = [];
  for (const item of buckets.slice(0, 12)) {
    const b = rpcObject(item);
    const label = typeof b.limitId === 'string' && /^codex[-_][a-z0-9_-]{1,26}$/i.test(b.limitId)
      ? b.limitId.replace(/[-_]/g, ' ') : 'Codex';
    for (const raw of [b.primary, b.secondary]) {
      const v = rpcObject(raw);
      if (!numberBetween(v.usedPercent, 0, 100)) continue;
      const n = v.windowDurationMins;
      const suffix = numberBetween(n, 1, 1e6)
        ? (n % 1440 === 0 ? ` ${n / 1440} 天` : n % 60 === 0 ? ` ${n / 60} 小时` : ` ${n} 分钟`) : '';
      rows.push({ name: label + suffix, percent: 100 - v.usedPercent,
        ...(numberBetween(v.resetsAt, 1, 4_102_444_800) ? { resetsAt: v.resetsAt } : {}) });
    }
  }
  return rows;
}

const AGY_BUCKET_LABELS: Record<string, string> = {
  'gemini-5h': 'Gemini 5 小时',
  'gemini-weekly': 'Gemini 周额度',
  '3p-5h': '第三方模型 5 小时',
  '3p-weekly': '第三方模型周额度',
};

export function agyQuotaRows(payload: unknown): QuotaRow[] {
  const rows: QuotaRow[] = [];
  const quota = rpcObject(payload);
  for (const [key, name] of Object.entries(AGY_BUCKET_LABELS)) {
    const v = rpcObject(quota[key]);
    if (v.disabled === true) continue;
    const resetsAt = typeof v.reset_time === 'string' ? Date.parse(v.reset_time) / 1000 : NaN;
    const reset = numberBetween(resetsAt, 1, 4_102_444_800) ? { resetsAt } : {};
    if (numberBetween(v.remaining_fraction, 0, 1)) {
      rows.push({ name, percent: Math.round(v.remaining_fraction * 10_000) / 100, ...reset });
    } else if (numberBetween(v.remaining_amount, 0, Number.MAX_SAFE_INTEGER)) {
      rows.push({ name, amount: v.remaining_amount, ...reset });
    }
  }
  return rows;
}

export async function readCodexQuota(config: CodexConfig, cwd: string, profileStateDir: string): Promise<QuotaRow[]> {
  const home = config.codexHome
    ?? (config.inheritCodexHome === false ? join(profileStateDir, 'codex-home') : process.env.CODEX_HOME);
  const rpc = new StdioRpc(config.binaryPath, ['app-server', '--stdio'], {
    cwd, env: mergeProcessEnv(process.env, home ? { CODEX_HOME: home } : {}),
  });
  try {
    await rpc.request('initialize', { clientInfo: { name: 'lark-channel-bridge', version: '1' } });
    rpc.notify('initialized');
    return codexQuotaRows(await rpc.request('account/rateLimits/read'));
  } finally {
    rpc.close();
    await rpc.exited;
  }
}

// GNU/Linux/macOS only: start the official CLI without a prompt and read only
// the documented quota projection from its status-line callback. No auth/cache files.
const AGY_STATUS_PROBE = String.raw`
import fcntl, json, os, pty, selectors, shlex, signal, struct, sys, tempfile, termios, time
from pathlib import Path
os.umask(0o077)
with tempfile.TemporaryDirectory(prefix='bridge-agy-quota-') as temp:
    root = Path(temp)
    data = root / 'quota.json'
    hook = root / 'statusline'
    hook.write_text('#!/usr/bin/env python3\nimport json, sys\nfrom pathlib import Path\nq=json.load(sys.stdin).get("quota")\n'
        'if isinstance(q,dict) and q:\n p=Path(' + repr(str(data)) + ')\n t=p.with_suffix(".partial")\n'
        ' t.write_text(json.dumps({k:{a:v for a,v in r.items() if a in ("remaining_fraction","remaining_amount","reset_time","disabled")} '
        'for k,r in q.items() if k in ("gemini-5h","gemini-weekly","3p-5h","3p-weekly") and isinstance(r,dict)}))\n t.replace(p)\n'
        'print("quota observer")\n')
    hook.chmod(0o700)
    settings = json.dumps({'statusLine': {'type':'command','command':shlex.quote(str(hook))}})
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(root)
        os.environ['TERM'] = 'xterm-256color'
        os.execvp(sys.argv[1], [sys.argv[1], '--sandbox', '--mode', 'plan', '--log-file', str(root/'agy.log'), '--settings', settings])
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH',32,110,0,0))
        with selectors.DefaultSelector() as sel:
            sel.register(fd, selectors.EVENT_READ)
            deadline = time.monotonic() + 9
            while time.monotonic() < deadline and not data.is_file():
                if sel.select(.15):
                    try:
                        if not os.read(fd,32768): break
                    except OSError: break
        if data.is_file(): print(data.read_text())
    finally:
        try: os.kill(pid,signal.SIGTERM)
        except ProcessLookupError: pass
        os.close(fd)
        end = time.monotonic() + 1
        while time.monotonic() < end:
            try:
                if os.waitpid(pid, os.WNOHANG)[0]: break
            except ChildProcessError: break
            time.sleep(.04)
        else:
            try: os.kill(pid,signal.SIGKILL)
            except ProcessLookupError: pass
            os.waitpid(pid,0)
`;

export async function readAgyQuota(binary = 'agy'): Promise<QuotaRow[]> {
  const { stdout } = await promisify(execFile)('python3', ['-c', AGY_STATUS_PROBE, binary],
    { timeout: 12_000, maxBuffer: 64 * 1024, env: agyProcessEnv() });
  return stdout.trim() ? agyQuotaRows(JSON.parse(stdout)) : [];
}

export function formatQuotaRows(rows: QuotaRow[]): string {
  if (!rows.length) return '未返回可用额度。';
  return rows.map(row => {
    const left = row.percent !== undefined ? `${Math.round(row.percent * 10) / 10}%` : String(row.amount);
    const reset = row.resetsAt === undefined ? '' :
      `，${new Date(row.resetsAt * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC 重置`;
    return `- ${row.name}：剩余 ${left}${reset}`;
  }).join('\n');
}
