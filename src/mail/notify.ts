import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { open as openAsync } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { LarkChannel } from '@larksuite/channel';
import { log } from '../core/logger';

export const MAIL_RECEIVED_EVENT = 'mail.user_mailbox.event.message_received_v1';

export interface MailNotifyConfig {
  enabled: boolean;
  command: string;
  script: string;
  envFile?: string;
  trackedAddresses: string[];
  catchUpOnStart?: boolean;
  timeoutMs?: number;
}

export interface ParsedMailReceivedEvent {
  eventId?: string;
  mailAddress: string;
  messageId: string;
}

export interface MailNotifyRunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  cancelled?: boolean;
}

export type MailNotifyRunner = (
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
  signal: AbortSignal,
) => Promise<MailNotifyRunResult>;

const MAX_SEEN_KEYS = 2_000;
const MAX_QUEUE_LENGTH = 256;
const DEFAULT_TIMEOUT_MS = 240_000;
const DEFAULT_KILL_GRACE_MS = 5_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 3_000;
const DEFAULT_RETRY_DELAY_MS = 2_000;
const MAX_EVENT_RETRIES = 2;
const SAFE_ARG_RE = /^[^\x00\r\n]{1,512}$/;
const SAFE_OUTCOME_RE = /^[a-z0-9_-]{1,48}$/;
const ALLOWED_ERROR_CODES = new Set([
  'env-file-not-absolute',
  'env-file-parent-unsafe',
  'env-file-not-regular',
  'env-file-untrusted-owner',
  'env-file-permissions-too-broad',
  'env-file-unavailable-or-insecure',
  'mail-notify-not-configured',
  'ENOENT',
  'EACCES',
  'EPERM',
  'ELOOP',
  'ENOTDIR',
  'EISDIR',
  'EMFILE',
  'ENFILE',
  'EAGAIN',
  'ERR_INVALID_ARG_VALUE',
  'ERR_INVALID_ARG_TYPE',
]);

function safeErrorCode(err: unknown): string {
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && ALLOWED_ERROR_CODES.has(code)) return code;
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === 'string' && ALLOWED_ERROR_CODES.has(msg)) return msg;
    const name = (err as { name?: unknown }).name;
    if (name === 'TypeError' || name === 'RangeError' || name === 'SyntaxError') return name;
  }
  return 'dispatch_error';
}

// Safe ambient OS variables to inherit when an explicit envFile owns app/Lark settings.
const SAFE_BASE_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'TERM',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'SYSTEMROOT',
  'COMSPEC',
]);

interface SharedProfileState {
  completedKeys: Set<string>;
  inFlightKeys: Set<string>;
  execChain: Promise<void>;
}

const sharedProfileStates = new Map<string, SharedProfileState>();

function getSharedProfileState(scopeKey: string): SharedProfileState {
  let state = sharedProfileStates.get(scopeKey);
  if (!state) {
    state = {
      completedKeys: new Set<string>(),
      inFlightKeys: new Set<string>(),
      execChain: Promise.resolve(),
    };
    sharedProfileStates.set(scopeKey, state);
  }
  return state;
}

export function resetSharedMailNotifyStateForTests(scopeKey?: string): void {
  if (scopeKey) {
    sharedProfileStates.delete(scopeKey);
  } else {
    sharedProfileStates.clear();
  }
}

function opaqueId(raw: string): string {
  return createHash('sha256').update(raw).digest('hex').slice(0, 12);
}

const SYSTEM_ROOT_UID = (() => {
  if (process.platform === 'win32') return 0;
  try {
    // On a real host /usr is owned by root (0); inside an unprivileged Linux userns
    // sandbox root-owned mounts map to overflowuid (65534) while / is a user-owned tmpfs.
    return statSync('/usr').uid;
  } catch {
    return 0;
  }
})();

function isTrustedOwner(uid: number, allowRoot: boolean): boolean {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') return true;
  const selfUid = process.getuid();
  if (uid === selfUid) return true;
  if (!allowRoot) return false;
  return uid === 0 || uid === SYSTEM_ROOT_UID;
}

const MAX_ANCESTOR_DEPTH = 64;
const MAX_SYMLINK_HOPS = 8;

function hasDotSegments(filePath: string): boolean {
  return filePath.split(/[\\/]+/).some((seg) => seg === '.' || seg === '..');
}

function isAncestorChainSafe(filePath: string): boolean {
  if (process.platform === 'win32') return true;
  if (!isAbsolute(filePath) || hasDotSegments(filePath)) return false;
  try {
    let cur = dirname(resolve(filePath));
    for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
      const dirStat = lstatSync(cur);
      // Reject directory symlinks outright so intermediate symlink hops cannot hide writable dirs.
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return false;
      if (!isTrustedOwner(dirStat.uid, true)) return false;
      if ((dirStat.mode & 0o022) !== 0) return false;
      const parent = dirname(cur);
      if (parent === cur) return true;
      cur = parent;
    }
    // Fail closed if ancestor chain exceeds max depth without reaching root.
    return false;
  } catch {
    return false;
  }
}

function isParentDirSafe(filePath: string, _allowRoot: boolean): boolean {
  return isAncestorChainSafe(filePath);
}

function openFlagsNoFollow(): number {
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  return fsConstants.O_RDONLY | noFollow;
}

function readPrivateFileSync(
  filePath: string,
  options: { requireOwnerReadOnly: boolean },
): string | null {
  if (!isAbsolute(filePath) || hasDotSegments(filePath)) return null;
  if (!isParentDirSafe(filePath, false)) return null;
  const safePath = resolve(filePath);
  let fd: number | undefined;
  try {
    fd = openSync(safePath, openFlagsNoFollow());
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    if (process.platform !== 'win32') {
      if (!isTrustedOwner(st.uid, false)) return null;
      const forbiddenMask = options.requireOwnerReadOnly ? 0o077 : 0o022;
      if ((st.mode & forbiddenMask) !== 0) return null;
    }
    return readFileSync(fd, 'utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* noop */
      }
    }
  }
}

async function readPrivateFileAsync(
  filePath: string,
  options: { requireOwnerReadOnly: boolean },
): Promise<string> {
  if (!isAbsolute(filePath) || hasDotSegments(filePath)) {
    throw new Error('env-file-not-absolute');
  }
  if (!isParentDirSafe(filePath, false)) {
    throw new Error('env-file-parent-unsafe');
  }
  const safePath = resolve(filePath);
  const fh = await openAsync(safePath, openFlagsNoFollow());
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error('env-file-not-regular');
    }
    if (process.platform !== 'win32') {
      if (!isTrustedOwner(st.uid, false)) {
        throw new Error('env-file-untrusted-owner');
      }
      const forbiddenMask = options.requireOwnerReadOnly ? 0o077 : 0o022;
      if ((st.mode & forbiddenMask) !== 0) {
        throw new Error('env-file-permissions-too-broad');
      }
    }
    return await fh.readFile({ encoding: 'utf8' });
  } finally {
    await fh.close().catch(() => undefined);
  }
}

function resolveTrustedExecutableOrScript(
  filePath: string,
  options: { allowSymlink: boolean },
): string | null {
  if (!isAbsolute(filePath) || hasDotSegments(filePath)) return null;
  try {
    let cur = resolve(filePath);
    const maxHops = options.allowSymlink ? MAX_SYMLINK_HOPS : 0;
    for (let hop = 0; hop <= maxHops; hop++) {
      if (!isAncestorChainSafe(cur)) return null;
      const st = lstatSync(cur);
      if (process.platform !== 'win32' && !isTrustedOwner(st.uid, true)) {
        return null;
      }
      if (st.isSymbolicLink()) {
        if (!options.allowSymlink || hop === maxHops) return null;
        const linkTarget = readlinkSync(cur);
        // Reject relative '..' traversal inside symlink targets too so no hop can escape via symlink/..
        if (hasDotSegments(linkTarget)) return null;
        cur = resolve(dirname(cur), linkTarget);
        continue;
      }
      if (!st.isFile()) return null;
      if (process.platform !== 'win32' && (st.mode & 0o022) !== 0) {
        return null;
      }
      return cur;
    }
    return null;
  } catch {
    return null;
  }
}

export function parseEnvFileContent(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function loadEnvFile(envFilePath?: string): Record<string, string> {
  if (!envFilePath) return {};
  const content = readPrivateFileSync(envFilePath, { requireOwnerReadOnly: true });
  if (content === null) {
    throw new Error('env-file-unavailable-or-insecure');
  }
  return parseEnvFileContent(content);
}

async function loadEnvFileAsync(envFilePath: string): Promise<Record<string, string>> {
  const content = await readPrivateFileAsync(envFilePath, { requireOwnerReadOnly: true });
  return parseEnvFileContent(content);
}

export function loadMailNotifyConfig(configPath: string): MailNotifyConfig | null {
  const rawContent = readPrivateFileSync(configPath, { requireOwnerReadOnly: true });
  if (rawContent === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    log.warn('mail-notify', 'config-parse-failed', {});
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const raw = parsed as Record<string, unknown>;
  if (raw.enabled !== true) return null;
  const resolvedCommand =
    typeof raw.command === 'string'
      ? resolveTrustedExecutableOrScript(raw.command.trim(), { allowSymlink: true })
      : null;
  if (!resolvedCommand) {
    log.warn('mail-notify', 'untrusted-command', {});
    return null;
  }
  const resolvedScript =
    typeof raw.script === 'string'
      ? resolveTrustedExecutableOrScript(raw.script.trim(), { allowSymlink: false })
      : null;
  if (!resolvedScript) {
    log.warn('mail-notify', 'untrusted-script', {});
    return null;
  }
  if (!Array.isArray(raw.trackedAddresses) || raw.trackedAddresses.length === 0) return null;
  const trackedAddresses = raw.trackedAddresses
    .filter((v): v is string => typeof v === 'string' && v.trim().includes('@'))
    .map((v) => v.trim().toLowerCase());
  if (trackedAddresses.length === 0) return null;

  let envFile: string | undefined;
  if (raw.envFile !== undefined && raw.envFile !== null) {
    if (typeof raw.envFile !== 'string' || !raw.envFile.trim()) {
      log.warn('mail-notify', 'invalid-env-file', {});
      return null;
    }
    const candidate = raw.envFile.trim();
    const envRaw = readPrivateFileSync(candidate, { requireOwnerReadOnly: true });
    if (envRaw === null) {
      log.warn('mail-notify', 'invalid-env-file', {});
      return null;
    }
    envFile = candidate;
  }

  const timeoutMs =
    typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs) && raw.timeoutMs >= 5_000
      ? Math.min(Math.floor(raw.timeoutMs), 600_000)
      : DEFAULT_TIMEOUT_MS;
  return {
    enabled: true,
    command: resolvedCommand,
    script: resolvedScript,
    ...(envFile ? { envFile } : {}),
    trackedAddresses: [...new Set(trackedAddresses)],
    catchUpOnStart: raw.catchUpOnStart !== false,
    timeoutMs,
  };
}

export function parseMailReceivedPayload(payload: unknown): ParsedMailReceivedEvent | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const root = payload as Record<string, unknown>;
  const header =
    root.header && typeof root.header === 'object' && !Array.isArray(root.header)
      ? (root.header as Record<string, unknown>)
      : undefined;
  const eventObj =
    root.event && typeof root.event === 'object' && !Array.isArray(root.event)
      ? (root.event as Record<string, unknown>)
      : root;

  const rawAddress = eventObj.mail_address ?? eventObj.mailAddress;
  const rawMessageId = eventObj.message_id ?? eventObj.messageId;
  if (typeof rawAddress !== 'string' || typeof rawMessageId !== 'string') return null;

  const mailAddress = rawAddress.trim().toLowerCase();
  const messageId = rawMessageId.trim();
  if (!mailAddress.includes('@') || !SAFE_ARG_RE.test(mailAddress)) return null;
  if (!messageId || !SAFE_ARG_RE.test(messageId)) return null;

  const rawEventId = header?.event_id ?? root.event_id;
  const eventId = typeof rawEventId === 'string' && rawEventId.trim() ? rawEventId.trim() : undefined;
  return { ...(eventId ? { eventId } : {}), mailAddress, messageId };
}

function extractSafeOutcome(stdout: string): string | undefined {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const candidate = parsed.outcome ?? parsed.status;
    if (typeof candidate === 'string' && SAFE_OUTCOME_RE.test(candidate)) {
      return candidate;
    }
  } catch {
    /* ignore non-JSON output */
  }
  return undefined;
}

function terminateProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid && process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      /* fallback to direct child signal */
    }
  }
  try {
    child.kill(signal);
  } catch {
    /* already gone */
  }
}

export interface MailNotifyBridgeDeps {
  channel: Pick<LarkChannel, 'onRawEvent'>;
  configPath: string;
  runner?: MailNotifyRunner;
  maxQueueLength?: number;
  killGraceMs?: number;
  shutdownGraceMs?: number;
  retryDelayMs?: number;
}

interface QueuedEventJob {
  kind: 'event';
  args: string[];
  corrId: string;
  claimKeys: string[];
  attempt: number;
}

interface QueuedCatchUpJob {
  kind: 'catchup';
  args: string[];
  corrId: string;
  reason: string;
}

type QueuedJob = QueuedEventJob | QueuedCatchUpJob;

export class MailNotifyBridge {
  private readonly config: MailNotifyConfig | null;
  private readonly tracked: Set<string>;
  private readonly shared: SharedProfileState;
  private readonly queue: QueuedEventJob[] = [];
  private readonly maxQueueLength: number;
  private readonly killGraceMs: number;
  private readonly shutdownGraceMs: number;
  private readonly retryDelayMs: number;
  private readonly retryTimers = new Map<ReturnType<typeof setTimeout>, QueuedEventJob>();

  private unsubscribe?: () => void;
  private activeAbort?: AbortController;
  private drainScheduled = false;
  private draining = false;
  private drainPromise: Promise<void> | null = null;
  private catchUpPendingReason: string | null = null;
  private catchUpRunning = false;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;

  constructor(private readonly deps: MailNotifyBridgeDeps) {
    this.config = loadMailNotifyConfig(deps.configPath);
    this.tracked = new Set(this.config?.trackedAddresses ?? []);
    let scopeKey = resolve(deps.configPath);
    try {
      scopeKey = realpathSync(deps.configPath);
    } catch {
      /* fallback to resolved path */
    }
    this.shared = getSharedProfileState(scopeKey);
    this.maxQueueLength = Math.max(1, deps.maxQueueLength ?? MAX_QUEUE_LENGTH);
    this.killGraceMs = Math.max(50, deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
    this.shutdownGraceMs = Math.max(50, deps.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS);
    this.retryDelayMs = Math.max(10, deps.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  }

  get enabled(): boolean {
    return this.config !== null;
  }

  attach(): void {
    if (!this.config || this.unsubscribe || this.disposed) return;
    this.unsubscribe = this.deps.channel.onRawEvent(MAIL_RECEIVED_EVENT, (payload) => {
      // Strictly non-blocking: bounded parse + queue admission only; work starts on next tick.
      this.handleRawEvent(payload);
    });
    log.info('mail-notify', 'attached', {
      trackedCount: this.tracked.size,
      catchUpOnStart: this.config.catchUpOnStart,
    });
  }

  triggerStartupCatchUp(): void {
    if (!this.config || !this.config.catchUpOnStart || this.disposed) return;
    this.requestCatchUp('startup');
  }

  requestCatchUp(reason: string): void {
    if (!this.config || this.disposed) return;
    // Coalesce multiple reconnect/overflow catch-up requests into at most 1 active + 1 pending.
    this.catchUpPendingReason = reason;
    this.scheduleDrain();
  }

  handleRawEvent(payload: unknown): boolean {
    if (!this.config || this.disposed) return false;
    const parsed = parseMailReceivedPayload(payload);
    if (!parsed) {
      log.warn('mail-notify', 'unparseable-event', {});
      return false;
    }
    if (!this.tracked.has(parsed.mailAddress)) {
      log.info('mail-notify', 'ignored-untracked', {
        corrId: opaqueId(parsed.mailAddress),
      });
      return false;
    }

    const dedupKey = `${parsed.mailAddress}:${parsed.messageId}`;
    const claimKeys = parsed.eventId ? [dedupKey, `evt:${parsed.eventId}`] : [dedupKey];
    if (
      claimKeys.some(
        (key) => this.shared.completedKeys.has(key) || this.shared.inFlightKeys.has(key),
      )
    ) {
      log.info('mail-notify', 'duplicate', { corrId: opaqueId(dedupKey) });
      return false;
    }

    if (this.queue.length >= this.maxQueueLength) {
      // Never mark dropped events as handled; schedule a coalesced catch-up outside the full queue.
      log.warn('mail-notify', 'queue-full-drop', { corrId: opaqueId(dedupKey) });
      this.catchUpPendingReason = 'queue-overflow';
      this.scheduleDrain();
      return false;
    }

    for (const key of claimKeys) {
      this.shared.inFlightKeys.add(key);
    }

    const corrId = opaqueId(dedupKey);
    this.queue.push({
      kind: 'event',
      args: [this.config.script, '--handle-email-event', parsed.mailAddress, parsed.messageId],
      corrId,
      claimKeys,
      attempt: 0,
    });
    log.info('mail-notify', 'queued', { corrId });
    this.scheduleDrain();
    return true;
  }

  private rememberCompleted(keys: string[]): void {
    for (const key of keys) {
      this.shared.inFlightKeys.delete(key);
      this.shared.completedKeys.add(key);
      if (this.shared.completedKeys.size > MAX_SEEN_KEYS) {
        const oldest = this.shared.completedKeys.values().next().value;
        if (oldest !== undefined) this.shared.completedKeys.delete(oldest);
      }
    }
  }

  private releaseClaims(keys: string[]): void {
    for (const key of keys) {
      this.shared.inFlightKeys.delete(key);
    }
  }

  private hasPendingWork(): boolean {
    return this.queue.length > 0 || (this.catchUpPendingReason !== null && !this.catchUpRunning);
  }

  private scheduleDrain(): void {
    if (this.disposed || this.draining || this.drainScheduled) return;
    if (!this.hasPendingWork()) return;
    this.drainScheduled = true;
    setImmediate(() => {
      this.drainScheduled = false;
      if (this.disposed || this.draining || !this.hasPendingWork()) return;
      this.draining = true;
      const p = this.drain().catch((err) => {
        log.warn('mail-notify', 'drain-unexpected-error', {
          errorCode: safeErrorCode(err),
        });
      });
      this.drainPromise = p;
      void p.finally(() => {
        if (this.drainPromise === p) this.drainPromise = null;
        this.draining = false;
        if (!this.disposed && this.hasPendingWork()) {
          this.scheduleDrain();
        }
      });
    });
  }

  private nextJob(): QueuedJob | null {
    const eventJob = this.queue.shift();
    if (eventJob) return eventJob;
    if (this.catchUpPendingReason !== null && !this.catchUpRunning && this.config) {
      const reason = this.catchUpPendingReason;
      this.catchUpPendingReason = null;
      this.catchUpRunning = true;
      return {
        kind: 'catchup',
        args: [this.config.script, '--live'],
        corrId: opaqueId(`catchup:${reason}:${Date.now()}`),
        reason,
      };
    }
    return null;
  }

  private async prepareEnv(): Promise<Record<string, string>> {
    if (!this.config) {
      throw new Error('mail-notify-not-configured');
    }
    if (this.config.envFile) {
      const fileEnv = await loadEnvFileAsync(this.config.envFile);
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (typeof v === 'string' && SAFE_BASE_ENV_KEYS.has(k)) {
          env[k] = v;
        }
      }
      Object.assign(env, fileEnv);
      return env;
    }
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === 'string') env[k] = v;
    }
    return env;
  }

  private async runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.shared.execChain;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.shared.execChain = prev.then(() => gate, () => gate);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private scheduleRetry(job: QueuedEventJob): void {
    if (this.disposed) {
      this.releaseClaims(job.claimKeys);
      return;
    }
    if (job.attempt >= MAX_EVENT_RETRIES) {
      this.releaseClaims(job.claimKeys);
      this.catchUpPendingReason = 'retry-exhausted';
      this.scheduleDrain();
      return;
    }
    const nextJob: QueuedEventJob = { ...job, attempt: job.attempt + 1 };
    const timer = setTimeout(() => {
      this.retryTimers.delete(timer);
      if (this.disposed) {
        this.releaseClaims(nextJob.claimKeys);
        return;
      }
      if (this.queue.length >= this.maxQueueLength) {
        this.releaseClaims(nextJob.claimKeys);
        this.catchUpPendingReason = 'retry-queue-full';
        this.scheduleDrain();
        return;
      }
      this.queue.push(nextJob);
      this.scheduleDrain();
    }, this.retryDelayMs);
    timer.unref();
    this.retryTimers.set(timer, nextJob);
  }

  private async drain(): Promise<void> {
    while (!this.disposed) {
      const job = this.nextJob();
      if (!job) break;
      if (!this.config) {
        if (job.kind === 'event') this.releaseClaims(job.claimKeys);
        if (job.kind === 'catchup') this.catchUpRunning = false;
        break;
      }
      const timeoutMs = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      let succeeded = false;
      let deferredToDurableQueue = false;
      try {
        const res = await this.runSerialized(async () => {
          if (this.disposed) {
            return { code: 143, stdout: '', stderr: '', cancelled: true } as MailNotifyRunResult;
          }
          const abort = new AbortController();
          this.activeAbort = abort;
          try {
            const env = await this.prepareEnv();
            if (this.disposed || abort.signal.aborted) {
              return { code: 143, stdout: '', stderr: '', cancelled: true } as MailNotifyRunResult;
            }
            const run = this.deps.runner ?? ((a, e, t, s) => this.spawnCommand(a, e, t, s));
            return await run(job.args, env, timeoutMs, abort.signal);
          } finally {
            if (this.activeAbort === abort) this.activeAbort = undefined;
          }
        });

        const ok = res.code === 0 && !res.timedOut && !res.cancelled;
        // Exit 75 (EX_TEMPFAIL) and 76 (blocked_config) signal the handler durably persisted a backed-off retry job.
        const deferred = (res.code === 75 || res.code === 76) && !res.timedOut && !res.cancelled;
        if (ok) {
          succeeded = true;
          const outcome = extractSafeOutcome(res.stdout);
          log.info('mail-notify', 'completed', {
            kind: job.kind,
            corrId: job.corrId,
            ...(outcome ? { outcome } : {}),
          });
        } else if (deferred) {
          deferredToDurableQueue = true;
          const outcome = extractSafeOutcome(res.stdout);
          log.info('mail-notify', 'deferred', {
            kind: job.kind,
            corrId: job.corrId,
            ...(outcome ? { outcome } : {}),
          });
        } else if (res.cancelled) {
          log.info('mail-notify', 'cancelled', {
            kind: job.kind,
            corrId: job.corrId,
          });
        } else {
          log.warn('mail-notify', 'command-failed', {
            kind: job.kind,
            corrId: job.corrId,
            code: res.code,
            timedOut: Boolean(res.timedOut),
            ...(job.kind === 'event' ? { attempt: job.attempt } : {}),
          });
        }
      } catch (err) {
        log.warn('mail-notify', 'dispatch-error', {
          kind: job.kind,
          corrId: job.corrId,
          errorCode: safeErrorCode(err),
        });
      } finally {
        if (job.kind === 'catchup') {
          this.catchUpRunning = false;
        }
      }

      if (job.kind === 'event') {
        if (succeeded) {
          this.rememberCompleted(job.claimKeys);
        } else if (this.disposed || deferredToDurableQueue) {
          this.releaseClaims(job.claimKeys);
        } else {
          this.scheduleRetry(job);
        }
      }
    }
  }

  private spawnCommand(
    args: string[],
    env: Record<string, string>,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<MailNotifyRunResult> {
    const command = this.config!.command;
    const killGraceMs = this.killGraceMs;
    const shutdownGraceMs = this.shutdownGraceMs;

    return new Promise((resolvePromise) => {
      if (signal.aborted) {
        resolvePromise({ code: 143, stdout: '', stderr: '', cancelled: true });
        return;
      }

      const child = spawn(command, args, {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        detached: process.platform !== 'win32',
      });

      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;
      let cancelled = false;
      let childClosed = false;
      let exitCodeSeen = 1;
      let groupWatcher: ReturnType<typeof setInterval> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let hardSettleTimer: ReturnType<typeof setTimeout> | undefined;

      const isProcessGroupAlive = (): boolean => {
        const pid = child.pid;
        if (!pid || process.platform === 'win32') return false;
        try {
          process.kill(-pid, 0);
          return true;
        } catch (err) {
          return (err as NodeJS.ErrnoException).code === 'EPERM';
        }
      };

      const finish = (code: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        if (hardSettleTimer) clearTimeout(hardSettleTimer);
        if (groupWatcher) clearInterval(groupWatcher);
        signal.removeEventListener('abort', onAbort);
        child.stdout?.destroy();
        child.stderr?.destroy();
        const finalCode = timedOut ? 124 : cancelled ? 143 : code;
        resolvePromise({ code: finalCode, stdout, stderr, timedOut, cancelled });
      };

      const escalateTermination = (graceMs: number, exitCode: number) => {
        terminateProcessTree(child, 'SIGTERM');
        // Keep escalation timers referenced until process-group termination finishes
        // so Node cannot exit early before SIGKILL reaps redirected descendants.
        if (!groupWatcher && process.platform !== 'win32' && child.pid) {
          groupWatcher = setInterval(() => {
            if (childClosed && !isProcessGroupAlive()) {
              finish(exitCode);
            }
          }, 25);
        }
        if (!killTimer) {
          killTimer = setTimeout(() => {
            terminateProcessTree(child, 'SIGKILL');
            if (childClosed && !isProcessGroupAlive()) {
              finish(exitCode);
            }
          }, graceMs);
        }
        if (!hardSettleTimer) {
          hardSettleTimer = setTimeout(() => {
            terminateProcessTree(child, 'SIGKILL');
            finish(exitCode);
          }, graceMs + 500);
        }
      };

      const onAbort = () => {
        if (settled) return;
        cancelled = true;
        escalateTermination(shutdownGraceMs, 143);
      };
      signal.addEventListener('abort', onAbort, { once: true });

      const timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        stderr += '\nmail-notify command timed out';
        escalateTermination(killGraceMs, 124);
      }, timeoutMs);
      timeoutTimer.unref();

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdout.length < 16_384) stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 16_384) stderr += chunk.toString('utf8');
      });
      child.on('error', (err) => {
        stderr += err.message;
        finish(1);
      });
      child.on('exit', (code) => {
        exitCodeSeen = typeof code === 'number' ? code : 1;
        // Bound pipe drain after immediate child exits so inherited descendant FDs cannot hang close forever.
        if (!settled && !hardSettleTimer) {
          hardSettleTimer = setTimeout(() => {
            terminateProcessTree(child, 'SIGKILL');
            finish(exitCodeSeen);
          }, Math.min(killGraceMs, 1_500));
          hardSettleTimer.unref();
        }
      });
      child.on('close', (code) => {
        childClosed = true;
        exitCodeSeen = typeof code === 'number' ? code : exitCodeSeen;
        // If terminating (timeout/dispose) and descendants in the process group are still alive
        // (e.g., redirected stdio + ignored SIGTERM), keep SIGKILL escalation running until group dies!
        if ((timedOut || cancelled) && isProcessGroupAlive()) {
          return;
        }
        finish(exitCodeSeen);
      });
    });
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposePromise = (async () => {
      this.disposed = true;
      this.unsubscribe?.();
      this.unsubscribe = undefined;
      this.catchUpPendingReason = null;

      for (const [timer, retryJob] of this.retryTimers.entries()) {
        clearTimeout(timer);
        this.releaseClaims(retryJob.claimKeys);
      }
      this.retryTimers.clear();

      // Release in-flight claims for unstarted queued jobs so a replacement bridge or next catch-up can process them.
      while (this.queue.length > 0) {
        const queued = this.queue.shift()!;
        this.releaseClaims(queued.claimKeys);
      }

      this.activeAbort?.abort();

      if (this.drainPromise) {
        await this.drainPromise.catch(() => undefined);
      }
    })();
    return this.disposePromise;
  }
}
