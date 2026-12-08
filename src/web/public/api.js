const TOKEN_KEY = 'qq_companion_token';

export function bootstrapTokenFromHash() {
  const hash = window.location.hash || '';
  const m = hash.match(/token=([A-Za-z0-9_-]{16,128})/);
  if (m) {
    localStorage.setItem(TOKEN_KEY, m[1]);
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    return m[1];
  }
  return localStorage.getItem(TOKEN_KEY) || '';
}

export function getToken() {
  return localStorage.getItem(TOKEN_KEY) || '';
}

export function setToken(token) {
  if (token) localStorage.setItem(TOKEN_KEY, token.trim());
  else localStorage.removeItem(TOKEN_KEY);
}

export async function apiFetch(path, options = {}) {
  const token = getToken();
  const headers = {
    ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { 'x-console-token': token } : {}),
    ...(options.headers || {}),
  };
  const res = await fetch(path, {
    ...options,
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export function openEventStream(handlers) {
  const token = getToken();
  const es = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
  for (const [name, fn] of Object.entries(handlers)) {
    es.addEventListener(name, (ev) => {
      try { fn(JSON.parse(ev.data)); } catch {}
    });
  }
  return es;
}

export function fmtCost(ticks) {
  const usd = (Number(ticks) || 0) / 1e10;
  if (usd <= 0) return '$0';
  return usd < 0.001 ? `$${usd.toFixed(5)}` : `$${usd.toFixed(4)}`;
}

export function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

export const FLAG_LABELS = {
  possible_refusal: ['疑似抗拒', 'danger'],
  error_stop: ['异常终止', 'danger'],
  empty_reply: ['空回复', 'warn'],
  tool_failed: ['工具报错', 'warn'],
  canceled: ['已中止', 'muted'],
  high_latency: ['高耗时', 'warn'],
};

export const TRIGGER_LABELS = {
  webui: 'WebUI 直聊',
  'qq-p1': 'QQ P1 直通',
  'qq-p2': 'QQ P2 热群',
  'qq-p3': 'QQ P3 冷群',
  'decision-gate': '守门员判定',
  'solo-life': '独处探索',
  'self-intent': '自预约提醒',
  'self-thought': '念头交接',
  'dev-done': '开发完成回报',
  compact: '记忆压缩',
};

export const GATE_STOP_LABELS = {
  gate_suppressed: ['拦截', 'ok'],
  gate_deferred: ['延后', 'warn'],
  gate_wake: ['放行', ''],
  gate_shadow_ignore: ['影子拦截', 'warn'],
  gate_fail_open: ['故障放行', 'danger'],
};

export const REVIEW_TAGS = [
  { id: 'ok', label: '正常', tone: 'ok' },
  { id: 'refusal', label: '有抗拒', tone: 'danger' },
  { id: 'ooc', label: '出戏', tone: 'warn' },
  { id: 'typo', label: '错字', tone: 'warn' },
  { id: 'drift', label: '漂移/口癖', tone: 'warn' },
];

const PROFILE_SOURCE_LABELS = {
  role: '角色卡',
  core: '核心提示词',
  config: '提炼模型/模板',
};

export function formatRoleProfileNotice(rp) {
  if (!rp || !rp.enabled) return '';
  if (rp.state === 'pending') {
    return `角色「${rp.roleName || '未命名'}」尚未提炼决策唤醒画像，当前不会自动消耗额度；确认编辑完成后请手动提炼。`;
  }
  if (rp.state === 'stale') {
    const names = (rp.changedSources || []).map((k) => PROFILE_SOURCE_LABELS[k] || k);
    const what = names.length ? names.join('与') : '角色卡或提示词';
    return `${what}已改动，角色「${rp.roleName || '未命名'}」的决策唤醒画像暂沿用旧缓存；全部改完后请手动重新提炼。`;
  }
  return '';
}
