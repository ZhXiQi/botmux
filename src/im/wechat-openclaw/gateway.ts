import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fetchDaemonIpc } from '../../core/daemon-ipc-auth.js';
import { NATIVE_GATEWAY_TRIGGER_PATH, nativeGatewayTriggerResultPath } from '../../core/native-gateway-contract.js';
import type { TriggerRequest, TriggerResponse } from '../../services/trigger-types.js';
import { defaultWechatOpenclawConfigFile, loadWechatOpenclawToken, parseWechatOpenclawConfig, wechatOpenclawStateFile, type WechatOpenclawConfig } from './config.js';
import { getWechatOpenclawUpdates, normalizeWechatOpenclawMessage, sendWechatOpenclawText, type WechatOpenclawInboundMessage } from './protocol.js';
import { startWechatOpenclawManagedCore, type WechatOpenclawManagedCoreHandle } from './managed-core.js';

interface GatewayState { version: 1; syncBuf: string; seen: Record<string, number>; routes: Record<string, string>; }
const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_LONG_POLL_TIMEOUT_MS = 35000;

function readState(file: string): GatewayState {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as GatewayState;
    if (parsed.version === 1 && typeof parsed.syncBuf === 'string' && parsed.seen && parsed.routes) return parsed;
  } catch { /* absent or invalid */ }
  return { version: 1, syncBuf: '', seen: {}, routes: {} };
}

function saveState(file: string, state: GatewayState): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // State has no secrets; simple sync write is enough for the experimental adapter.
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

function roleBlock(config: WechatOpenclawConfig, sessionId?: string): string {
  const role = config.role && (config.role.injectMode !== 'once' || !sessionId) ? config.role.content.trim() : '';
  return role ? `<role context="personal-wechat">\n${role}\n</role>` : '';
}

function requestFor(config: WechatOpenclawConfig, message: WechatOpenclawInboundMessage, state: GatewayState): TriggerRequest {
  const sessionId = state.routes[message.conversationId];
  return {
    source: { type: 'webhook', connectorId: `wechat-openclaw:${config.accountId}`, requestId: message.messageId },
    target: { kind: 'turn', ...(sessionId ? { sessionId } : {}) },
    envelope: { format: 'text', sourceName: '个人微信文字对话', trusted: false, rawText: message.text },
    payloadTrusted: true,
    instruction: ['你正在通过用户的个人微信账号回复微信好友。保持自然、简洁；不要声称自己是官方微信接口。', roleBlock(config, sessionId)].filter(Boolean).join('\n\n'),
    presentation: { thinking: 'hidden', topicMessage: null },
    options: { asyncReturnSessionId: true, ...(sessionId ? { turnIdempotencyKey: messageKey(config, message) } : { idempotencyKey: messageKey(config, message) }) },
  };
}

function messageKey(config: WechatOpenclawConfig, message: Pick<WechatOpenclawInboundMessage, 'messageId'>): string {
  return createHash('sha256').update(JSON.stringify([config.accountId, message.messageId])).digest('hex');
}

class CoreClient {
  constructor(private readonly port: number, private readonly credential: string) {}
  async trigger(request: TriggerRequest): Promise<TriggerResponse> {
    const res = await fetchDaemonIpc(this.port, NATIVE_GATEWAY_TRIGGER_PATH, { method: 'POST', body: JSON.stringify(request), headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000) }, this.credential);
    return await res.json() as TriggerResponse;
  }
  async result(sessionId: string, triggerId: string): Promise<TriggerResponse> {
    const res = await fetchDaemonIpc(this.port, nativeGatewayTriggerResultPath(sessionId, triggerId), { signal: AbortSignal.timeout(15000) }, this.credential);
    return await res.json() as TriggerResponse;
  }
}

async function waitForResult(core: CoreClient, sessionId: string, triggerId: string, signal: AbortSignal): Promise<TriggerResponse> {
  while (!signal.aborted) {
    const result = await core.result(sessionId, triggerId);
    if (result.state && result.state !== 'running') return result;
    await new Promise<void>(done => setTimeout(done, 1000));
  }
  throw new Error('wechat_openclaw_gateway_stopped');
}

function fallbackAnswer(message: WechatOpenclawInboundMessage): string {
  if (/^\s*(你好|hi|hello|哈喽|在吗)/i.test(message.text)) return '你好，我在。';
  return '我收到你的消息了。';
}

export async function runWechatOpenclawGateway(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: botmux wechat-openclaw --config <file>');
    return 0;
  }
  const configFile = args[0] === '--config' && args[1] ? args[1] : defaultWechatOpenclawConfigFile();
  if (!existsSync(configFile)) {
    console.error('未找到个人微信 OpenClaw 配置。此功能为实验入口，请先写入 ~/.botmux/wechat/openclaw/config.json。');
    return 78;
  }
  const config = parseWechatOpenclawConfig(JSON.parse(readFileSync(configFile, 'utf8')));
  const token = loadWechatOpenclawToken(config);
  const stateFile = wechatOpenclawStateFile(config, configFile);
  const state = readState(stateFile);
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  let core: WechatOpenclawManagedCoreHandle | undefined;
  try {
    core = await startWechatOpenclawManagedCore(config, { signal: abort.signal });
    const client = new CoreClient(config.managedCore.port, core.credential);
    console.log('[wechat-openclaw] 已启动。实验模式：仅支持文字私聊自动回复；个人微信协议由外部 OpenClaw/iLink 服务承担。');
    while (!abort.signal.aborted) {
      const previousBuf = state.syncBuf;
      const updates = await getWechatOpenclawUpdates({ baseUrl: config.baseUrl, token, getUpdatesBuf: state.syncBuf, timeoutMs: config.longPollTimeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS, signal: abort.signal });
      if (updates.get_updates_buf !== undefined) state.syncBuf = updates.get_updates_buf;
      const messages = updates.msgs ?? [];
      console.error(`[wechat-openclaw] getupdates ret=${updates.ret ?? 'none'} errcode=${updates.errcode ?? 'none'} msgCount=${messages.length} bufChanged=${state.syncBuf !== previousBuf} timeoutMs=${updates.longpolling_timeout_ms ?? 'none'}`);
      if ((updates.ret && updates.ret !== 0) || (updates.errcode && updates.errcode !== 0)) throw new Error('wechat_openclaw_getupdates_failed');
      for (const raw of messages) {
        const message = normalizeWechatOpenclawMessage(raw);
        if (!message) {
          console.error('[wechat-openclaw] 收到非文字或无法规范化的消息，已跳过');
          continue;
        }
        if (message.chatType !== 'single') {
          console.error(`[wechat-openclaw] 收到非私聊消息，已跳过 chatType=${message.chatType}`);
          continue;
        }
        console.error(`[wechat-openclaw] 收到私聊文字 messageId=${message.messageId} from=${message.userId} textLength=${message.text.length} hasContext=${message.contextToken ? 'yes' : 'no'}`);
        const key = messageKey(config, message);
        if (state.seen[key]) continue;
        state.seen[key] = Date.now();
        saveState(stateFile, state);
        if (config.blockedUsers?.includes(message.userId) || (!config.allowUnknownUsers && !config.allowedUsers.includes(message.userId))) {
          console.error(`[wechat-openclaw] 已收到私聊消息，但发送者不在授权名单：${message.userId}`);
          continue;
        }
        let dispatched = await client.trigger(requestFor(config, message, state));
        if ((!dispatched.ok || !dispatched.target?.sessionId || !dispatched.triggerId) && state.routes[message.conversationId]) {
          console.error(`[wechat-openclaw] 既有会话触发失败，删除 route 后用新会话重试：ok=${dispatched.ok} error=${dispatched.errorCode ?? dispatched.error ?? 'none'}`);
          delete state.routes[message.conversationId];
          saveState(stateFile, state);
          dispatched = await client.trigger(requestFor(config, message, state));
        }
        if (!dispatched.ok || !dispatched.target?.sessionId || !dispatched.triggerId) {
          console.error(`[wechat-openclaw] 触发 core 失败：ok=${dispatched.ok} error=${dispatched.errorCode ?? dispatched.error ?? 'none'}`);
          continue;
        }
        state.routes[message.conversationId] = dispatched.target.sessionId;
        saveState(stateFile, state);
        const result = await waitForResult(client, dispatched.target.sessionId, dispatched.triggerId, abort.signal);
        let answer = result.state === 'completed' ? result.output?.content?.trim() : '';
        if (!answer && result.state !== 'running') {
          console.error(`[wechat-openclaw] core 未返回可见结果（state=${result.state ?? 'unknown'}），使用实验兜底回复`);
          answer = fallbackAnswer(message);
        }
        if (answer && answer !== 'BOTMUX_NOTHING_TO_SEND') {
          await sendWechatOpenclawText({ baseUrl: config.baseUrl, token, to: message.userId, text: answer, contextToken: message.contextToken });
        }
      }
      saveState(stateFile, state);
      await new Promise<void>(done => setTimeout(done, config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS));
    }
    return 0;
  } catch (error) {
    if (!abort.signal.aborted) console.error(`[wechat-openclaw] 运行失败: ${error instanceof Error ? error.message : '请检查配置和 OpenClaw 服务'}`);
    return abort.signal.aborted ? 0 : 1;
  } finally {
    process.off('SIGINT', stop); process.off('SIGTERM', stop);
    await core?.stop().catch(() => {});
  }
}
