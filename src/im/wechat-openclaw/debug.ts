import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { defaultWechatOpenclawConfigFile, parseWechatOpenclawConfig, wechatOpenclawStateFile } from './config.js';

function usage(): void {
  console.log(`Usage: botmux wechat-openclaw reset-sync [--config <file>]\n\n备份并清空本地 getupdates syncBuf，用于排查微信消息游标问题。不会改 token。`);
}

export async function runWechatOpenclawResetSync(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { usage(); return 0; }
  let configFile = defaultWechatOpenclawConfigFile();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--config') configFile = args[++i];
    else if (arg.startsWith('--config=')) configFile = arg.slice('--config='.length);
    else { console.error(`未知参数: ${arg}`); return 2; }
  }
  if (!existsSync(configFile)) { console.error(`未找到配置：${configFile}`); return 2; }
  const config = parseWechatOpenclawConfig(JSON.parse(readFileSync(configFile, 'utf8')));
  const stateFile = wechatOpenclawStateFile(config, configFile);
  mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
  const backup = `${stateFile}.bak.${new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}`;
  let state: { version: 1; syncBuf: string; seen: Record<string, number>; routes: Record<string, string> } = { version: 1, syncBuf: '', seen: {}, routes: {} };
  if (existsSync(stateFile)) {
    copyFileSync(stateFile, backup);
    try { state = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { /* rewrite clean */ }
  }
  state.syncBuf = '';
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  console.log(`已清空 syncBuf：${stateFile}`);
  if (existsSync(backup)) console.log(`备份：${backup}`);
  return 0;
}
