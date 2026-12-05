import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { constants, existsSync, mkdirSync, openSync, closeSync, fstatSync, readFileSync, unlinkSync } from 'node:fs';
import { atomicWriteFileSync } from '../../utils/atomic-write.js';
import { withFileLock } from '../../utils/file-lock.js';
import { CORE_ONLY_BACKENDS, validateCoreOnlyBotProfile, type CoreOnlyBotProfile } from '../../core/core-only-bot-profile.js';
import { parseBotConfigsFromText } from '../../bot-registry.js';
import type { BackendType } from '../../adapters/backend/types.js';

export interface WechatOpenclawManagedCoreSettings {
  botId: string;
  cli: string;
  backend: BackendType;
  workingDirectory: string;
  model?: string;
  port: number;
  stateDir: string;
  botConfig?: CoreOnlyBotProfile;
}

export interface WechatOpenclawConfig {
  accountId: string;
  displayName?: string;
  baseUrl: string;
  cdnBaseUrl?: string;
  tokenEnv?: string;
  tokenFile?: string;
  pollIntervalMs?: number;
  longPollTimeoutMs?: number;
  allowedUsers: string[];
  /** Local experiment switch: accept private messages from users not yet listed in allowedUsers. */
  allowUnknownUsers?: boolean;
  blockedUsers?: string[];
  role?: { content: string; injectMode: 'every' | 'once' };
  stateDir?: string;
  managedCore: WechatOpenclawManagedCoreSettings;
}

export function wechatOpenclawRoot(): string {
  return join(homedir(), '.botmux', 'wechat', 'openclaw');
}

export function defaultWechatOpenclawConfigFile(): string {
  return join(wechatOpenclawRoot(), 'config.json');
}

function accountPathSegment(accountId: string): string {
  return accountId.replace(/[^A-Za-z0-9_.:-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 128) || 'personal-wechat';
}

export function wechatOpenclawAccountsRoot(): string {
  return join(wechatOpenclawRoot(), 'accounts');
}

export function wechatOpenclawAccountConfigFile(accountId: string): string {
  return join(wechatOpenclawAccountsRoot(), accountPathSegment(accountId), 'config.json');
}

export function wechatOpenclawPidFile(configFile: string): string {
  return join(dirname(resolve(configFile)), 'gateway.pid');
}

export function wechatOpenclawLogFile(configFile: string): string {
  return join(dirname(resolve(configFile)), 'gateway.log');
}

export function wechatOpenclawConfigId(file: string): string {
  return createHash('sha256').update(resolve(file)).digest('hex');
}

export function wechatOpenclawStateFile(config: WechatOpenclawConfig, configFile: string): string {
  return join(config.stateDir ? resolve(config.stateDir) : join(dirname(resolve(configFile)), 'state'), 'state.json');
}

export function parseWechatOpenclawConfig(raw: unknown): WechatOpenclawConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('配置必须为 JSON 对象');
  const value = raw as Record<string, unknown>;
  if (typeof value.accountId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(value.accountId)) throw new Error('accountId 无效');
  if (typeof value.baseUrl !== 'string') throw new Error('baseUrl 无效');
  try {
    const url = new URL(value.baseUrl);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
  } catch { throw new Error('baseUrl 无效'); }
  if (value.cdnBaseUrl !== undefined) {
    if (typeof value.cdnBaseUrl !== 'string') throw new Error('cdnBaseUrl 无效');
    try {
      const url = new URL(value.cdnBaseUrl);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
    } catch { throw new Error('cdnBaseUrl 无效'); }
  }
  if (Boolean(value.tokenEnv) === Boolean(value.tokenFile)) throw new Error('配置必须指定唯一 token 来源（环境变量或本地文件）');
  if (value.tokenEnv !== undefined && (typeof value.tokenEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value.tokenEnv))) throw new Error('token 环境变量名称无效');
  if (value.tokenFile !== undefined && (typeof value.tokenFile !== 'string' || !value.tokenFile.startsWith('/'))) throw new Error('tokenFile 必须为绝对路径');
  if (!Array.isArray(value.allowedUsers) || !value.allowedUsers.length || value.allowedUsers.some(item => typeof item !== 'string' || !item.trim() || item === '*')) throw new Error('allowedUsers 必须显式列出微信 userId，不能使用通配符');
  if (value.allowUnknownUsers !== undefined && typeof value.allowUnknownUsers !== 'boolean') throw new Error('allowUnknownUsers 必须为 boolean');
  if (value.blockedUsers !== undefined && (!Array.isArray(value.blockedUsers) || value.blockedUsers.some(item => typeof item !== 'string' || !item.trim() || item === '*'))) throw new Error('blockedUsers 无效');
  if ((value.allowedUsers as string[]).every(user => (value.blockedUsers as string[] | undefined)?.includes(user))) throw new Error('必须保留至少一个未被屏蔽的授权用户');
  if (value.stateDir !== undefined && (typeof value.stateDir !== 'string' || !value.stateDir.startsWith('/'))) throw new Error('stateDir 必须为绝对路径');
  if (value.displayName !== undefined && (typeof value.displayName !== 'string' || value.displayName.length > 100 || /[\x00-\x1f]/.test(value.displayName))) throw new Error('机器人显示名称无效');
  if (value.role !== undefined) {
    const role = value.role as Record<string, unknown>;
    if (!role || typeof role !== 'object' || Array.isArray(role)
      || Object.keys(role).some(key => !['content', 'injectMode'].includes(key))
      || typeof role.content !== 'string' || role.content.length > 100000 || role.content.includes('\0')
      || !['every', 'once'].includes(String(role.injectMode))) throw new Error('角色配置无效');
  }
  const pollIntervalMs = value.pollIntervalMs === undefined ? undefined : Number(value.pollIntervalMs);
  if (pollIntervalMs !== undefined && (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 200 || pollIntervalMs > 60000)) throw new Error('pollIntervalMs 无效');
  const longPollTimeoutMs = value.longPollTimeoutMs === undefined ? undefined : Number(value.longPollTimeoutMs);
  if (longPollTimeoutMs !== undefined && (!Number.isSafeInteger(longPollTimeoutMs) || longPollTimeoutMs < 1000 || longPollTimeoutMs > 120000)) throw new Error('longPollTimeoutMs 无效');
  const core = value.managedCore;
  if (!core || typeof core !== 'object' || Array.isArray(core)) throw new Error('托管 core 配置无效');
  const c = core as Record<string, unknown>;
  if (typeof c.cli !== 'string' || !/^[a-z][a-z0-9-]*$/.test(c.cli)
    || !(CORE_ONLY_BACKENDS as readonly unknown[]).includes(c.backend)
    || !Number.isInteger(c.port) || (c.port as number) < 1 || (c.port as number) > 65535
    || typeof c.botId !== 'string' || !/^local_[a-z0-9_-]+$/.test(c.botId)
    || typeof c.workingDirectory !== 'string' || !c.workingDirectory.startsWith('/')
    || typeof c.stateDir !== 'string' || !c.stateDir.startsWith('/')) throw new Error('托管 core 配置无效');
  const result = { ...value } as unknown as WechatOpenclawConfig;
  if (c.botConfig !== undefined) {
    const profile = validateCoreOnlyBotProfile(c.botConfig);
    const normalized = parseBotConfigsFromText(JSON.stringify([{ ...profile, larkAppId: c.botId, apiOnly: true, cliId: c.cli, model: c.model, backendType: c.backend }]))[0];
    const canonical: CoreOnlyBotProfile = {};
    for (const key of Object.keys(profile) as (keyof CoreOnlyBotProfile)[]) {
      const next = (normalized as unknown as Record<string, unknown>)[key];
      if (next !== undefined) canonical[key] = next;
    }
    result.managedCore = { ...result.managedCore, botConfig: canonical };
  }
  return result;
}

export class WechatOpenclawTokenEnvMissingError extends Error {
  constructor(readonly variable: string) { super('未设置配置指定的 token 环境变量'); this.name = 'WechatOpenclawTokenEnvMissingError'; }
}

export function readWechatOpenclawTokenFile(path: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077) !== 0 || stat.size > 8192) throw new Error('unsafe');
    const token = readFileSync(fd, 'utf8').trim();
    if (!token || token.includes('\n') || token.includes('\r')) throw new Error('invalid');
    return token;
  } catch {
    throw new Error('无法读取安全 token 文件：必须为当前用户可读、权限0600的普通文件');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function loadWechatOpenclawToken(config: WechatOpenclawConfig, env: NodeJS.ProcessEnv = process.env): string {
  if (config.tokenFile) return readWechatOpenclawTokenFile(config.tokenFile);
  const token = config.tokenEnv ? env[config.tokenEnv] : undefined;
  if (!token?.trim()) throw config.tokenEnv ? new WechatOpenclawTokenEnvMissingError(config.tokenEnv) : new Error('未设置配置指定的 token 环境变量');
  return token.trim();
}

export function readWechatOpenclawConfigSnapshot(file: string): string | undefined {
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
}

export async function commitWechatOpenclawConfiguration(options: {
  file: string;
  previous: string | undefined;
  config: WechatOpenclawConfig;
  newToken?: string;
  write?: typeof atomicWriteFileSync;
}): Promise<void> {
  const { file, previous } = options;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  await withFileLock(file, async () => {
    if (readWechatOpenclawConfigSnapshot(file) !== previous) throw new Error('配置已被另一个进程修改，请重试');
    const write = options.write ?? atomicWriteFileSync;
    let generated: string | undefined;
    const config = { ...options.config };
    try {
      if (options.newToken !== undefined) {
        if (!options.newToken.trim() || options.newToken.includes('\n') || options.newToken.includes('\r') || Buffer.byteLength(options.newToken) > 8192) throw new Error('token 格式无效');
        const credentials = join(dirname(file), 'credentials');
        mkdirSync(credentials, { recursive: true, mode: 0o700 });
        generated = join(credentials, `${randomUUID()}.token`);
        write(generated, options.newToken, { mode: 0o600, durable: true, followTargetSymlink: false });
        delete config.tokenEnv;
        config.tokenFile = generated;
      }
      const normalized = parseWechatOpenclawConfig(config);
      write(file, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600, durable: true, followTargetSymlink: false });
    } catch (error) {
      let referenced = false;
      try { referenced = JSON.parse(readFileSync(file, 'utf8')).tokenFile === generated; } catch { /* old/absent config */ }
      if (generated && !referenced) {
        try { unlinkSync(generated); } catch { /* best effort */ }
      }
      throw error;
    }
  }, { maxWaitMs: 100 });
}
