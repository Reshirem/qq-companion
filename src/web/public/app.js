import { h, render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch, bootstrapTokenFromHash, formatRoleProfileNotice, openEventStream, setToken } from './api.js';
import { ChatPanel } from './panels/chat.js';
import { EvalPanel } from './panels/eval.js';
import { LifePanel } from './panels/life.js';
import { MemoryPanel } from './panels/memory.js';
import { PeoplePanel } from './panels/people.js';
import { ProvidersPanel } from './panels/providers.js';
import { QQSettingsPanel } from './panels/qq-settings.js';
import { RuntimePanel } from './panels/runtime.js';
import { StickersPanel } from './panels/stickers.js';

const html = htm.bind(h);

function fmtCountdown(untilMs, nowMs) {
  const sec = Math.max(0, Math.ceil((untilMs - nowMs) / 1000));
  if (sec >= 60) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return s > 0 ? `${m}分${s}秒` : `${m}分`;
  }
  return `${sec}秒`;
}

function mergeActiveSnapshot(prev, snap) {
  if (!snap) return null;
  if (prev && prev.turnId === snap.turnId) {
    const prevSize = (prev.text?.length || 0) + (prev.thinking?.length || 0);
    const snapSize = (snap.text?.length || 0) + (snap.thinking?.length || 0);
    if (prevSize > snapSize && (prev.tools?.length || 0) >= (snap.tools?.length || 0)) {
      return prev.promptPreview ? prev : { ...prev, promptPreview: snap.promptPreview || '' };
    }
  }
  return snap;
}

function appendTurnText(prev, ev, field) {
  const base = prev && (!ev.turnId || !prev.turnId || prev.turnId === ev.turnId)
    ? prev
    : { turnId: ev.turnId || '', promptPreview: '', text: '', thinking: '', tools: [] };
  return { ...base, [field]: base[field] + (ev.text || '') };
}

function upsertTurnTool(prev, ev) {
  if (!ev.tool) return prev;
  const base = prev && (!ev.turnId || !prev.turnId || prev.turnId === ev.turnId)
    ? prev
    : { turnId: ev.turnId || '', promptPreview: '', text: '', thinking: '', tools: [] };
  const exists = ev.tool.id && base.tools.some((t) => t.id === ev.tool.id);
  const tools = exists
    ? base.tools.map((t) => (t.id === ev.tool.id ? { ...t, ...ev.tool } : t))
    : [...base.tools, ev.tool];
  return { ...base, tools };
}

function App() {
  const [tokenReady, setTokenReady] = useState(Boolean(bootstrapTokenFromHash()));
  const [tokenInput, setTokenInput] = useState('');
  const [tab, setTab] = useState('chat');
  const [statusData, setStatusData] = useState(null);
  const [turns, setTurns] = useState([]);
  const [liveTurn, setLiveTurn] = useState(null);
  const [liveSoloTurn, setLiveSoloTurn] = useState(null);
  const [devLogEvent, setDevLogEvent] = useState(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [retryingBackoff, setRetryingBackoff] = useState(false);
  const [distillingProfile, setDistillingProfile] = useState(false);
  const [dismissedProfileKey, setDismissedProfileKey] = useState('');

  async function refreshAll() {
    try {
      const st = await apiFetch('/api/status');
      const sid = st?.runtime?.sessionId || '';
      const ev = sid
        ? await apiFetch(`/api/eval/turns?sessionId=${encodeURIComponent(sid)}&limit=60`)
        : { items: [] };
      setStatusData(st);
      setTurns(ev.items || []);
      setLiveTurn((prev) => mergeActiveSnapshot(prev, st?.activeTurn || null));
      setLiveSoloTurn((prev) => mergeActiveSnapshot(prev, st?.life?.activeSoloTurn || null));
      setErrorMsg('');
    } catch (err) {
      if (err.status === 401) {
        setToken('');
        setTokenReady(false);
      } else {
        setErrorMsg(err.message);
      }
    }
  }

  useEffect(() => {
    if (!tokenReady) return;
    refreshAll();
    const es = openEventStream({
      status: (rt) => setStatusData((prev) => (prev ? { ...prev, runtime: rt } : { runtime: rt })),
      qq_status: (qq) => setStatusData((prev) => (prev ? { ...prev, qq } : { qq })),
      scheduler_status: (scheduler) => setStatusData((prev) => (prev ? { ...prev, scheduler } : { scheduler })),
      life_status: (life) => {
        setStatusData((prev) => (prev ? { ...prev, life } : { life }));
        if (!life?.solo?.running) setLiveSoloTurn(null);
      },
      turn_start: (ev) => setLiveTurn({ turnId: ev.turnId, promptPreview: ev.promptPreview, text: '', thinking: '', tools: [] }),
      text_delta: (ev) => setLiveTurn((prev) => appendTurnText(prev, ev, 'text')),
      thought_delta: (ev) => setLiveTurn((prev) => appendTurnText(prev, ev, 'thinking')),
      tool_call: (ev) => setLiveTurn((prev) => upsertTurnTool(prev, ev)),
      tool_update: (ev) => setLiveTurn((prev) => upsertTurnTool(prev, ev)),
      turn_end: () => {
        setLiveTurn(null);
        refreshAll();
      },
      solo_turn_start: (ev) => setLiveSoloTurn({ turnId: ev.turnId, promptPreview: ev.promptPreview, text: '', thinking: '', tools: [] }),
      solo_text_delta: (ev) => setLiveSoloTurn((prev) => appendTurnText(prev, ev, 'text')),
      solo_thought_delta: (ev) => setLiveSoloTurn((prev) => appendTurnText(prev, ev, 'thinking')),
      solo_tool_call: (ev) => setLiveSoloTurn((prev) => upsertTurnTool(prev, ev)),
      solo_tool_update: (ev) => setLiveSoloTurn((prev) => upsertTurnTool(prev, ev)),
      solo_turn_end: () => {
        setLiveSoloTurn(null);
        refreshAll();
      },
      dev_status: (dev) => setStatusData((prev) => (prev ? { ...prev, dev } : { dev })),
      dev_job_start: (job) => setDevLogEvent({ type: 'start', job, seq: Date.now() }),
      dev_job_log: (ev) => setDevLogEvent({ type: 'log', ...ev, seq: Date.now() + Math.random() }),
      dev_job_done: (job) => {
        setDevLogEvent({ type: 'done', job, seq: Date.now() });
        refreshAll();
      },
    });
    return () => es.close();
  }, [tokenReady]);

  const sched = statusData?.scheduler;
  const backoffActive = Boolean(sched?.consecutiveErrors > 0 && sched?.backoffUntil > nowMs);

  useEffect(() => {
    if (!sched?.backoffUntil || sched.backoffUntil <= Date.now()) return undefined;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [sched?.backoffUntil, sched?.consecutiveErrors]);

  async function retrySchedulerBackoff() {
    setRetryingBackoff(true);
    try {
      await apiFetch('/api/scheduler/retry', { method: 'POST' });
      await refreshAll();
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setRetryingBackoff(false);
    }
  }

  async function manualDistillRoleProfile() {
    setDistillingProfile(true);
    try {
      const res = await apiFetch('/api/scheduler/gate/distill', { method: 'POST', body: {} });
      await refreshAll();
      if (!res?.ok && res?.message) setErrorMsg(`唤醒画像提炼失败：${res.message}`);
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setDistillingProfile(false);
    }
  }

  if (!tokenReady) {
    return html`
      <div class="auth-screen">
        <div class="auth-box">
          <h3 style="margin:0">qq-companion 本机控制台</h3>
          <div style="font-size:13px;color:var(--muted)">
            请输入终端启动时输出的访问令牌（保存在 <span class="mono">state/console-token</span>），或直接打开终端打印的带令牌链接。
          </div>
          <input
            type="password"
            placeholder="粘贴 consoleToken…"
            value=${tokenInput}
            onInput=${(e) => setTokenInput(e.target.value)}
            onKeyDown=${(e) => {
              if (e.key === 'Enter' && tokenInput.trim()) {
                setToken(tokenInput.trim());
                setTokenReady(true);
              }
            }}
          />
          <button
            class="btn primary"
            disabled=${!tokenInput.trim()}
            onClick=${() => { setToken(tokenInput.trim()); setTokenReady(true); }}
          >解锁进入</button>
        </div>
      </div>
    `;
  }

  const rt = statusData?.runtime;
  const rp = statusData?.decisionRoleProfile;
  const rpNeedsManual = Boolean(rp?.enabled && (rp.state === 'stale' || rp.state === 'pending'));
  const rpNoticeKey = rpNeedsManual ? `${rp.roleName}|${rp.state}|${(rp.changedSources || []).join(',')}` : '';
  const showRpBanner = Boolean(rpNeedsManual && rpNoticeKey !== dismissedProfileKey);
  const gateEnabled = Boolean(statusData?.config?.decisionGate?.enabled);

  return html`
    <div class="shell">
      <aside class="sidebar">
        <div class="brand">
          <span class="dot ${rt?.state || ''}"></span>
          <span>qq-companion</span>
        </div>
        <nav class="nav">
          <button class=${tab === 'chat' ? 'active' : ''} onClick=${() => setTab('chat')}>
            <span>对话</span>
            <span class="pill">${rt?.state === 'busy' ? '生成中' : '在线'}</span>
          </button>
          <button class=${tab === 'eval' ? 'active' : ''} onClick=${() => setTab('eval')}>
            <span>评估留底</span>
            <span class="pill mono">${statusData?.stats?.totalTurns ?? 0}</span>
          </button>
          <button class=${tab === 'qq' ? 'active' : ''} onClick=${() => setTab('qq')}>
            <span>QQ 通道</span>
            <span class="pill ${statusData?.qq?.connected ? 'ok' : statusData?.qq?.enabled ? 'warn' : ''}">
              ${statusData?.qq?.connected ? '已连' : statusData?.qq?.enabled ? '等待' : '关闭'}
            </span>
          </button>
          <button class=${tab === 'providers' ? 'active' : ''} onClick=${() => setTab('providers')}>
            <span>供应商与决策</span>
            <span class="pill ${rpNeedsManual && gateEnabled ? 'warn' : gateEnabled ? 'ok' : ''}">
              ${rpNeedsManual && gateEnabled
                ? '待提炼'
                : gateEnabled
                  ? (statusData?.config?.decisionGate?.dryRun ? '影子' : '开启')
                  : '关闭'}
            </span>
          </button>
          <button class=${tab === 'stickers' ? 'active' : ''} onClick=${() => setTab('stickers')}>
            <span>商城表情</span>
          </button>
          <button class=${tab === 'people' ? 'active' : ''} onClick=${() => setTab('people')}>
            <span>人物档案</span>
            <span class="pill mono">${statusData?.people?.namedCount ?? 0}</span>
          </button>
          <button class=${tab === 'memory' ? 'active' : ''} onClick=${() => setTab('memory')}>
            <span>长期记忆</span>
            <span class="pill ${statusData?.memory?.configured ? 'ok' : statusData?.memory?.enabled ? 'warn' : ''}">
              ${statusData?.memory?.configured ? '就绪' : statusData?.memory?.enabled ? '待配' : '关闭'}
            </span>
          </button>
          <button class=${tab === 'life' ? 'active' : ''} onClick=${() => setTab('life')}>
            <span>自主生活</span>
            <span class="pill ${(statusData?.dev?.runningCount || 0) > 0 || statusData?.life?.solo?.running ? 'warn' : (statusData?.life?.counts?.readyThoughts || 0) > 0 ? 'warn' : statusData?.life?.solo?.enabled || statusData?.dev?.enabled ? 'ok' : ''}">
              ${(statusData?.dev?.runningCount || 0) > 0
                ? `agy:${statusData.dev.runningCount}`
                : statusData?.life?.solo?.running
                  ? '探索中'
                  : (statusData?.life?.counts?.readyThoughts || 0) > 0
                    ? `${statusData.life.counts.readyThoughts}念头`
                    : statusData?.life?.solo?.enabled || statusData?.dev?.enabled
                      ? '开启'
                      : '关闭'}
            </span>
          </button>
          <button class=${tab === 'runtime' ? 'active' : ''} onClick=${() => setTab('runtime')}>
            <span>运行与角色</span>
          </button>
        </nav>
        <div class="side-foot">
          <div class="mono">${rt?.model || 'grok-4.7'} (${rt?.reasoningEffort || 'low'})</div>
          <div>角色：${rt?.roleName || '未选'}</div>
          <div class="mono">
            上下文：${rt?.context?.tokens > 0 ? (rt.context.tokens >= 1000 ? `${(rt.context.tokens / 1000).toFixed(1)}k` : rt.context.tokens) : '-'}
            ${rt?.context?.chatMessages ? ` · ${rt.context.chatMessages}条` : ''}
          </div>
          <div>
            QQ：${statusData?.qq?.connected ? '已连' : (statusData?.qq?.enabled ? '等待' : '关闭')}
            ${statusData?.scheduler?.sleeping ? ' · 睡眠中' : ''}
            ${backoffActive ? ` · 退避(${sched.consecutiveErrors})` : ''}
          </div>
        </div>
      </aside>

      <main class="main">
        ${backoffActive
          ? html`
            <div style="padding:10px 20px 0">
              <div class="error-banner" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
                <span>
                  模型请求连续失败 ${sched.consecutiveErrors} 次，已指数退避（${fmtCountdown(sched.backoffUntil, nowMs)}后重试）${sched.lastFailureReason ? `：${sched.lastFailureReason}` : ''}
                </span>
                <button class="btn sm primary" disabled=${retryingBackoff} onClick=${retrySchedulerBackoff}>立即重试</button>
              </div>
            </div>`
          : null}
        ${showRpBanner
          ? html`
            <div style="padding:10px 20px 0">
              <div class="warn-banner" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
                <span>${formatRoleProfileNotice(rp)}</span>
                <span style="display:inline-flex;gap:6px;flex-shrink:0">
                  <button class="btn sm primary" disabled=${distillingProfile} onClick=${manualDistillRoleProfile}>
                    ${distillingProfile ? '提炼中…' : '立即手动提炼'}
                  </button>
                  ${tab !== 'providers'
                    ? html`<button class="btn sm" onClick=${() => setTab('providers')}>去设置</button>`
                    : null}
                  <button class="btn sm" onClick=${() => setDismissedProfileKey(rpNoticeKey)}>稍后</button>
                </span>
              </div>
            </div>`
          : null}
        ${errorMsg
          ? html`
            <div style="padding:10px 20px 0">
              <div class="error-banner" style="display:flex;justify-content:space-between;align-items:center">
                <span>${errorMsg}</span>
                <button class="btn sm" onClick=${() => setErrorMsg('')}>关闭</button>
              </div>
            </div>`
          : null}
        ${tab === 'chat'
          ? html`<${ChatPanel} runtime=${rt} turns=${turns} liveTurn=${liveTurn} onRefresh=${refreshAll} onError=${setErrorMsg} />`
          : tab === 'eval'
            ? html`<${EvalPanel} onError=${setErrorMsg} />`
            : tab === 'qq'
              ? html`<${QQSettingsPanel} statusData=${statusData} onRefresh=${refreshAll} onError=${setErrorMsg} />`
              : tab === 'providers'
                ? html`<${ProvidersPanel} statusData=${statusData} onRefresh=${refreshAll} onError=${setErrorMsg} />`
                : tab === 'stickers'
                  ? html`<${StickersPanel} statusData=${statusData} onError=${setErrorMsg} />`
                  : tab === 'people'
                    ? html`<${PeoplePanel} onRefresh=${refreshAll} onError=${setErrorMsg} />`
                    : tab === 'memory'
                      ? html`<${MemoryPanel} statusData=${statusData} onRefresh=${refreshAll} onError=${setErrorMsg} />`
                      : tab === 'life'
                        ? html`<${LifePanel} statusData=${statusData} liveSoloTurn=${liveSoloTurn} devLogEvent=${devLogEvent} onRefresh=${refreshAll} onError=${setErrorMsg} />`
                        : html`<${RuntimePanel} statusData=${statusData} onRefresh=${refreshAll} onError=${setErrorMsg} />`}
      </main>
    </div>
  `;
}

render(html`<${App} />`, document.getElementById('root'));
