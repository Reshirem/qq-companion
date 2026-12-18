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
  const [evalId, setEvalId] = useState(null);
  const [tab, setTab] = useState('chat');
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
  const gateEnabled = Boolean(statusData?.config?.decisionGate?.enabled);
  const evoSt = statusData?.evolution;
  const memRoutineOn = Boolean(statusData?.life?.memoryRoutine?.enabled);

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
          <button class=${tab === 'eval' ? 'active' : ''} onClick=${() => { setEvalId(null); setTab('eval'); }}>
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
            <span class="pill ${gateEnabled ? 'ok' : ''}">
              ${gateEnabled
                ? (statusData?.config?.decisionGate?.dryRun ? '影子' : '开启')
                : '关闭'}
            </span>
          </button>
          <button class=${tab === 'stickers' ? 'active' : ''} onClick=${() => setTab('stickers')}>
            <span>商城表情</span>
          </button>
          <button class=${tab === 'memory' ? 'active' : ''} onClick=${() => setTab('memory')}>
            <span>长期记忆</span>
            <span class="pill mono ${statusData?.memory?.enabled ? 'ok' : ''}">
              ${statusData?.memory?.enabled ? `${statusData?.memory?.docCount ?? 0} 篇` : '关闭'}
            </span>
          </button>
          <button class=${tab === 'evolution' ? 'active' : ''} onClick=${() => setTab('evolution')}>
            <span>自主成长</span>
            <span class="pill ${evoSt?.running ? 'warn' : evoSt?.paused ? 'danger' : evoSt?.enabled ? 'ok' : ''}">
              ${evoSt?.running
                ? '演进中'
                : evoSt?.paused
                  ? '暂停'
                  : (evoSt?.counts?.observingRuns || 0) > 0
                    ? `观测${evoSt.counts.observingRuns}`
                    : evoSt?.enabled
                      ? '巡航'
                      : '待命'}
            </span>
          </button>
          <button class=${tab === 'life' ? 'active' : ''} onClick=${() => setTab('life')}>
            <span>生活与记忆</span>
            <span class="pill ${(statusData?.life?.counts?.readyThoughts || 0) > 0 ? 'warn' : memRoutineOn ? 'ok' : ''}">
              ${(statusData?.life?.counts?.readyThoughts || 0) > 0
                ? `${statusData.life.counts.readyThoughts}念头`
                : memRoutineOn
                  ? '定时'
                  : '就绪'}
            </span>
          </button>
          <button class=${tab === 'runtime' ? 'active' : ''} onClick=${() => setTab('runtime')}>
            <span>双脑与角色</span>
          </button>
        </nav>
        <div class="side-foot">
          <div class="mono">[${rt?.engine || 'grok'}] ${rt?.model || 'grok-4.7'} (${rt?.reasoningEffort || 'low'})</div>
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
          ? html`<${ChatPanel}
              runtime=${rt}
              providers=${statusData?.config?.providers || []}
              activeProviderId=${statusData?.config?.grok?.providerId || ''}
              activeConfigModel=${statusData?.config?.grok?.model || ''}
              turns=${turns}
              liveTurn=${liveTurn}
              onRefresh=${refreshAll}
              onError=${setErrorMsg}
            />`
          : tab === 'eval'
            ? html`<${EvalPanel} initialId=${evalId} onError=${setErrorMsg} />`
            : tab === 'qq'
              ? html`<${QQSettingsPanel} statusData=${statusData} onRefresh=${refreshAll} onError=${setErrorMsg} />`
              : tab === 'providers'
                ? html`<${ProvidersPanel} statusData=${statusData} onRefresh=${refreshAll} onError=${setErrorMsg} />`
                : tab === 'stickers'
                  ? html`<${StickersPanel} statusData=${statusData} onError=${setErrorMsg} />`
                  : tab === 'memory'
                    ? html`<${MemoryPanel} statusData=${statusData} onRefresh=${refreshAll} onError=${setErrorMsg} />`
                    : tab === 'evolution'
                      ? html`<${EvolutionPanel} statusData=${statusData} liveEvoTurn=${liveEvoTurn} onRefresh=${refreshAll} onError=${setErrorMsg} />`
                      : tab === 'life'
                        ? html`<${LifePanel} openEval=${id => { setEvalId(id); setTab('eval'); }} statusData=${statusData} onRefresh=${refreshAll} onError=${setErrorMsg} />`
                        : html`<${RuntimePanel} statusData=${statusData} onRefresh=${refreshAll} onError=${setErrorMsg} />`}
      </main>
    </div>
  `;
}

render(html`<${App} />`, document.getElementById('root'));
