import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import qrcode from 'qrcode-terminal';
import { commitWechatOpenclawConfiguration, defaultWechatOpenclawConfigFile, readWechatOpenclawConfigSnapshot, wechatOpenclawAccountConfigFile, wechatOpenclawRoot, type WechatOpenclawConfig } from './config.js';

export interface WechatOpenclawLoginOptions {
  accountId?: string;
  allowUsers?: string[];
  workingDirectory?: string;
  cli?: string;
  backend?: 'tmux' | 'pty';
  model?: string;
  port?: number;
  configFile?: string;
  timeoutMs?: number;
  botType?: string;
}

const DEFAULT_TIMEOUT_MS = 8 * 60_000;
const DEFAULT_BOT_TYPE = '3';
const FIXED_BASE_URL = 'https://ilinkai.weixin.qq.com';
const CLIENT_VERSION = String((2 << 16) | (4 << 8) | 10); // mirrors @tencent-weixin/openclaw-weixin 2.4.10

function randomWechatUin(): string {
  return Buffer.from(String(randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64');
}

function requestHeaders(): Record<string, string> {
  return {
    'content-type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': randomWechatUin(),
    'iLink-App-Id': 'bot',
    'iLink-App-ClientVersion': CLIENT_VERSION,
  };
}

async function postJson<T>(endpoint: string, body: unknown, timeoutMs = 15000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(new URL(endpoint, `${FIXED_BASE_URL}/`), {
      method: 'POST', headers: requestHeaders(), body: JSON.stringify(body), signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`http_${res.status}`);
    return JSON.parse(text) as T;
  } finally { clearTimeout(timer); }
}

async function getJson<T>(endpoint: string, timeoutMs = 35000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(new URL(endpoint, `${FIXED_BASE_URL}/`), { headers: requestHeaders(), signal: controller.signal });
    const text = await res.text();
    if (!res.ok) throw new Error(`http_${res.status}`);
    return JSON.parse(text) as T;
  } finally { clearTimeout(timer); }
}

interface QrResponse { qrcode: string; qrcode_img_content: string }
interface StatusResponse {
  status: 'wait' | 'scaned' | 'confirmed' | 'expired' | 'scaned_but_redirect' | 'need_verifycode' | 'verify_code_blocked' | 'binded_redirect';
  bot_token?: string;
  ilink_bot_id?: string;
  baseurl?: string;
  ilink_user_id?: string;
  redirect_host?: string;
}

function promptLine(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  return new Promise(resolve => {
    let input = '';
    const onData = (chunk: Buffer | string) => {
      input += chunk.toString();
      if (input.includes('\n')) {
        process.stdin.removeListener('data', onData);
        process.stdin.pause();
        resolve(input.trim());
      }
    };
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
  });
}


function normalizeWechatAccountId(raw: string): string {
  return raw.trim().replace(/[^A-Za-z0-9_.:-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 128) || 'personal-wechat';
}

function safeLocalBotId(accountId: string): string {
  const slug = accountId.toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'personal';
  return `local_wechat_${slug}`;
}

function defaultPort(accountId: string): number {
  let hash = 0;
  for (const ch of accountId) hash = (hash * 33 + ch.charCodeAt(0)) % 1000;
  return 19100 + hash;
}

function printHelp(): void {
  console.log(`Usage: botmux wechat-openclaw login [--account <id>] [--allow-user <wechatUserId>] [--workdir <dir>] [--cli <cliId>] [--backend <tmux|pty>] [--model <model>] [--port <port>] [--config <file>] [--timeout-ms <ms>]

本地实验登录：直接使用 OpenClaw Weixin 插件同款 iLink 二维码协议完成扫码登录，保存 token 到 ~/.botmux/wechat/openclaw/credentials/，并生成 botmux wechat-openclaw 配置。
不会安装全局 openclaw，也不会把微信协议并入主 fleet。`);
}

export function parseWechatOpenclawLoginArgs(args: string[]): { ok: true; options: WechatOpenclawLoginOptions } | { ok: false; code: number } {
  if (args.includes('--help') || args.includes('-h')) { printHelp(); return { ok: false, code: 0 }; }
  const options: WechatOpenclawLoginOptions = { allowUsers: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--account') options.accountId = args[++i];
    else if (arg.startsWith('--account=')) options.accountId = arg.slice('--account='.length);
    else if (arg === '--allow-user') options.allowUsers!.push(args[++i]);
    else if (arg.startsWith('--allow-user=')) options.allowUsers!.push(arg.slice('--allow-user='.length));
    else if (arg === '--workdir' || arg === '--working-directory') options.workingDirectory = args[++i];
    else if (arg.startsWith('--workdir=')) options.workingDirectory = arg.slice('--workdir='.length);
    else if (arg === '--cli') options.cli = args[++i];
    else if (arg.startsWith('--cli=')) options.cli = arg.slice('--cli='.length);
    else if (arg === '--backend') options.backend = args[++i] as 'tmux' | 'pty';
    else if (arg.startsWith('--backend=')) options.backend = arg.slice('--backend='.length) as 'tmux' | 'pty';
    else if (arg === '--model') options.model = args[++i];
    else if (arg.startsWith('--model=')) options.model = arg.slice('--model='.length);
    else if (arg === '--port') options.port = Number(args[++i]);
    else if (arg.startsWith('--port=')) options.port = Number(arg.slice('--port='.length));
    else if (arg === '--config') options.configFile = args[++i];
    else if (arg.startsWith('--config=')) options.configFile = arg.slice('--config='.length);
    else if (arg === '--timeout-ms') options.timeoutMs = Number(args[++i]);
    else if (arg.startsWith('--timeout-ms=')) options.timeoutMs = Number(arg.slice('--timeout-ms='.length));
    else if (arg === '--bot-type') options.botType = args[++i];
    else if (arg.startsWith('--bot-type=')) options.botType = arg.slice('--bot-type='.length);
    else { console.error(`未知参数: ${arg}`); return { ok: false, code: 2 }; }
  }
  if (options.backend !== undefined && options.backend !== 'tmux' && options.backend !== 'pty') { console.error('--backend 必须是 tmux 或 pty'); return { ok: false, code: 2 }; }
  if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535)) { console.error('--port 无效'); return { ok: false, code: 2 }; }
  if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 10000 || options.timeoutMs > 1800000)) { console.error('--timeout-ms 必须在 10000 到 1800000 之间'); return { ok: false, code: 2 }; }
  return { ok: true, options };
}

export async function runWechatOpenclawLogin(args: string[]): Promise<number> {
  const parsed = parseWechatOpenclawLoginArgs(args);
  if (!parsed.ok) return parsed.code;
  const options = parsed.options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const botType = options.botType ?? DEFAULT_BOT_TYPE;
  console.log('[wechat-openclaw] 正在获取微信登录二维码…');
  const qr = await postJson<QrResponse>(`ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`, { local_token_list: [] });
  if (!qr.qrcode || !qr.qrcode_img_content) { console.error('[wechat-openclaw] 获取二维码失败'); return 1; }
  qrcode.generate(qr.qrcode_img_content, { small: true });
  console.log(`若二维码不可用，请打开链接：\n${qr.qrcode_img_content}`);
  console.log('[wechat-openclaw] 请用个人微信扫码，并在手机上确认。');

  const deadline = Date.now() + timeoutMs;
  let verifyCode: string | undefined;
  while (Date.now() < deadline) {
    let status: StatusResponse;
    try {
      const suffix = verifyCode ? `&verify_code=${encodeURIComponent(verifyCode)}` : '';
      status = await getJson<StatusResponse>(`ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qr.qrcode)}${suffix}`);
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') { status = { status: 'wait' }; }
      else { console.error(`[wechat-openclaw] 轮询二维码状态失败: ${error instanceof Error ? error.message : String(error)}`); return 1; }
    }
    if (status.status === 'wait') process.stdout.write('.');
    else if (status.status === 'scaned') process.stdout.write('\n[wechat-openclaw] 已扫码，请在手机上确认。\n');
    else if (status.status === 'need_verifycode') {
      verifyCode = await promptLine('\n需要输入手机上显示的配对码：');
    } else if (status.status === 'verify_code_blocked') {
      console.error('\n配对码多次错误，请稍后重试。'); return 1;
    } else if (status.status === 'expired') {
      console.error('\n二维码已过期，请重新运行 login。'); return 1;
    } else if (status.status === 'binded_redirect') {
      console.log('\n[wechat-openclaw] 该微信已连接过此 OpenClaw；本次未返回新 token。'); return 0;
    } else if (status.status === 'scaned_but_redirect') {
      console.log('\n[wechat-openclaw] 已扫码，服务器提示 IDC 跳转；继续等待确认。');
    } else if (status.status === 'confirmed') {
      if (!status.bot_token || !status.ilink_bot_id) { console.error('\n登录确认但未返回 token/accountId。'); return 1; }
      const accountId = normalizeWechatAccountId(options.accountId || status.ilink_bot_id);
      const root = wechatOpenclawRoot();
      const credentialsDir = join(root, 'credentials');
      mkdirSync(credentialsDir, { recursive: true, mode: 0o700 });
      const allowedUsers = [...new Set([...(options.allowUsers ?? []), ...(status.ilink_user_id ? [status.ilink_user_id] : [])].filter(Boolean))];
      const stateBase = join(root, accountId);
      const config: WechatOpenclawConfig = {
        accountId,
        displayName: '个人微信 OpenClaw',
        baseUrl: status.baseurl || FIXED_BASE_URL,
        tokenFile: join(credentialsDir, `${accountId}.token`),
        allowedUsers: allowedUsers.length ? allowedUsers : ['REPLACE_WITH_WECHAT_FRIEND_USER_ID'],
        allowUnknownUsers: true,
        managedCore: {
          botId: safeLocalBotId(accountId),
          cli: options.cli ?? 'codex',
          backend: options.backend ?? 'tmux',
          workingDirectory: resolve(options.workingDirectory ?? process.cwd()),
          stateDir: join(stateBase, 'core'),
          port: options.port ?? defaultPort(accountId),
          ...(options.model ? { model: options.model } : {}),
        },
      };
      const configFile = options.configFile ? resolve(options.configFile) : (options.accountId ? wechatOpenclawAccountConfigFile(accountId) : defaultWechatOpenclawConfigFile());
      // commit helper writes a random credential file; for local usability keep the stable tokenFile path too.
      writeFileSync(config.tokenFile!, status.bot_token, { mode: 0o600 });
      await commitWechatOpenclawConfiguration({ file: configFile, previous: readWechatOpenclawConfigSnapshot(configFile), config });
      console.log(`\n[wechat-openclaw] 登录成功，配置已写入：${configFile}`);
      console.log(`token 文件：${config.tokenFile}`);
      if (!options.allowUsers?.length) console.log('提示：当前 allowedUsers 默认只包含扫码用户；要自动回复好友，需要把好友 userId 加到 allowedUsers。');
      console.log('下一步：botmux wechat-openclaw start --config ' + configFile);
      return 0;
    }
    await new Promise(done => setTimeout(done, 1000));
  }
  console.error('\n[wechat-openclaw] 登录超时，请重试。');
  return 1;
}
