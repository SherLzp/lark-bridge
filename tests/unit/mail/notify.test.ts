import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAIL_RECEIVED_EVENT,
  MailNotifyBridge,
  loadMailNotifyConfig,
  parseMailReceivedPayload,
  resetSharedMailNotifyStateForTests,
} from '../../../src/mail/notify';
import * as telemetryMod from '../../../src/core/telemetry';
import type { TelemetryEvent } from '../../../src/core/telemetry';

const tempDirs: string[] = [];
const TEST_CACHE_ROOT = join(homedir(), '.cache', 'lark-bridge-mail-notify-tests');

function makePrivateDir(): string {
  mkdirSync(TEST_CACHE_ROOT, { recursive: true, mode: 0o700 });
  chmodSync(TEST_CACHE_ROOT, 0o700);
  const dir = mkdtempSync(join(TEST_CACHE_ROOT, 'case-'));
  chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  rmSync(TEST_CACHE_ROOT, { recursive: true, force: true });
});

const TRUSTED_CMD = '/usr/bin/python3';

function makeTestFiles(opts?: { withEnv?: boolean; timeoutMs?: number }) {
  const dir = makePrivateDir();
  const scriptPath = join(dir, 'agent.py');
  writeFileSync(scriptPath, '#!/usr/bin/env python3\nprint("ok")\n', { mode: 0o700 });
  const envPath = join(dir, 'service.env');
  if (opts?.withEnv) {
    writeFileSync(envPath, 'LARK_CHANNEL=1\nNOTIFY_CHAT_ID=oc_from_env_file\n', { mode: 0o600 });
  }
  const cfgPath = join(dir, 'mail-notify.json');
  writeFileSync(
    cfgPath,
    JSON.stringify({
      enabled: true,
      command: TRUSTED_CMD,
      script: scriptPath,
      ...(opts?.withEnv ? { envFile: envPath } : {}),
      trackedAddresses: ['sher@yuiuni.co.jp', 'sher@airaxai.com', 'tax@yuiuni.co.jp'],
      catchUpOnStart: true,
      ...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    }),
    { mode: 0o600 },
  );
  return { dir, cfgPath, envPath, scriptPath };
}

afterEach(() => {
  vi.restoreAllMocks();
  resetSharedMailNotifyStateForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('mail-notify', () => {
  it('parses both V2 envelope and flattened mail receive payloads', () => {
    expect(
      parseMailReceivedPayload({
        header: { event_id: 'evt_1' },
        event: { mail_address: 'Sher@Yuiuni.co.jp', message_id: 'msg_123==' },
      }),
    ).toEqual({
      eventId: 'evt_1',
      mailAddress: 'sher@yuiuni.co.jp',
      messageId: 'msg_123==',
    });

    expect(
      parseMailReceivedPayload({
        mail_address: 'tax@yuiuni.co.jp',
        message_id: 'msg_456==',
      }),
    ).toEqual({
      mailAddress: 'tax@yuiuni.co.jp',
      messageId: 'msg_456==',
    });

    expect(parseMailReceivedPayload({ mail_address: 'not-an-email', message_id: 'x' })).toBeNull();
  });

  it('enforces strict permissions, symlink rejection, and script write safety', () => {
    const { dir, cfgPath, envPath, scriptPath } = makeTestFiles({ withEnv: true });

    const ok = loadMailNotifyConfig(cfgPath);
    expect(ok?.trackedAddresses).toEqual(['sher@yuiuni.co.jp', 'sher@airaxai.com', 'tax@yuiuni.co.jp']);

    // 0644 envFile MUST be rejected (group/world readable secrets)
    chmodSync(envPath, 0o644);
    expect(loadMailNotifyConfig(cfgPath)).toBeNull();
    chmodSync(envPath, 0o600);
    expect(loadMailNotifyConfig(cfgPath)).not.toBeNull();

    // 0644 config MUST be rejected
    chmodSync(cfgPath, 0o644);
    expect(loadMailNotifyConfig(cfgPath)).toBeNull();
    chmodSync(cfgPath, 0o600);

    // Group/world-writable script MUST be rejected
    chmodSync(scriptPath, 0o777);
    expect(loadMailNotifyConfig(cfgPath)).toBeNull();
    chmodSync(scriptPath, 0o700);
    expect(loadMailNotifyConfig(cfgPath)).not.toBeNull();

    // Symlink config MUST be rejected
    const linkCfg = join(dir, 'link.json');
    symlinkSync(cfgPath, linkCfg);
    expect(loadMailNotifyConfig(linkCfg)).toBeNull();
  });

  it('keeps WebSocket ACK path non-blocking and defers dispatch off callback', async () => {
    const { cfgPath } = makeTestFiles({ withEnv: true });
    const trace: string[] = [];
    let handler: ((payload: unknown) => void) | undefined;

    const bridge = new MailNotifyBridge({
      channel: {
        onRawEvent: (_eventType, h) => {
          handler = h as (payload: unknown) => void;
          return () => {};
        },
      },
      configPath: cfgPath,
      runner: async () => {
        trace.push('runner-called');
        return { code: 0, stdout: '{"outcome":"ignore_mark_read"}', stderr: '' };
      },
    });
    bridge.attach();

    trace.push('before-callback');
    handler?.({ header: { event_id: 'e1' }, event: { mail_address: 'sher@yuiuni.co.jp', message_id: 'm1' } });
    trace.push('after-callback');

    expect(trace).toEqual(['before-callback', 'after-callback']);
    await new Promise((r) => setTimeout(r, 40));
    expect(trace).toEqual(['before-callback', 'after-callback', 'runner-called']);
    await bridge.dispose();
  });

  it('does not poison dedup on queue overflow or execution failure and schedules reconciliation', async () => {
    const { cfgPath } = makeTestFiles();
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const calls: string[][] = [];
    let failM2Once = true;

    const bridge = new MailNotifyBridge({
      channel: { onRawEvent: () => () => {} },
      configPath: cfgPath,
      maxQueueLength: 2,
      retryDelayMs: 15,
      runner: async (args) => {
        calls.push(args);
        if (args[2] === 'sher@yuiuni.co.jp' && args[3] === 'm1') {
          await firstBlocked;
          return { code: 0, stdout: '{"outcome":"draft_reply"}', stderr: '' };
        }
        if (args[3] === 'm2' && failM2Once) {
          failM2Once = false;
          return { code: 1, stdout: '', stderr: 'transient error' };
        }
        return { code: 0, stdout: '{"outcome":"ignore_mark_read"}', stderr: '' };
      },
    });

    // Queue capacity = 2. Push m1, m2 (accepted), m3 (overflow -> dropped, must return false!)
    expect(bridge.handleRawEvent({ event: { mail_address: 'sher@yuiuni.co.jp', message_id: 'm1' } })).toBe(true);
    expect(bridge.handleRawEvent({ event: { mail_address: 'sher@yuiuni.co.jp', message_id: 'm2' } })).toBe(true);
    expect(bridge.handleRawEvent({ event: { mail_address: 'sher@yuiuni.co.jp', message_id: 'm3' } })).toBe(false);

    releaseFirst();
    await new Promise((r) => setTimeout(r, 80));

    // m2 retried and succeeded; overflow triggered coalesced --live catch-up; m3 was NEVER poisoned!
    expect(calls.filter((c) => c[3] === 'm2').length).toBe(2);
    expect(calls.some((c) => c[1] === '--live')).toBe(true);
    expect(bridge.handleRawEvent({ event: { mail_address: 'sher@yuiuni.co.jp', message_id: 'm3' } })).toBe(true);

    await new Promise((r) => setTimeout(r, 50));
    expect(calls.some((c) => c[3] === 'm3')).toBe(true);
    await bridge.dispose();
  });

  it('fails closed when configured envFile disappears at runtime without stalling remaining queue', async () => {
    const { cfgPath, envPath } = makeTestFiles({ withEnv: true });
    const receivedEnvs: Record<string, string>[] = [];

    const bridge = new MailNotifyBridge({
      channel: { onRawEvent: () => () => {} },
      configPath: cfgPath,
      retryDelayMs: 30,
      runner: async (_args, env) => {
        receivedEnvs.push(env);
        return { code: 0, stdout: '{"outcome":"done"}', stderr: '' };
      },
    });

    const prevAmbient = process.env.NOTIFY_CHAT_ID;
    process.env.NOTIFY_CHAT_ID = 'oc_ambient_should_never_win';
    try {
      unlinkSync(envPath);
      expect(bridge.handleRawEvent({ event: { mail_address: 'sher@yuiuni.co.jp', message_id: 'm_env1' } })).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
      // Must NOT have run with ambient env!
      expect(receivedEnvs.length).toBe(0);

      // Restore env file -> retry must now run with envFile value, not ambient value
      writeFileSync(envPath, 'LARK_CHANNEL=1\nNOTIFY_CHAT_ID=oc_restored\n', { mode: 0o600 });
      await new Promise((r) => setTimeout(r, 80));
      expect(receivedEnvs.length).toBe(1);
      expect(receivedEnvs[0]?.NOTIFY_CHAT_ID).toBe('oc_restored');
    } finally {
      if (prevAmbient === undefined) delete process.env.NOTIFY_CHAT_ID;
      else process.env.NOTIFY_CHAT_ID = prevAmbient;
      await bridge.dispose();
    }
  });

  it('kills entire process tree on timeout/dispose even when grandchild inherits pipes or ignores SIGTERM', async () => {
    const dir = makePrivateDir();
    const childScript = join(dir, 'stubborn.py');
    writeFileSync(
      childScript,
      `import signal, subprocess, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
subprocess.Popen([sys.executable, "-c", "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)"])
time.sleep(60)
`,
      { mode: 0o700 },
    );
    const cfgPath = join(dir, 'mail-notify.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        enabled: true,
        command: TRUSTED_CMD,
        script: childScript,
        trackedAddresses: ['sher@yuiuni.co.jp'],
        timeoutMs: 5_000,
      }),
      { mode: 0o600 },
    );

    const bridge = new MailNotifyBridge({
      channel: { onRawEvent: () => () => {} },
      configPath: cfgPath,
      killGraceMs: 120,
      shutdownGraceMs: 120,
    });

    bridge.handleRawEvent({ event: { mail_address: 'sher@yuiuni.co.jp', message_id: 'm_hang' } });
    await new Promise((r) => setTimeout(r, 150));

    const t0 = Date.now();
    await bridge.dispose();
    const elapsed = Date.now() - t0;
    // Dispose must wait for real termination via SIGKILL escalation and settle promptly (< 2s)
    expect(elapsed).toBeLessThan(2_000);
  });

  it('serializes workers across replacement instances for the same profile', async () => {
    const { cfgPath } = makeTestFiles();
    let activeCount = 0;
    let maxConcurrent = 0;
    const order: string[] = [];

    const makeRunner = (tag: string) => async (args: string[]) => {
      activeCount++;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      order.push(`${tag}:start:${args[1]}`);
      await new Promise((r) => setTimeout(r, 40));
      order.push(`${tag}:end:${args[1]}`);
      activeCount--;
      return { code: 0, stdout: '{"outcome":"ok"}', stderr: '' };
    };

    const oldBridge = new MailNotifyBridge({
      channel: { onRawEvent: () => () => {} },
      configPath: cfgPath,
      runner: makeRunner('old'),
    });
    const newBridge = new MailNotifyBridge({
      channel: { onRawEvent: () => () => {} },
      configPath: cfgPath,
      runner: makeRunner('new'),
    });

    oldBridge.handleRawEvent({ event: { mail_address: 'sher@yuiuni.co.jp', message_id: 'm_overlap' } });
    // Replacement starts BEFORE old disconnects (matches Supervisor ordering)
    newBridge.triggerStartupCatchUp();
    // Duplicate event hitting newBridge while oldBridge holds claim must be deduped!
    expect(newBridge.handleRawEvent({ event: { mail_address: 'sher@yuiuni.co.jp', message_id: 'm_overlap' } })).toBe(false);

    await new Promise((r) => setTimeout(r, 150));
    expect(maxConcurrent).toBe(1);
    expect(order).toEqual([
      'old:start:--handle-email-event',
      'old:end:--handle-email-event',
      'new:start:--live',
      'new:end:--live',
    ]);
    await oldBridge.dispose();
    await newBridge.dispose();
  });

  it('never leaks raw email addresses, message IDs, or stdout bodies to telemetry/logs', async () => {
    const { cfgPath } = makeTestFiles();
    const events: TelemetryEvent[] = [];
    vi.spyOn(telemetryMod, 'telemetry').mockReturnValue({
      emit: (evt) => events.push(evt),
      recordError: () => {},
      recordMetric: () => {},
    });

    const bridge = new MailNotifyBridge({
      channel: { onRawEvent: () => () => {} },
      configPath: cfgPath,
      runner: async () => ({
        code: 0,
        stdout: '{"outcome":"draft_reply","subject":"Confidential Tax Secret 12345"}',
        stderr: '',
      }),
    });

    bridge.handleRawEvent({
      header: { event_id: 'evt_secret_999' },
      event: { mail_address: 'sher@yuiuni.co.jp', message_id: 'raw_message_id_secret_888' },
    });
    await new Promise((r) => setTimeout(r, 50));
    await bridge.dispose();

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('sher@yuiuni.co.jp');
    expect(serialized).not.toContain('raw_message_id_secret_888');
    expect(serialized).not.toContain('Confidential Tax Secret 12345');
    expect(serialized).toContain('draft_reply');
  });

  it('classifies a timed-out child that exits 0 on SIGTERM as timed out, not completed', async () => {
    const dir = makePrivateDir();
    const exitZeroOnTerm = join(dir, 'exit_zero_on_term.py');
    writeFileSync(
      exitZeroOnTerm,
      `import signal, sys, time
def handler(_s, _f):
    print('{"outcome":"should_not_count"}', flush=True)
    sys.exit(0)
signal.signal(signal.SIGTERM, handler)
time.sleep(60)
`,
      { mode: 0o700 },
    );
    const cfgPath = join(dir, 'mail-notify.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        enabled: true,
        command: TRUSTED_CMD,
        script: exitZeroOnTerm,
        trackedAddresses: ['sher@yuiuni.co.jp'],
        timeoutMs: 5_000,
      }),
      { mode: 0o600 },
    );
    const events: TelemetryEvent[] = [];
    vi.spyOn(telemetryMod, 'telemetry').mockReturnValue({
      emit: (evt) => events.push(evt),
      recordError: () => {},
      recordMetric: () => {},
    });

    const bridge = new MailNotifyBridge({
      channel: { onRawEvent: () => () => {} },
      configPath: cfgPath,
      killGraceMs: 100,
      retryDelayMs: 10_000,
    });
    // Force short timeout via private config override in test
    (bridge as unknown as { config: { timeoutMs: number } }).config.timeoutMs = 80;

    bridge.handleRawEvent({ event: { mail_address: 'sher@yuiuni.co.jp', message_id: 'm_timeout_zero' } });
    await new Promise((r) => setTimeout(r, 250));
    await bridge.dispose();

    expect(events.some((e) => e.phase === 'mail-notify' && e.event === 'command-failed' && e.fields.timedOut === true)).toBe(true);
    expect(events.some((e) => e.phase === 'mail-notify' && e.event === 'completed')).toBe(false);
  });

  it('coalesces repeated reconnect catch-up requests', async () => {
    const { cfgPath } = makeTestFiles();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let catchupRuns = 0;

    const bridge = new MailNotifyBridge({
      channel: { onRawEvent: () => () => {} },
      configPath: cfgPath,
      runner: async () => {
        catchupRuns++;
        if (catchupRuns === 1) await firstGate;
        return { code: 0, stdout: '{"outcome":"ok"}', stderr: '' };
      },
    });

    bridge.requestCatchUp('ws-reconnected-1');
    await new Promise((r) => setTimeout(r, 20));
    // Flap 5 times while first catch-up is running -> must coalesce into ONLY 1 follow-up!
    for (let i = 0; i < 5; i++) {
      bridge.requestCatchUp(`ws-reconnected-flap-${i}`);
    }
    releaseFirst();
    await new Promise((r) => setTimeout(r, 60));
    expect(catchupRuns).toBe(2);
    await bridge.dispose();
  });

  it('releases shared dedup claims when dispose cancels a pending retry timer', async () => {
    const { cfgPath } = makeTestFiles();
    const bridge1 = new MailNotifyBridge({
      channel: { onRawEvent: () => () => {} },
      configPath: cfgPath,
      retryDelayMs: 5_000,
      runner: async () => ({ code: 1, stdout: '', stderr: 'transient' }),
    });
    expect(
      bridge1.handleRawEvent({ event: { mail_address: 'sher@yuiuni.co.jp', message_id: 'm_retry_dispose' } }),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    await bridge1.dispose();

    // Replacement bridge MUST accept the same message after bridge1 cancelled its pending retry!
    const calls: string[][] = [];
    const bridge2 = new MailNotifyBridge({
      channel: { onRawEvent: () => () => {} },
      configPath: cfgPath,
      runner: async (args) => {
        calls.push(args);
        return { code: 0, stdout: '{"outcome":"ok"}', stderr: '' };
      },
    });
    expect(
      bridge2.handleRawEvent({ event: { mail_address: 'sher@yuiuni.co.jp', message_id: 'm_retry_dispose' } }),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    expect(calls.length).toBe(1);
    await bridge2.dispose();
  });

  it('kills SIGTERM-ignoring grandchild with redirected stdio when parent exits on SIGTERM', async () => {
    const dir = makePrivateDir();
    const pidFile = join(dir, 'grandchild.pid');
    const parentScript = join(dir, 'spawn_redirected_grandchild.py');
    writeFileSync(
      parentScript,
      `import os, signal, subprocess, sys, time
gc_code = f"import os, signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); open({${JSON.stringify(pidFile)}!r}, 'w').write(str(os.getpid())); time.sleep(60)"
subprocess.Popen([sys.executable, "-c", gc_code], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
signal.signal(signal.SIGTERM, lambda _s, _f: sys.exit(0))
time.sleep(60)
`,
      { mode: 0o700 },
    );
    const cfgPath = join(dir, 'mail-notify.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        enabled: true,
        command: TRUSTED_CMD,
        script: parentScript,
        trackedAddresses: ['sher@yuiuni.co.jp'],
        timeoutMs: 5_000,
      }),
      { mode: 0o600 },
    );

    const bridge = new MailNotifyBridge({
      channel: { onRawEvent: () => () => {} },
      configPath: cfgPath,
      killGraceMs: 120,
      shutdownGraceMs: 120,
    });

    bridge.handleRawEvent({ event: { mail_address: 'sher@yuiuni.co.jp', message_id: 'm_gc' } });
    // Wait until grandchild PID file exists
    let gcPid = 0;
    for (let i = 0; i < 40; i++) {
      try {
        const fs = await import('node:fs');
        const txt = fs.readFileSync(pidFile, 'utf8').trim();
        if (txt) {
          gcPid = Number(txt);
          break;
        }
      } catch {
        /* wait */
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(gcPid).toBeGreaterThan(0);

    await bridge.dispose();

    // Verify grandchild is genuinely dead (ESRCH, or Linux zombie awaiting PID 1 reap in container).
    let running = true;
    try {
      process.kill(gcPid, 0);
      try {
        const fs = await import('node:fs');
        const status = fs.readFileSync(`/proc/${gcPid}/status`, 'utf8');
        if (/^State:\s+Z\b/m.test(status)) {
          running = false;
        }
      } catch {
        running = false;
      }
    } catch (err) {
      running = (err as NodeJS.ErrnoException).code !== 'ESRCH';
    }
    expect(running).toBe(false);
  });

  it('cancels dispatch cleanly if dispose runs while prepareEnv is awaiting and sanitizes error logs', async () => {
    const { cfgPath } = makeTestFiles({ withEnv: true });
    const events: TelemetryEvent[] = [];
    vi.spyOn(telemetryMod, 'telemetry').mockReturnValue({
      emit: (evt) => events.push(evt),
      recordError: () => {},
      recordMetric: () => {},
    });

    let runnerCalls = 0;
    let releaseEnv!: () => void;
    const envGate = new Promise<void>((r) => {
      releaseEnv = r;
    });

    const bridge = new MailNotifyBridge({
      channel: { onRawEvent: () => () => {} },
      configPath: cfgPath,
      runner: async () => {
        runnerCalls++;
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const priv = bridge as unknown as { prepareEnv: () => Promise<Record<string, string>> };
    priv.prepareEnv = async () => {
      await envGate;
      return { SECRET: 'TOP_SECRET_VALUE_999' };
    };

    bridge.handleRawEvent({ event: { mail_address: 'sher@yuiuni.co.jp', message_id: 'm_env_race' } });
    await new Promise((r) => setTimeout(r, 20));
    const disposePromise = bridge.dispose();
    releaseEnv();
    await disposePromise;
    expect(runnerCalls).toBe(0);

    // Also verify raw error messages (even alphanumeric ones) never leak into telemetry
    const bridgeErr = new MailNotifyBridge({
      channel: { onRawEvent: () => () => {} },
      configPath: cfgPath,
      retryDelayMs: 5_000,
      runner: async () => {
        throw new Error('TOP_SECRET_LEAK_42');
      },
    });
    bridgeErr.handleRawEvent({ event: { mail_address: 'sher@yuiuni.co.jp', message_id: 'm_err_leak' } });
    await new Promise((r) => setTimeout(r, 40));
    await bridgeErr.dispose();

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('TOP_SECRET_LEAK_42');
    expect(serialized).toContain('dispatch_error');
  });

  it('rejects command symlinks in group-writable dirs, directory symlinks to writable dirs, and pins canonical command', () => {
    const dir = makePrivateDir();
    const gwDir = join(dir, 'gw');
    mkdirSync(gwDir);
    chmodSync(gwDir, 0o775);
    const linkCmd = join(gwDir, 'py-link');
    symlinkSync(TRUSTED_CMD, linkCmd);
    const scriptPath = join(dir, 'agent.py');
    writeFileSync(scriptPath, 'print(1)\n', { mode: 0o700 });
    const cfgPath = join(dir, 'mail-notify.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        enabled: true,
        command: linkCmd,
        script: scriptPath,
        trackedAddresses: ['sher@yuiuni.co.jp'],
      }),
      { mode: 0o600 },
    );
    expect(loadMailNotifyConfig(cfgPath)).toBeNull();

    // Directory symlink concealing a group-writable target ancestor for config MUST be rejected!
    const hiddenCfg = join(gwDir, 'hidden.json');
    writeFileSync(
      hiddenCfg,
      JSON.stringify({
        enabled: true,
        command: TRUSTED_CMD,
        script: scriptPath,
        trackedAddresses: ['sher@yuiuni.co.jp'],
      }),
      { mode: 0o600 },
    );
    const safeLinkDir = join(dir, 'safe-alias');
    symlinkSync(gwDir, safeLinkDir);
    expect(loadMailNotifyConfig(join(safeLinkDir, 'hidden.json'))).toBeNull();

    // Nested symlink chain through a writable intermediate dir -> trusted target MUST also be rejected!
    const nestedHopLink = join(gwDir, 'mid-link');
    symlinkSync(TRUSTED_CMD, nestedHopLink);
    const outerTrustedLink = join(dir, 'outer-link');
    symlinkSync(nestedHopLink, outerTrustedLink);
    const nestedCfgPath = join(dir, 'nested-link.json');
    writeFileSync(
      nestedCfgPath,
      JSON.stringify({
        enabled: true,
        command: outerTrustedLink,
        script: scriptPath,
        trackedAddresses: ['sher@yuiuni.co.jp'],
      }),
      { mode: 0o600 },
    );
    expect(loadMailNotifyConfig(nestedCfgPath)).toBeNull();

    // Config placed under sticky world-writable /tmp MUST be rejected (zero sticky-dir exemption).
    const tmpDir = mkdtempSync(join(tmpdir(), 'mail-notify-sticky-'));
    chmodSync(tmpDir, 0o700);
    tempDirs.push(tmpDir);
    const tmpCfgPath = join(tmpDir, 'mail-notify.json');
    writeFileSync(
      tmpCfgPath,
      JSON.stringify({
        enabled: true,
        command: TRUSTED_CMD,
        script: scriptPath,
        trackedAddresses: ['sher@yuiuni.co.jp'],
      }),
      { mode: 0o600 },
    );
    expect(loadMailNotifyConfig(tmpCfgPath)).toBeNull();

    // Directory symlink followed by '..' traversal (e.g. /safe/alias/../config.json -> /writable/config.json)
    // MUST be rejected for both config and envFile!
    const gwSub = join(gwDir, 'nested');
    mkdirSync(gwSub);
    chmodSync(gwSub, 0o700);
    const traversalLink = join(dir, 'escape-alias');
    symlinkSync(gwSub, traversalLink);
    expect(loadMailNotifyConfig(`${traversalLink}/../hidden.json`)).toBeNull();
    const gwEnv = join(gwDir, 'service.env');
    writeFileSync(gwEnv, 'LARK_CHANNEL=1\n', { mode: 0o600 });
    const cfgWithTraversalEnv = join(dir, 'cfg-traversal-env.json');
    writeFileSync(
      cfgWithTraversalEnv,
      JSON.stringify({
        enabled: true,
        command: TRUSTED_CMD,
        script: scriptPath,
        envFile: `${traversalLink}/../service.env`,
        trackedAddresses: ['sher@yuiuni.co.jp'],
      }),
      { mode: 0o600 },
    );
    expect(loadMailNotifyConfig(cfgWithTraversalEnv)).toBeNull();

    // After tightening directory permissions, leaf symlink loads AND pins canonical target path,
    // while directory symlinks remain strictly rejected.
    chmodSync(gwDir, 0o700);
    const loaded = loadMailNotifyConfig(cfgPath);
    expect(loaded).not.toBeNull();
    expect(loaded?.command).toBe(realpathSync(TRUSTED_CMD));
    expect(loadMailNotifyConfig(join(safeLinkDir, 'hidden.json'))).toBeNull();
    expect(loadMailNotifyConfig(`${traversalLink}/../hidden.json`)).toBeNull();
  });
});
