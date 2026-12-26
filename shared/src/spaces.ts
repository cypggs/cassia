import { sanitizeApprovalText } from './approval.js'

/**
 * Spaces（空间）最小闭环协议与沙箱化渲染安全边界（CAS-280 Stage 4）。
 *
 * 定位：「空间 = 任务生产者 + 结果邮箱」（参考 Muse 一问多答 / 额度表模式）。
 * 安全原则：
 *   1. 空间 HTML 在 `<iframe sandbox="allow-scripts allow-forms">`（无 allow-same-origin）
 *      中以独立不透明源（origin='null'）运行，无法访问父窗口 DOM、cookie、localStorage 或 JWT；
 *   2. 强制注入严格 CSP（connect-src 'none'，禁止向外部静默外发数据）；
 *   3. 空间内动作通过带随机 `channelToken` 的 postMessage 桥接至宿主，再经宿主已鉴权通道
 *      发往控制面，控制面严格校验 `spaceId` 归属当前用户；
 *   4. 所有落盘与回传给空间的数据/摘要/HTML 均执行密钥脱敏，禁止空间直接拿密钥。
 */

export const MAX_SPACE_HTML_BYTES = 512 * 1024
export const MAX_SPACE_DATA_BYTES = 512 * 1024
export const MAX_SPACE_PAYLOAD_BYTES = 64 * 1024
export const MAX_SPACE_TITLE_LEN = 80
export const MAX_SPACE_DESC_LEN = 240

export type SpaceRunStatus = 'queued' | 'running' | 'completed' | 'failed'

export interface SpaceRecord {
  id: string
  userId?: string
  title: string
  description?: string
  icon?: string
  html: string
  data: Record<string, unknown>
  revision: number
  sourceSessionId?: string
  createdAt: number
  updatedAt: number
}

export interface SpaceRunRecord {
  id: string
  spaceId: string
  userId?: string
  action: string
  payload: Record<string, unknown>
  prompt: string
  status: SpaceRunStatus
  result?: Record<string, unknown>
  summary?: string
  error?: string
  createdAt: number
  startedAt?: number
  finishedAt?: number
}

export interface SpaceSummary {
  id: string
  title: string
  description?: string
  icon?: string
  revision: number
  sourceSessionId?: string
  createdAt: number
  updatedAt: number
  activeRunCount?: number
  lastRun?: SpaceRunRecord
}

export interface SpaceActionResult {
  ok: boolean
  code?: 'not_found' | 'unauthorized' | 'disabled' | 'invalid' | 'insufficient_credits' | 'error'
  error?: string
  run?: SpaceRunRecord
}

export interface SpaceMutationResult {
  ok: boolean
  code?: 'not_found' | 'unauthorized' | 'disabled' | 'invalid' | 'too_large' | 'error'
  error?: string
  space?: SpaceRecord
}

const SENSITIVE_KEY_RE =
  /^(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|client[_-]?secret|password|passwd|private[_-]?key|authorization|cookie|set[_-]?cookie|e2b[_-]?api[_-]?key|anthropic[_-]?api[_-]?key|deepseek[_-]?api[_-]?key|openai[_-]?api[_-]?key|deploy[_-]?token)$/i

/** 保留多行格式，但对所有常见密钥/凭据形态做确定性脱敏 */
export function redactSecretString(raw: string, maxLen = 16_000): string {
  const redacted = raw
    .replace(/\b(sk-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]{4,}\b/g, '$1***')
    .replace(/\b(e2b_[A-Za-z0-9_-]{6})[A-Za-z0-9_-]{4,}\b/g, '$1***')
    .replace(/\b(ark_[A-Za-z0-9_-]{6})[A-Za-z0-9_-]{4,}\b/g, '$1***')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{6})[A-Za-z0-9]{4,}\b/g, '$1***')
    .replace(/\b(AKIA[0-9A-Z]{6})[0-9A-Z]{6,}\b/g, '$1***')
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1***')
    .replace(
      /(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|x-api-key)\s*[:=]\s*['"]?)[^\s'",&;]{4,}/gi,
      '$1***',
    )
    .replace(/(https?:\/\/[^:@/\s]+:)[^@/\s]+@/gi, '$1***@')
  if (redacted.length <= maxLen) return redacted
  return redacted.slice(0, maxLen)
}

/** 递归脱敏任意 JSON 值中的敏感字段名与凭据串 */
export function redactSecretsDeep<T>(value: T, depth = 0): T {
  if (depth > 12 || value === null || value === undefined) return value
  if (typeof value === 'string') {
    return redactSecretString(value, 32_000) as unknown as T
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecretsDeep(item, depth + 1)) as unknown as T
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '***'
      } else {
        out[k] = redactSecretsDeep(v, depth + 1)
      }
    }
    return out as T
  }
  return value
}

/** 清理并脱敏空间 HTML 中的明文密钥 */
export function sanitizeSpaceHtml(html: string): string {
  return redactSecretString(html, MAX_SPACE_HTML_BYTES)
}

/** 规范化空间数据对象（确保始终为 plain object 且无明文密钥） */
export function sanitizeSpaceData(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  return redactSecretsDeep(raw as Record<string, unknown>)
}

export function sanitizeSpaceSummaryText(raw: string, maxLen = 400): string {
  return sanitizeApprovalText(raw, maxLen)
}

export const SPACE_IFRAME_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';"

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

/**
 * 组装注入沙箱化 iframe 的完整 srcDoc：
 *   1. 剥离作者 HTML 中可能存在的 CSP meta / `<base>` 标签，注入强 CSP；
 *   2. 注入 `window.cassiaSpace` postMessage SDK，供交互式空间读写数据、提交 agent 动作并接收实时更新；
 *   3. 绝不向 iframe 传入任何鉴权 token、API key 或宿主环境信息。
 */
export function buildSandboxedSpaceSrcDoc(opts: {
  space: SpaceRecord
  runs: SpaceRunRecord[]
  channelToken: string
}): string {
  const initialState = {
    id: opts.space.id,
    title: opts.space.title,
    description: opts.space.description ?? '',
    revision: opts.space.revision,
    data: opts.space.data ?? {},
    runs: opts.runs ?? [],
  }

  const headInject = `<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="${SPACE_IFRAME_CSP}" />
<script>
(function(){
  var TOKEN = ${escapeScriptJson(opts.channelToken)};
  var state = ${escapeScriptJson(initialState)};
  var listeners = [];
  var pending = Object.create(null);
  var seq = 0;

  function clone(v) {
    try { return JSON.parse(JSON.stringify(v)); } catch (e) { return v; }
  }

  function callHost(type, body) {
    return new Promise(function(resolve) {
      var reqId = 'req_' + (++seq) + '_' + Date.now();
      var timer = setTimeout(function() {
        if (pending[reqId]) {
          delete pending[reqId];
          resolve({ ok: false, error: 'Request timed out' });
        }
      }, 30000);
      pending[reqId] = function(res) {
        clearTimeout(timer);
        resolve(res || { ok: false, error: 'Empty response' });
      };
      try {
        window.parent.postMessage(Object.assign({ __cassiaSpace: TOKEN, type: type, reqId: reqId }, body || {}), '*');
      } catch (err) {
        clearTimeout(timer);
        delete pending[reqId];
        resolve({ ok: false, error: String(err && err.message || err) });
      }
    });
  }

  window.addEventListener('message', function(ev) {
    var msg = ev && ev.data;
    if (!msg || msg.__cassiaSpace !== TOKEN) return;
    if (msg.type === 'reply' && msg.reqId && pending[msg.reqId]) {
      var fn = pending[msg.reqId];
      delete pending[msg.reqId];
      fn(msg.result);
      return;
    }
    if (msg.type === 'update') {
      if (msg.data !== undefined) state.data = msg.data;
      if (typeof msg.revision === 'number') state.revision = msg.revision;
      if (typeof msg.title === 'string') state.title = msg.title;
      if (typeof msg.description === 'string') state.description = msg.description;
      if (Array.isArray(msg.runs)) state.runs = msg.runs;
      var detail = clone(state);
      detail.latestRun = msg.latestRun || (state.runs && state.runs[0]) || null;
      for (var i = 0; i < listeners.length; i++) {
        try { listeners[i](detail); } catch (e) {}
      }
      try {
        window.dispatchEvent(new CustomEvent('cassia:space:update', { detail: detail }));
      } catch (e) {}
    }
  });

  window.cassiaSpace = Object.freeze({
    spaceId: state.id,
    getSpace: function() { return clone(state); },
    getData: function() { return clone(state.data || {}); },
    getRuns: function() { return clone(state.runs || []); },
    submit: function(action, payload, prompt) {
      return callHost('submit', {
        action: String(action || 'action'),
        payload: (payload && typeof payload === 'object') ? payload : {},
        prompt: typeof prompt === 'string' ? prompt : undefined
      });
    },
    saveData: function(patch) {
      return callHost('save_data', {
        patch: (patch && typeof patch === 'object') ? patch : {}
      });
    },
    refresh: function() {
      return callHost('refresh', {});
    },
    onUpdate: function(fn) {
      if (typeof fn !== 'function') return function() {};
      listeners.push(fn);
      return function() {
        var idx = listeners.indexOf(fn);
        if (idx !== -1) listeners.splice(idx, 1);
      };
    }
  });
})();
</script>`

  // 剥离作者 HTML 中可能干扰 CSP 或相对路径的 meta CSP / base 标签
  const cleaned = sanitizeSpaceHtml(opts.space.html)
    .replace(/<meta[^>]+http-equiv\s*=\s*['"]?content-security-policy['"]?[^>]*>/gi, '')
    .replace(/<base\b[^>]*>/gi, '')

  if (/<head\b[^>]*>/i.test(cleaned)) {
    return cleaned.replace(/<head\b[^>]*>/i, (m) => `${m}\n${headInject}\n`)
  }
  if (/<html\b[^>]*>/i.test(cleaned)) {
    return cleaned.replace(/<html\b[^>]*>/i, (m) => `${m}\n<head>\n${headInject}\n</head>\n`)
  }
  return `<!doctype html>
<html>
<head>
${headInject}
<style>
  :root { color-scheme: dark light; }
  body { margin: 0; padding: 16px; font-family: system-ui, -apple-system, sans-serif; line-height: 1.5; }
</style>
</head>
<body>
${cleaned}
</body>
</html>`
}
