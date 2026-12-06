import { createInterface, type Interface } from 'node:readline';
import type { ChildProcess } from 'node:child_process';
import { spawnProcess } from '../platform/spawn';

export type RpcObject = Record<string, unknown>;
type RpcFailure = 'deadline' | 'closed' | 'remote' | 'protocol';

export class StdioRpcError extends Error {
  constructor(readonly kind: RpcFailure, readonly method: string, readonly nativeCode?: number) {
    super(kind === 'deadline' ? 'Native RPC timed out'
      : kind === 'closed' ? 'Native RPC closed'
        : kind === 'protocol' ? 'Invalid native RPC message'
          : nativeCode === undefined ? 'Native RPC failed' : `Native RPC failed (${nativeCode})`);
  }
}

export function rpcObject(value: unknown): RpcObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as RpcObject : {};
}

/** A private stdio client for native protocols. It never logs upstream envelopes. */
export class StdioRpc {
  readonly exited: Promise<void>;
  private readonly child: ChildProcess;
  private readonly lines: Interface;

  get pid(): number | undefined {
    return this.child.pid;
  }
  private readonly pending = new Map<number, {
    method: string;
    resolve(result: RpcObject): void;
    reject(error: Error): void;
    timer?: ReturnType<typeof setTimeout>;
  }>();
  private nextId = 0;
  private closed = false;

  constructor(
    command: string,
    args: readonly string[],
    options: { cwd: string; env?: NodeJS.ProcessEnv },
    onNotification?: (method: string, params: RpcObject) => void,
  ) {
    this.child = spawnProcess(command, args, { ...options, stdio: ['pipe', 'pipe', 'ignore'] });
    this.lines = createInterface({ input: this.child.stdout!, crlfDelay: Infinity });
    this.exited = new Promise(resolve => this.child.once('close', () => {
      this.close();
      resolve();
    }));
    this.child.once('error', () => this.close());
    this.child.stdin!.on('error', () => this.close());
    this.lines.on('line', line => {
      try {
        if (line.length > 8 * 1024 * 1024) throw new Error('RPC message too large');
        const packet = rpcObject(JSON.parse(line));
        if (typeof packet.method === 'string') {
          if (packet.id === undefined) onNotification?.(packet.method, rpcObject(packet.params));
          else this.write({
            id: packet.id,
            ...(packet.method === 'session/request_permission'
              ? { result: { outcome: { outcome: 'cancelled' } } }
              : { error: { code: -32601, message: 'Client method disabled' } }),
          });
          return;
        }
        if (typeof packet.id !== 'number') return;
        const req = this.pending.get(packet.id);
        if (!req) return;
        clearTimeout(req.timer);
        this.pending.delete(packet.id);
        const code = rpcObject(packet.error).code;
        if (packet.error) req.reject(new StdioRpcError('remote', req.method,
          typeof code === 'number' && Number.isSafeInteger(code) ? code : undefined));
        else if (!('result' in packet)) req.reject(new StdioRpcError('protocol', req.method));
        else req.resolve(rpcObject(packet.result));
      } catch {
        this.close('protocol');
      }
    });
  }

  /** Pass null only for a request whose liveness is managed by the adapter. */
  request(method: string, params: RpcObject = {}, timeoutMs: number | null = 12_000, onWritten?: () => void): Promise<RpcObject> {
    if (this.closed) return Promise.reject(new StdioRpcError('closed', method));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs === null ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new StdioRpcError('deadline', method));
        this.close();
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      if (!this.write({ id, method, params })) this.close();
      else onWritten?.();
    });
  }

  notify(method: string, params: RpcObject = {}): boolean {
    return this.write({ method, params });
  }

  close(reason: 'closed' | 'protocol' = 'closed'): void {
    if (this.closed) return;
    this.closed = true;
    this.lines.close();
    this.child.stdin?.end();
    for (const { method, reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new StdioRpcError(reason, method));
    }
    this.pending.clear();
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill('SIGTERM');
      const timer = setTimeout(() => this.child.kill('SIGKILL'), 1_000);
      timer.unref();
      this.child.once('close', () => clearTimeout(timer));
    }
  }

  private write(value: RpcObject): boolean {
    if (this.closed || !this.child.stdin?.writable) return false;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`);
    return true;
  }
}
