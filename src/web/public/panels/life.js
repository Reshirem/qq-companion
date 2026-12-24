import { profileLabel } from './channels.js';
import { PersonalLife } from './personal-life.js';
import { h } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch } from '../api.js';

const html = htm.bind(h);

const labels = {
  queued:'排队中', waiting:'等待子任务', canceling:'中止中',
  ok:'完成', error:'出错', skipped:'跳过', running:'进行中', completed:'已完成', failed:'失败', canceled:'已取消',
  ready:'待分享', handed_off:'已交接', sent:'已发送', dismissed:'已略过', expired:'已过期',
  pending:'待执行', triggered:'已触发', done:'已完成', reminder:'提醒', followup:'跟进', activity:'活动', solo:'独处预约',
};

function fmtTime(ms) {
  if (!ms) return '-';
  try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }); } catch { return String(ms); }
}

const deliveryLabels = {
  private: '私人作品', pending: '待发送', sending: '发送中', sent: '已发送',
  failed: '发送失败', unknown: '投递结果未知，请核对原会话', withdrawn: '原请求已撤回',
};

export async function loadDrawingPreview(id) {
  const data = await apiFetch('/api/life/drawings/preview?id=' + encodeURIComponent(id));
  const image = data.images?.[0];
  if (!image?.data || !/^image\/(png|jpeg|gif|webp)$/.test(image.mimeType)) throw new Error('预览图片不可用');
  return 'data:' + image.mimeType + ';base64,' + image.data;
}

function DrawingDetails({ task, preview, selectDrawing }) {
  const art = task.drawing;
  const ready = task.status === 'completed' && art.outputPath;
  const delivery = art.deliveryStatus;
  const tone = delivery === 'sent' ? 'ok' : delivery === 'failed' ? 'danger' : delivery === 'unknown' ? 'warn' : '';
  return html`
    <div class="msg-meta">
      <span class="pill">绘图</span>
      ${art.requestRecalled && delivery !== 'withdrawn' && html`<span class="pill">原请求已撤回</span>`}
      ${art.requesterId && html`<span>委托人 ${art.requesterId} · ${task.sourceScope}</span>`}
      <span>${ready ? '生成于 ' + fmtTime(task.finishedAt) : '创建于 ' + fmtTime(task.startedAt)}</span>
      ${ready && html`
        ${art.width && art.height && html`<span>${art.width} × ${art.height}</span>`}
        <span class=${'pill ' + tone}>${deliveryLabels[delivery] || delivery}</span>
        ${art.sentMessageId && html`<span>回执 ${art.sentMessageId}</span>`}
        <button type="button" class="btn sm" aria-expanded=${!!preview?.url} disabled=${preview?.loading}
          onClick=${() => selectDrawing(preview?.url ? null : task.id)}>
          ${preview?.url ? '收起预览' : preview?.loading ? '加载中…' : '预览作品'}
        </button>`}
    </div>
    ${art.deliveryError && html`<div class="error-banner">${art.deliveryError}</div>`}
    ${preview?.error && html`<div class="error-banner" role="alert">${preview.error}</div>`}
    ${preview?.url && html`<img alt=${task.title} src=${preview.url}
      style="display:block;max-width:100%;max-height:320px;border-radius:8px;margin:8px 0" />`}
    <details class="msg-details">
      <summary>绘图详情</summary>
      ${art.previousId && html`<div>续画自 #${art.previousId}</div>`}
      ${art.originalId && art.originalId !== art.previousId && html`<div>初稿 #${art.originalId}</div>`}
      ${art.referencePaths?.length > 0 && html`<div>参考图 ${art.referencePaths.length} 张　${ready || art.referenceCheck ?
        ({ passed:'已传给绘图工具', missing:'绘图工具有遗漏', unknown:'传入情况未核实' }[art.referenceCheck] || '传入情况未核实') : ''}</div>`}
      ${art.requestMessageId && html`<div>原消息 ${art.requestMessageId}　${art.requestText}</div>`}
      <div class="body-text">${task.prompt}</div>
      ${art.aspectRatio && html`<div>期望比例 ${art.aspectRatio}</div>`}
      ${art.outputPath && html`<div>保存位置　<code>${art.outputPath}</code></div>`}
    </details>`;
}

export function DelegateTree({ delegates, runner, busy, cancelDelegate, drawingView = {} }) {
  const { preview, selectDrawing } = drawingView;
  const resources = runner?.resources;
  const active = new Map((runner?.delegateTasks || []).map(item => [item.id, item]));
  const children = new Map();
  const ids = new Set(delegates.map(d => d.id));
  for (const d of delegates) {
    const parent = ids.has(d.parentTaskId) ? d.parentTaskId : 0;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(d);
  }
  const rows = [];
  function visit(parent, depth) {
    for (const d of children.get(parent) || []) {
      const info = active.get(d.id);
      const state = info?.phase || d.status;
      rows.push(html`
        <article key=${d.id} class="list-row" style=${{marginLeft: Math.min(depth, 6) * 16}}>
          <div class="spread">
            <strong>${depth ? '↳ ' : ''}${d.title}</strong>
            ${d.status === 'running' && html`<button class="btn sm danger" disabled=${busy || state === 'canceling'} onClick=${() => cancelDelegate(d.id)}>中止</button>`}
          </div>
          <div class="msg-meta">#${d.id} · ${labels[state] || state} · ${d.parentTaskId ? '交还任务 #' + d.parentTaskId : d.replyTarget || d.notifyTargetKey || 'webui'} · ${d.trustOrigin} · ${d.engine}/${d.model}</div>
          ${info && html`<div class="msg-meta">${info.queueReason} 已用 ${Math.floor(info.elapsedMs / 1000)} 秒 · 最近进展 ${fmtTime(info.lastProgressAt)}</div>`}
          ${d.errorText && html`<div class="error-banner">${d.errorText}</div>`}
          ${d.drawing
            ? html`<${DrawingDetails} task=${d} preview=${preview?.id === d.id ? preview : null} selectDrawing=${selectDrawing} />`
            : d.summary && html`<details><summary>查看结果</summary><div class="body-text">${d.summary}</div></details>`}
        </article>`);
      visit(d.id, depth + 1);
    }
  }
  visit(0, 0);
  return html`<div style="margin-top:8px;display:grid;gap:6px">
    ${resources && html`<div class="msg-meta">共享后台名额 ${resources.active}/${resources.limit} · 排队 ${resources.queued}${resources.foreground ? ' · 前台优先' : ''}</div>`}
    ${rows.length ? rows : html`<div class="msg-meta">暂无委派记录</div>`}
  </div>`;
}

export { ModelField as MemoryModelField } from './routing.js';

function contactFields(auto) {
  return {
    proactiveMode: auto.proactiveMode || 'rules',
    proactiveAllowPrivate: auto.proactiveAllowPrivate !== false,
    proactiveAllowGroups: (auto.proactiveAllowGroups || []).join(', '),
    proactiveCooldownMin: auto.proactiveCooldownMin ?? 180,
    maxDailyProactivePerKey: auto.maxDailyProactivePerKey ?? 2,
    requireReplyBeforeFollowup: auto.requireReplyBeforeFollowup !== false,
  };
}

export function ContactSettings({ values, active, onChange }) {
  const rules = values.proactiveMode === 'rules';
  return html`
    <label>联系策略
      <select value=${values.proactiveMode} onChange=${e => onChange({ proactiveMode: e.target.value })}>
        <option value="autonomous">自主联系</option>
        <option value="rules">按规则联系</option>
      </select>
    </label>
    <div class="msg-meta" aria-live="polite">
      当前${active === 'autonomous' ? '由角色自主联系' : '按规则联系'}${active !== values.proactiveMode && '，保存后切换'}。只在 QQ 通道允许的会话中联系。
    </div>
    ${!rules ? html`<div class="msg-meta">由角色自行决定何时联系谁。原有规则会保留，切回后生效。</div>` : html`
      <label class="msg-meta">
        <input type="checkbox" checked=${values.proactiveAllowPrivate} onChange=${e => onChange({ proactiveAllowPrivate: e.target.checked })} />
        允许主动私聊
      </label>
      <label>允许主动开话题的群号（逗号分隔）
        <input value=${values.proactiveAllowGroups} onInput=${e => onChange({ proactiveAllowGroups: e.target.value })} placeholder="留空表示不主动联系群聊" />
      </label>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
        <label>单会话冷却（分钟）<input type="number" min="5" max="1440" value=${values.proactiveCooldownMin} onInput=${e => onChange({ proactiveCooldownMin: e.target.value })} /></label>
        <label>单会话每日上限<input type="number" min="1" max="20" value=${values.maxDailyProactivePerKey} onInput=${e => onChange({ maxDailyProactivePerKey: e.target.value })} /></label>
      </div>
      <label class="msg-meta">
        <input type="checkbox" checked=${values.requireReplyBeforeFollowup} onChange=${e => onChange({ requireReplyBeforeFollowup: e.target.checked })} />
        等待对方回应后再主动联系
      </label>`}
  `;
}

export function LifePanel({ view, openEval, statusData, onRefresh, onError }) {
  const [intents, setIntents] = useState([]);
  const [thoughts, setThoughts] = useState([]);
  const [delegates, setDelegates] = useState([]);
  const [preview, setPreview] = useState(null);
  const delegateLoad = useRef(0);
  const [busy, setBusy] = useState(false);

  const auto = statusData?.config?.autonomy || {};
  const memCfg = auto.routines?.memory_consolidate || {};
  const fgCfg = statusData?.config?.brain?.foreground || { engine: 'native', providerId: '', model: '', reasoningEffort: 'low' };
  const delCfg = statusData?.config?.brain?.delegate || null;
  const inherited = delCfg?.model ? delCfg : fgCfg;
  const memoryBrain = {
    engine: memCfg.engine || (memCfg.providerId ? 'native' : inherited.engine),
    providerId: memCfg.providerId || (memCfg.engine ? '' : inherited.providerId),
    model: memCfg.model || inherited.model,
    reasoningEffort: memCfg.reasoningEffort || (!memCfg.providerId && !memCfg.engine ? inherited.reasoningEffort : ''),
  };

  const [contact, setContact] = useState(() => contactFields(auto));

  const [memEnabled, setMemEnabled] = useState(Boolean(memCfg.enabled));
  const [memTime, setMemTime] = useState(memCfg.time || '04:00');

  useEffect(() => {
    setContact(contactFields(auto));
    setMemEnabled(Boolean(memCfg.enabled));
    setMemTime(memCfg.time || '04:00');
  }, [JSON.stringify(statusData?.config?.autonomy)]);

  async function selectDrawing(id) {
    if (!id) return setPreview(null);
    const request = { id, loading: true };
    setPreview(request);
    try {
      const url = await loadDrawingPreview(id);
      setPreview(current => current === request ? { id, url } : current);
    } catch (err) {
      setPreview(current => current === request ? { id, error: err.message } : current);
    }
  }

  async function loadLists() {
    try {
      if (view === 'plans') setIntents((await apiFetch('/api/life/intents?status=all&limit=30')).items);
      if (view === 'thoughts') setThoughts((await apiFetch('/api/life/thoughts?status=all&limit=25')).items);
      if (view === 'delegates') {
        const revision = ++delegateLoad.current;
        const { items } = await apiFetch('/api/life/delegates?limit=25');
        if (revision === delegateLoad.current) setDelegates(items);
      }
    } catch (err) { onError(err.message); }
  }
  const life = statusData?.life || {};
  const count = { plans: life.counts?.pendingIntents, thoughts: life.counts?.readyThoughts, delegates: life.counts?.runningDelegates }[view];
  const drawingRevision = view === 'delegates' ? life.runner?.drawingRevision : null;
  useEffect(() => { loadLists(); }, [view, count, drawingRevision]);
  useEffect(() => { setPreview(null); }, [view]);

  async function cancelDelegate(id) {
    setBusy(true);
    try {
      await apiFetch('/api/life/delegates/cancel', { method: 'POST', body: { id } });
      await onRefresh();
      await loadLists();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveLifeConfig() {
    setBusy(true);
    try {
      await apiFetch('/api/life/config', {
        method: 'POST',
        body: view === 'rhythm' ? (contact.proactiveMode === 'rules' ? contact : { proactiveMode: 'autonomous' }) : {
          routines: {
            memory_consolidate: {
              enabled: memEnabled,
              time: memTime.trim(),
            },
          },
        },
      });
      await onRefresh();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function runMemoryNow() {
    setBusy(true);
    try {
      await apiFetch('/api/life/routines/run', { method: 'POST', body: { id: 'memory_consolidate' } });
      await onRefresh();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function updateIntent(id, status) {
    setBusy(true);
    try {
      await apiFetch('/api/life/intents/update', { method: 'POST', body: { id, status } });
      await loadLists();
      await onRefresh();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handoffThought(id) {
    setBusy(true);
    try {
      await apiFetch('/api/life/thoughts/handoff', { method: 'POST', body: { id } });
      await loadLists();
      await onRefresh();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function dismissThought(id) {
    setBusy(true);
    try {
      await apiFetch('/api/life/thoughts/resolve', { method: 'POST', body: { id, status: 'dismissed' } });
      await loadLists();
      await onRefresh();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const memState = life.memoryRoutine?.state || {};
  const effectiveDel = life.runner?.effectiveDelegateBrain || delCfg || fgCfg;

  return html`
    <div class="runtime-wrap">
      <div class="runtime-grid stack">
        ${['timeline','rhythm','desk','review'].includes(view) && html`
        <${PersonalLife} view=${view} life=${life} fallback=${inherited} openEval=${openEval} onRefresh=${onRefresh} onError=${onError} />`}
        ${view === 'rhythm' && html`
        <div class="card">
          <h3>日常委派主脑</h3>
          <div class="msg-meta" style="margin-bottom:8px">
            <span class="pill mono">${profileLabel(effectiveDel)}</span>
            <span class="pill ${life.counts?.runningDelegates ? 'warn' : ''}">运行中委派：${life.counts?.runningDelegates ?? 0}</span>
          </div>

          <div class="spread">
            <a href="#/settings/routing/delegate">配置委派模型和额度 ›</a>
            <a href="#/settings/routing/drawing">配置绘图渠道 ›</a>
          </div>
        </div>
        <div class="card">
          <h3>主动联系</h3>
          <div style="display:grid;gap:8px">
            <${ContactSettings} active=${auto.proactiveMode || 'rules'} values=${contact}
              onChange=${patch => setContact(prev => ({ ...prev, ...patch }))} />
            <button class="btn primary" disabled=${busy} onClick=${saveLifeConfig}>保存联系设置</button>
          </div>
        </div>`}
        ${view === 'routine' && html`
        <div class="card">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <h3 style="margin:0">每日记忆整理</h3>
            <button class="btn sm primary" disabled=${busy || life.running} onClick=${runMemoryNow}>立即整理一次</button>
          </div>
          <div class="msg-meta" style="margin:6px 0">
            上次：${fmtTime(memState.lastRunAt)} · 状态：${labels[memState.lastStatus] || memState.lastStatus || '未运行'} · 追踪会话：${life.memoryRoutine?.trackedScopeCount ?? 0}
          </div>
          ${memState.lastSummary ? html`<div class="msg-meta">摘要：${memState.lastSummary}</div>` : null}
          ${memState.lastError ? html`<div class="error-banner">${memState.lastError}</div>` : null}
          <div style="display:grid;gap:8px;margin-top:8px">
            <label class="msg-meta">
              <input type="checkbox" checked=${memEnabled} onChange=${(e) => setMemEnabled(e.target.checked)} />
              每日自动整理新增记忆
            </label>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
              <label>每日触发时间 (HH:MM)<input value=${memTime} onInput=${(e) => setMemTime(e.target.value)} /></label>
            </div>
            <div class="spread">
              <small>无工具整理　${profileLabel(memoryBrain)}</small>
              <a href="#/settings/routing/memory">配置整理模型和额度 ›</a>
            </div>
          </div>
          <button class="btn" disabled=${busy} onClick=${saveLifeConfig}>保存整理设置</button>
        </div>`}
        ${view === 'delegates' && html`
        <div class="card" style="grid-column: 1 / -1">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <h3 style="margin:0">后台委派（${delegates.length} 条）</h3>
            <button class="btn sm" disabled=${busy} onClick=${loadLists}>刷新</button>
          </div>
          <${DelegateTree} delegates=${delegates} runner=${life.runner} busy=${busy} cancelDelegate=${cancelDelegate}
            drawingView=${{ preview, selectDrawing }} />
        </div>`}
        ${view === 'thoughts' && html`
        <div class="card">
          <h3>分享念头（${thoughts.length}）</h3>
          <div style="display:grid;gap:6px">
            ${thoughts.length === 0
              ? html`<div class="msg-meta">暂无待分享念头。</div>`
              : thoughts.map((t) => html`
                <div class="list-row">
                  <div class="msg-meta">
                    <span class="pill">#${t.id}</span>
                    <span class="pill ${t.status === 'ready' ? 'warn' : ''}">${labels[t.status] || t.status}</span>
                    <span>${t.targetKey || '号主私聊'}</span>
                  </div>
                  <div>${t.summary}</div>
                  ${t.status === 'ready'
                    ? html`<div class="topbar-group" style="margin-top:4px">
                        <button class="btn sm primary" disabled=${busy} onClick=${() => handoffThought(t.id)}>交给前台</button>
                        <button class="btn sm" disabled=${busy} onClick=${() => dismissThought(t.id)}>略过</button>
                      </div>`
                    : null}
                </div>`)}
          </div>
        </div>`}
        ${view === 'plans' && html`
        <div class="card">
          <h3>定时预约（${intents.length}）</h3>
          <div style="display:grid;gap:6px">
            ${intents.length === 0
              ? html`<div class="msg-meta">暂无预约记录。</div>`
              : intents.map((it) => html`
                <div class="list-row">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
                    <div class="msg-meta">
                      <span class="pill">#${it.id}</span>
                      <span class="pill">${labels[it.kind] || it.kind}</span>
                      <span class="pill ${it.status === 'pending' ? 'warn' : ''}">${labels[it.status] || it.status}</span>
                      <strong>${it.title}</strong>
                    </div>
                    ${it.status === 'pending'
                      ? html`<button class="btn sm" disabled=${busy} onClick=${() => updateIntent(it.id, 'canceled')}>取消</button>`
                      : null}
                  </div>
                  <div class="msg-meta">到期：${fmtTime(it.dueAt)}${it.targetKey ? ` · 目标：${it.targetKey}` : ''}</div>
                </div>`)}
          </div>
        </div>`}
      </div>
    </div>
  `;
}
