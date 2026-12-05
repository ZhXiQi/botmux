import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isStandaloneBinary, resolveEntrySpawn } from '../../core/self-spawn.js';
import { NATIVE_GATEWAY_CORE_CREDENTIAL_ENV } from '../../core/native-gateway-credential.js';
import type { WechatOpenclawConfig } from './config.js';
import { wechatOpenclawManagedCoreEnvironment } from './managed-core-env.js';

export interface WechatOpenclawManagedCoreHandle { stop(): Promise<void>; readonly credential: string }
export interface WechatOpenclawManagedCoreOptions {
  onExit?: (code: number | null) => void;
  signal?: AbortSignal;
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  env?: NodeJS.ProcessEnv;
  startupTimeoutMs?: number;
  shutdownTimeoutMs?: number;
}

const STARTUP_TIMEOUT_MS = 60000;
const SHUTDOWN_TIMEOUT_MS = 10000;

async function checkPort(port: number): Promise<void> {
  for (const host of ['127.0.0.1', '0.0.0.0']) {
    await new Promise<void>((done, reject) => {
      const server = createServer();
      server.once('error', () => reject(new Error('微信 OpenClaw core 端口已占用或不可用')));
      server.listen({ host, port, exclusive: true }, () => server.close(error => error ? reject(error) : done()));
    });
  }
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(done => {
    const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', finish); done(); };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

export class WechatOpenclawManagedCoreSettingsError extends Error {
  constructor(message: string) { super(message); this.name = 'WechatOpenclawManagedCoreSettingsError'; }
}

function assertManagedCoreSettings(config: Pick<WechatOpenclawConfig, 'managedCore'>): void {
  const settings = config.managedCore;
  if (!Number.isInteger(settings.port) || settings.port < 1 || settings.port > 65535 || !/^local_[A-Za-z0-9._-]+$/.test(settings.botId)) {
    throw new WechatOpenclawManagedCoreSettingsError('托管微信 OpenClaw core 端口或身份无效');
  }
}

export function resolveWechatOpenclawCoreEntry(moduleUrl: string = import.meta.url): { command: string; args: string[] } {
  const moduleFile = fileURLToPath(moduleUrl);
  const buildRoot = resolve(dirname(moduleFile), '..', '..');
  const entry = resolveEntrySpawn('core-only', buildRoot);
  if (isStandaloneBinary() || !moduleFile.endsWith('.ts')) return entry;
  const script = entry.args[entry.args.length - 1].replace(/\.js$/, '.ts');
  // @ts-ignore Bun global is absent under Node.
  const bun = typeof Bun !== 'undefined';
  const loader = bun ? [] : ['--import', createRequire(moduleUrl).resolve('tsx')];
  return { command: entry.command, args: [...loader, script] };
}

export async function startWechatOpenclawManagedCore(
  config: Pick<WechatOpenclawConfig, 'managedCore'>,
  options: WechatOpenclawManagedCoreOptions = {},
): Promise<WechatOpenclawManagedCoreHandle> {
  assertManagedCoreSettings(config);
  const settings = config.managedCore;
  if (options.signal?.aborted) throw new Error('微信 OpenClaw core 启动已取消');
  await checkPort(settings.port);
  if (options.signal?.aborted) throw new Error('微信 OpenClaw core 启动已取消');
  const env = wechatOpenclawManagedCoreEnvironment(config, options.env ?? process.env);
  const credential = randomBytes(32).toString('base64url');
  env[NATIVE_GATEWAY_CORE_CREDENTIAL_ENV] = credential;
  const entry = resolveWechatOpenclawCoreEntry();
  const child = (options.spawn ?? spawn)(entry.command, entry.args, { cwd: settings.workingDirectory, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let exited = child.exitCode !== null || child.signalCode !== null;
  let stopping = false;
  let ready = false;
  let stopPromise: Promise<void> | undefined;
  let exitedResolve!: () => void;
  const exit = new Promise<void>(done => { exitedResolve = done; });
  let readyResolve!: () => void;
  let readyReject!: (error: Error) => void;
  const readiness = new Promise<void>((done, reject) => { readyResolve = done; readyReject = reject; });
  const markReady = () => { if (!ready) { ready = true; readyResolve(); } };
  const scanReady = (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    if (text.includes('Core-only service ready') || text.includes('[core-only] listening on')) markReady();
  };
  child.stdout?.on('data', (chunk: Buffer) => { scanReady(chunk); writeSync(1, chunk); });
  child.stderr?.on('data', (chunk: Buffer) => { writeSync(2, chunk); });
  child.once('error', error => { readyReject(error); });
  child.once('exit', code => {
    exited = true;
    exitedResolve();
    if (!ready && !stopping) readyReject(new Error('微信 OpenClaw core 在就绪前退出'));
    if (!stopping) options.onExit?.(code);
  });
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopping = true;
    readyReject(new Error('微信 OpenClaw core 启动已取消'));
    options.signal?.removeEventListener('abort', abort);
    stopPromise = (async () => {
      if (exited) return;
      child.kill('SIGTERM');
      await Promise.race([exit, pause(options.shutdownTimeoutMs ?? SHUTDOWN_TIMEOUT_MS)]);
      if (!exited) child.kill('SIGKILL');
      await Promise.race([exit, pause(2000)]);
    })();
    return stopPromise;
  };
  const abort = () => { void stop().catch(() => {}); };
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  const timeout = setTimeout(() => readyReject(new Error('微信 OpenClaw core 就绪超时')), options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS);
  try {
    await readiness;
    if (stopping || exited) throw new Error('微信 OpenClaw core 启动已取消');
    return { stop, credential };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
