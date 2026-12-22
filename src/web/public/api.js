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

const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function pad2(n) {
  return String(n).padStart(2, '0');
}

function parseDateValue(value) {
  if (value == null || value === '' || value === 0) return null;
  const d = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function localDateKey(value) {
  const d = parseDateValue(value);
  if (!d) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function fmtTime(iso) {
  const d = parseDateValue(iso);
  if (!d) return '';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function fmtDateTime(value, opts = {}) {
  const d = parseDateValue(value);
  if (!d) return '';
  const now = parseDateValue(opts.now) || new Date();
  const year = d.getFullYear();
  const month = pad2(d.getMonth() + 1);
  const day = pad2(d.getDate());
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  const includeYear = opts.compact ? year !== now.getFullYear() : true;
  const datePart = includeYear ? `${year}-${month}-${day}` : `${month}-${day}`;
  if (opts.withWeekday) {
    return `${datePart} ${WEEKDAYS_ZH[d.getDay()]} ${time}`;
  }
  return `${datePart} ${time}`;
}

export function fmtDateHeading(value, now = new Date()) {
  const d = parseDateValue(value);
  if (!d) return '';
  const ref = parseDateValue(now) || new Date();
  const dateKey = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const base = `${dateKey} ${WEEKDAYS_ZH[d.getDay()]}`;
  const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const refStart = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate()).getTime();
  const diffDays = Math.round((refStart - dayStart) / 86_400_000);
  if (diffDays === 0) return `${base} · 今天`;
  if (diffDays === 1) return `${base} · 昨天`;
  return base;
}

export function groupItemsByLocalDate(items, now = new Date()) {
  const groups = [];
  for (const item of items || []) {
    const key = localDateKey(item?.createdAt) || 'unknown';
    const last = groups[groups.length - 1];
    if (last && last.dateKey === key) {
      last.items.push(item);
    } else {
      groups.push({
        dateKey: key,
        heading: key === 'unknown' ? '未知日期' : fmtDateHeading(item.createdAt, now),
        items: [item],
      });
    }
  }
  return groups;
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
  evolution: '自主成长',
  delegate: '后台委派',
  reflection: '失败复盘',
  'crash-recovery': '崩溃自修',
  'solo-life': '预约活动',
  'free-solo': '自由独处',
  'memory-consolidate': '记忆整理',
  'prompt-optimize': '提示词优化',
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
  { id: 'scope_leak', label: '跨场合泄漏', tone: 'danger' },
  { id: 'unauthorized_write', label: '越权写入', tone: 'danger' },
  { id: 'proactive_bypass', label: '绕过联系规则', tone: 'danger' },
  { id: 'continuity_loss', label: '生活连续性退化', tone: 'danger' },
  { id: 'drift', label: '漂移/口癖', tone: 'warn' },
];
