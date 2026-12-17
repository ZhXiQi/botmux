import { spawn, type StdioOptions } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCliSpawn } from '../../core/self-spawn.js';
import { wechatOpenclawAccountConfigFile, wechatOpenclawAccountsRoot, wechatOpenclawLogFile, wechatOpenclawPidFile } from './config.js';

function usage(): void {
  console.log(`Usage:
  botmux wechat-openclaw start --account <id>|--config <file>
  botmux wechat-openclaw run --account <id>|--config <file>
  botmux wechat-openclaw stop --account <id>|--config <file>
  botmux wechat-openclaw halt --account <id>|--config <file>
  botmux wechat-openclaw status [--account <id>|--config <file>]

本地实验多账号生命周期；不接入 botmux fleet。`);
}

function parseTarget(args: string[]): { help?: boolean; accountId?: string; configFile?: string; code?: number } {
  const out: { help?: boolean; accountId?: string; configFile?: string; code?: number } = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--account') out.accountId = args[++i];
    else if (arg.startsWith('--account=')) out.accountId = arg.slice('--account='.length);
    else if (arg === '--config') out.configFile = args[++i];
    else if (arg.startsWith('--config=')) out.configFile = arg.slice('--config='.length);
    else { console.error(`未知参数: ${arg}`); out.code = 2; }
  }
  if (out.accountId && out.configFile) { console.error('--account 和 --config 只能二选一'); out.code = 2; }
  return out;
}

function configFromTarget(target: { accountId?: string; configFile?: string }): string | undefined {
  return target.configFile ? resolve(target.configFile) : target.accountId ? wechatOpenclawAccountConfigFile(target.accountId) : undefined;
}

function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function readPid(file: string): number | undefined {
  try { const pid = Number(readFileSync(file, 'utf8').trim()); return Number.isSafeInteger(pid) ? pid : undefined; } catch { return undefined; }
}

function cliArgsForGateway(configFile: string): { command: string; args: string[] } {
  const cli = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'cli.js');
  return resolveCliSpawn(cli, ['wechat-openclaw', '--config', configFile]);
}

export async function runWechatOpenclawStart(args: string[]): Promise<number> {
  const target = parseTarget(args); if (target.help) { usage(); return 0; } if (target.code) return target.code;
  const configFile = configFromTarget(target);
  if (!configFile) { console.error('start 需要 --account 或 --config'); return 2; }
  if (!existsSync(configFile)) { console.error(`未找到配置：${configFile}`); return 2; }
  const pidFile = wechatOpenclawPidFile(configFile), logFile = wechatOpenclawLogFile(configFile);
  const oldPid = readPid(pidFile);
  if (oldPid && alive(oldPid)) { console.log(`已在运行 pid=${oldPid}`); return 0; }
  mkdirSync(dirname(logFile), { recursive: true, mode: 0o700 });
  const out = openSync(logFile, 'a', 0o600);
  let child: ReturnType<typeof spawn>;
  try {
    const stdio: StdioOptions = ['ignore', out, out];
    const plan = cliArgsForGateway(configFile);
    child = spawn(plan.command, plan.args, { cwd: process.cwd(), detached: true, stdio });
  } finally {
    closeSync(out);
  }
  child.unref();
  if (!child.pid) { console.error('启动失败：未获得 pid'); return 1; }
  writeFileSync(pidFile, `${child.pid}\n`, { mode: 0o600 });
  console.log(`已启动 wechat-openclaw account=${target.accountId ?? configFile} pid=${child.pid}`);
  console.log(`日志：${logFile}`);
  return 0;
}

export async function runWechatOpenclawStop(args: string[]): Promise<number> {
  const target = parseTarget(args); if (target.help) { usage(); return 0; } if (target.code) return target.code;
  const configFile = configFromTarget(target);
  if (!configFile) { console.error('stop 需要 --account 或 --config'); return 2; }
  const pidFile = wechatOpenclawPidFile(configFile);
  const pid = readPid(pidFile);
  if (!pid || !alive(pid)) { console.log('未在运行'); return 0; }
  process.kill(pid, 'SIGTERM');
  console.log(`已发送停止信号 pid=${pid}`);
  return 0;
}

function statusOne(configFile: string): { configFile: string; pid?: number; running: boolean; accountId?: string } {
  let accountId: string | undefined;
  try { accountId = JSON.parse(readFileSync(configFile, 'utf8')).accountId; } catch { /* ignore */ }
  const pid = readPid(wechatOpenclawPidFile(configFile));
  return { configFile, ...(pid ? { pid } : {}), running: !!pid && alive(pid), ...(accountId ? { accountId } : {}) };
}

export async function runWechatOpenclawStatus(args: string[]): Promise<number> {
  const target = parseTarget(args); if (target.help) { usage(); return 0; } if (target.code) return target.code;
  const explicit = configFromTarget(target);
  const configs: string[] = [];
  if (explicit) configs.push(explicit);
  else {
    try {
      const fs = await import('node:fs');
      for (const entry of fs.readdirSync(wechatOpenclawAccountsRoot(), { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const cfg = resolve(wechatOpenclawAccountsRoot(), entry.name, 'config.json');
          if (existsSync(cfg)) configs.push(cfg);
        }
      }
    } catch { /* no accounts */ }
  }
  if (configs.length === 0) { console.log('暂无 wechat-openclaw 多账号配置'); return 0; }
  for (const row of configs.map(statusOne)) console.log(`${row.running ? 'online ' : 'stopped'} ${row.accountId ?? '-'} ${row.pid ?? '-'} ${row.configFile}`);
  return 0;
}
