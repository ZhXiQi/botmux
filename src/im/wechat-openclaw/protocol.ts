import { randomBytes } from 'node:crypto';

export interface WechatOpenclawTextItem { type?: number; text_item?: { text?: string } }
export interface WechatOpenclawMessage {
  seq?: number;
  message_id?: string | number;
  from_user_id?: string;
  to_user_id?: string;
  client_id?: string;
  session_id?: string;
  group_id?: string;
  message_type?: number;
  message_state?: number;
  item_list?: WechatOpenclawTextItem[];
  context_token?: string;
  run_id?: string;
}
export interface WechatOpenclawGetUpdatesResp {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: WechatOpenclawMessage[];
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
}
export interface WechatOpenclawInboundMessage {
  messageId: string;
  userId: string;
  conversationId: string;
  chatType: 'single' | 'group';
  text: string;
  contextToken?: string;
}

const MESSAGE_TYPE_USER = 1;
const MESSAGE_ITEM_TEXT = 1;
const MESSAGE_TYPE_BOT = 2;
const MESSAGE_STATE_FINISH = 2;

function string(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return '';
}

export function normalizeWechatOpenclawMessage(raw: WechatOpenclawMessage): WechatOpenclawInboundMessage | undefined {
  if (raw.message_type !== undefined && raw.message_type !== MESSAGE_TYPE_USER) return undefined;
  const messageId = string(raw.message_id ?? raw.client_id ?? raw.seq);
  const userId = string(raw.from_user_id);
  const conversationId = string(raw.group_id || raw.session_id || raw.from_user_id);
  const chatType = raw.group_id ? 'group' : 'single';
  const text = (raw.item_list ?? [])
    .filter(item => item?.type === undefined || item.type === MESSAGE_ITEM_TEXT)
    .map(item => item?.text_item?.text ?? '')
    .filter(Boolean)
    .join('\n')
    .trim();
  if (!messageId || !userId || !conversationId || !text) return undefined;
  return { messageId, userId, conversationId, chatType, text, ...(raw.context_token ? { contextToken: raw.context_token } : {}) };
}

function parseLosslessJson<T>(rawText: string): T {
  return JSON.parse(rawText.replace(/"(message_id|msg_id|svr_id)"\s*:\s*(-?\d+)/g, '"$1":"$2"')) as T;
}

function randomWechatUin(): string {
  return Buffer.from(String(randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64');
}

function headers(token: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    Authorization: `Bearer ${token}`,
    'X-WECHAT-UIN': randomWechatUin(),
  };
}

async function postJson(input: {
  baseUrl: string;
  endpoint: string;
  token: string;
  body: unknown;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<string> {
  const url = new URL(input.endpoint, input.baseUrl.endsWith('/') ? input.baseUrl : `${input.baseUrl}/`);
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, input.timeoutMs);
  input.signal?.addEventListener('abort', abort, { once: true });
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: headers(input.token),
      body: JSON.stringify(input.body),
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`wechat_openclaw_http_${response.status}`);
    return text;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', abort);
  }
}

export async function getWechatOpenclawUpdates(input: {
  baseUrl: string;
  token: string;
  getUpdatesBuf: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<WechatOpenclawGetUpdatesResp> {
  try {
    const text = await postJson({
      baseUrl: input.baseUrl,
      endpoint: 'ilink/bot/getupdates',
      token: input.token,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
      body: { get_updates_buf: input.getUpdatesBuf, base_info: {} },
    });
    return parseLosslessJson<WechatOpenclawGetUpdatesResp>(text);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') return { ret: 0, msgs: [], get_updates_buf: input.getUpdatesBuf };
    throw error;
  }
}

export async function sendWechatOpenclawText(input: {
  baseUrl: string;
  token: string;
  to: string;
  text: string;
  contextToken?: string;
  timeoutMs?: number;
}): Promise<{ messageId?: string }> {
  const clientId = `botmux-wechat-${Date.now().toString(36)}-${randomBytes(6).toString('hex')}`;
  const text = await postJson({
    baseUrl: input.baseUrl,
    endpoint: 'ilink/bot/sendmessage',
    token: input.token,
    timeoutMs: input.timeoutMs ?? 15000,
    body: {
      msg: {
        from_user_id: '',
        to_user_id: input.to,
        client_id: clientId,
        message_type: MESSAGE_TYPE_BOT,
        message_state: MESSAGE_STATE_FINISH,
        item_list: input.text ? [{ type: MESSAGE_ITEM_TEXT, text_item: { text: input.text } }] : undefined,
        context_token: input.contextToken,
      },
      base_info: {},
    },
  });
  const parsed = parseLosslessJson<{ message_id?: string | number; ret?: number; errmsg?: string }>(text);
  if (parsed.ret && parsed.ret !== 0) throw new Error(`wechat_openclaw_send_ret_${parsed.ret}`);
  return { messageId: string(parsed.message_id || clientId) };
}
