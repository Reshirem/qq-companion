import { h, render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch, bootstrapTokenFromHash, openEventStream, setToken } from './api.js';
import { ChatPanel } from './panels/chat.js';
import { EvalPanel } from './panels/eval.js';
import { EvolutionPanel } from './panels/evolution.js';
import { LifePanel } from './panels/life.js';
import { MemoryPanel } from './panels/memory.js';
import { ProvidersPanel } from './panels/providers.js';
import { QQSettingsPanel } from './panels/qq-settings.js';
import { RuntimePanel } from './panels/runtime.js';
import { StickersPanel } from './panels/stickers.js';

import { Navigation, parseRoute } from './navigation.js';
import { Overview } from './panels/overview.js';

const panels = { home: Overview, chat: ChatPanel, life: LifePanel, memory: MemoryPanel, evolution: EvolutionPanel, eval: EvalPanel };
const settings = { runtime: RuntimePanel, qq: QQSettingsPanel, stickers: StickersPanel };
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
  const [tokenReady, setTokenReady] = useState(() => Boolean(bootstrapTokenFromHash()));
  const [tokenInput, setTokenInput] = useState('');
  const [{ tab, view, evalId }, setRoute] = useState(() => parseRoute(location.hash));
  useEffect(() => {
    let current = location.hash;
    const navigate = () => {
      if (document.querySelector('[data-unsaved]') && !window.confirm('离开会放弃未保存的记忆编辑，确定离开？')) {
        history.replaceState(null, '', location.pathname + location.search + current);
        return;
      }
      current = location.hash;
      setRoute(parseRoute(current));
    };
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, []);
  useEffect(() => {
    document.querySelector('.page-head [aria-current]')?.scrollIntoView({block:'nearest', inline:'nearest'});
  }, [tab, view, tokenReady]);
  const [statusData, setStatusData] = useState(null);
  const [turns, setTurns] = useState([]);
  const [liveTurn, setLiveTurn] = useState(null);
  const [liveEvoTurn, setLiveEvoTurn] = useState(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [retryingBackoff, setRetryingBackoff] = useState(false);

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
      setLiveEvoTurn((prev) => mergeActiveSnapshot(prev, st?.activeEvoTurn || null));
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
      },
      evo_status: (evolution) => {
        setStatusData((prev) => (prev ? { ...prev, evolution } : { evolution }));
        if (!evolution?.running) setLiveEvoTurn(null);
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
      evo_turn_start: (ev) => setLiveEvoTurn({ turnId: ev.turnId, promptPreview: ev.promptPreview, text: '', thinking: '', tools: [] }),
      evo_text_delta: (ev) => setLiveEvoTurn((prev) => appendTurnText(prev, ev, 'text')),
      evo_thought_delta: (ev) => setLiveEvoTurn((prev) => appendTurnText(prev, ev, 'thinking')),
      evo_tool_call: (ev) => setLiveEvoTurn((prev) => upsertTurnTool(prev, ev)),
      evo_tool_update: (ev) => setLiveEvoTurn((prev) => upsertTurnTool(prev, ev)),
      evo_turn_end: () => {
        setLiveEvoTurn(null);
        refreshAll();
      },
      delegate_done: () => refreshAll(),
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
  const Panel = tab === 'settings' ? settings[view] || ProvidersPanel :
    tab === 'memory' && view !== 'library' ? LifePanel : panels[tab];
  return html`
    <div class="shell">
      <${Navigation} tab=${tab} view=${view} statusData=${statusData}/>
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
        ${errorMsg
          ? html`
            <div style="padding:10px 20px 0">
              <div class="error-banner" style="display:flex;justify-content:space-between;align-items:center">
                <span>${errorMsg}</span>
                <button class="btn sm" onClick=${() => setErrorMsg('')}>关闭</button>
              </div>
            </div>`
          : null}
        ${statusData?.config ? html`<${Panel}
          key=${tab + '/' + view}
          view=${view} statusData=${statusData} runtime=${rt}
          providers=${statusData.config.providers || []}
          activeProviderId=${statusData.config.grok?.providerId || ''}
          activeConfigModel=${statusData.config.grok?.model || ''}
          turns=${turns} liveTurn=${liveTurn} liveEvoTurn=${liveEvoTurn}
          openEval=${id => { location.hash = '#/eval/' + id; }} initialId=${evalId}
          onRefresh=${refreshAll} onError=${setErrorMsg}
        />` : html`<div class="empty">正在读取工作台…</div>`}
      </main>
    </div>
  `;
}

render(html`<${App} />`, document.getElementById('root'));
