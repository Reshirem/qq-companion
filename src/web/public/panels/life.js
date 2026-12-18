import { PersonalLife } from './personal-life.js';
import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch } from '../api.js';

const html = htm.bind(h);

function fmtTime(ms) {
  if (!ms) return '-';
  try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }); } catch { return String(ms); }
}

export function LifePanel({ openEval, statusData, onRefresh, onError }) {
  const [intents, setIntents] = useState([]);
  const [thoughts, setThoughts] = useState([]);
  const [delegates, setDelegates] = useState([]);
  const [agyModels, setAgyModels] = useState([]);
  const [busy, setBusy] = useState(false);

  const auto = statusData?.config?.autonomy || {};
  const memCfg = auto.routines?.memory_consolidate || {};
  const providers = statusData?.config?.providers || [];
  const fgCfg = statusData?.config?.brain?.foreground || { engine: 'native', providerId: '', model: '', reasoningEffort: 'low' };
  const delCfg = statusData?.config?.brain?.delegate || null;

  const [allowPrivate, setAllowPrivate] = useState(auto.proactiveAllowPrivate !== false);
  const [allowGroups, setAllowGroups] = useState((auto.proactiveAllowGroups || []).join(', '));
  const [cooldownMin, setCooldownMin] = useState(auto.proactiveCooldownMin ?? 180);
  const [maxDaily, setMaxDaily] = useState(auto.maxDailyProactivePerKey ?? 2);

  const [memEnabled, setMemEnabled] = useState(Boolean(memCfg.enabled));
  const [memTime, setMemTime] = useState(memCfg.time || '04:00');
  const [memProviderId, setMemProviderId] = useState(memCfg.providerId || '');
  const [memModel, setMemModel] = useState(memCfg.model || '');
  const [memEffort, setMemEffort] = useState(memCfg.reasoningEffort || '');

  const [delEnabled, setDelEnabled] = useState(Boolean(delCfg && delCfg.model));
  const [delEngine, setDelEngine] = useState(delCfg?.engine || 'native');
  const [delProviderId, setDelProviderId] = useState(delCfg?.providerId || fgCfg.providerId || providers[0]?.id || '');
  const [delModel, setDelModel] = useState(delCfg?.model || fgCfg.model || '');
  const [delEffort, setDelEffort] = useState(delCfg?.reasoningEffort || 'medium');

  useEffect(() => {
    setAllowPrivate(auto.proactiveAllowPrivate !== false);
    setAllowGroups((auto.proactiveAllowGroups || []).join(', '));
    setCooldownMin(auto.proactiveCooldownMin ?? 180);
    setMaxDaily(auto.maxDailyProactivePerKey ?? 2);
    setMemEnabled(Boolean(memCfg.enabled));
    setMemTime(memCfg.time || '04:00');
    setMemProviderId(memCfg.providerId || '');
    setMemModel(memCfg.model || '');
    setMemEffort(memCfg.reasoningEffort || '');
  }, [JSON.stringify(statusData?.config?.autonomy)]);

  useEffect(() => {
    setDelEnabled(Boolean(delCfg && delCfg.model));
    setDelEngine(delCfg?.engine || 'native');
    setDelProviderId(delCfg?.providerId || fgCfg.providerId || providers[0]?.id || '');
    setDelModel(delCfg?.model || fgCfg.model || '');
    setDelEffort(delCfg?.reasoningEffort || 'medium');
  }, [delCfg?.engine, delCfg?.providerId, delCfg?.model, delCfg?.reasoningEffort]);

  async function loadLists() {
    try {
      const [iRes, tRes, dRes, agy] = await Promise.all([
        apiFetch('/api/life/intents?status=all&limit=30'),
        apiFetch('/api/life/thoughts?status=all&limit=25'),
        apiFetch('/api/life/delegates?limit=25'),
        apiFetch('/api/brain/agy-catalog').catch(() => null),
      ]);
      setIntents(iRes.items || []);
      setThoughts(tRes.items || []);
      setDelegates(dRes.items || []);
      if (agy?.models?.items) setAgyModels(agy.models.items);
    } catch (err) {
      onError(err.message);
    }
  }

  useEffect(() => { loadLists(); }, [
    statusData?.life?.counts?.pendingIntents,
    statusData?.life?.counts?.readyThoughts,
    statusData?.life?.counts?.runningDelegates,
  ]);

  async function saveDelegateBrain() {
    setBusy(true);
    try {
      await apiFetch('/api/brain/config', {
        method: 'POST',
        body: {
          delegate: delEnabled
            ? {
                engine: delEngine,
                providerId: delEngine === 'agy' ? '' : delProviderId,
                model: delModel.trim(),
                reasoningEffort: delEffort,
              }
            : null,
        },
      });
      await onRefresh();
      await loadLists();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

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
        body: {
          proactiveAllowPrivate: allowPrivate,
          proactiveAllowGroups: allowGroups,
          proactiveCooldownMin: Number(cooldownMin),
          maxDailyProactivePerKey: Number(maxDaily),
          routines: {
            memory_consolidate: {
              enabled: memEnabled,
              time: memTime.trim(),
              providerId: memProviderId,
              model: memModel.trim(),
              reasoningEffort: memEffort,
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

  const life = statusData?.life || {};
  const memState = life.memoryRoutine?.state || {};
  const effectiveDel = life.runner?.effectiveDelegateBrain || delCfg || fgCfg;

  return html`
    <div class="runtime-wrap">
      <div class="runtime-grid">
        <${PersonalLife} life=${life} providers=${providers} fallback=${effectiveDel} openEval=${openEval} onRefresh=${onRefresh} onError=${onError} />
        <div class="card">
          <h3>日常委派主脑</h3>
          <div class="msg-meta" style="margin-bottom:8px">
            <span class="pill mono">当前生效：${effectiveDel?.engine || 'native'}/${effectiveDel?.model || '-'}</span>
            <span class="pill ${life.counts?.runningDelegates ? 'warn' : ''}">运行中委派：${life.counts?.runningDelegates ?? 0}</span>
          </div>
          <div class="msg-meta" style="margin-bottom:8px">
            专门承接 <span class="mono">self_delegate</span>（群聊/私聊调查排查）与 <span class="mono">solo</span> 预约，默认跟随前台主脑，绝不占用「自主成长」配额或任务队列。
          </div>
          <div style="display:grid;gap:8px">
            <label class="msg-meta">
              <input type="checkbox" checked=${delEnabled} onChange=${(e) => setDelEnabled(e.target.checked)} />
              指定独立的日常委派大脑（不勾选则默认跟随前台 ${fgCfg.engine}/${fgCfg.model}）
            </label>
            ${delEnabled
              ? html`
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
                  <label>委派引擎
                    <select value=${delEngine} onChange=${(e) => setDelEngine(e.target.value)}>
                      <option value="native">Native（Pi 引擎 · 推荐）</option>
                      <option value="agy">Antigravity CLI（agy）</option>
                      <option value="grok">Grok ACP（兼容旧版）</option>
                    </select>
                  </label>
                  ${delEngine !== 'agy'
                    ? html`
                      <label>供应商渠道
                        <select value=${delProviderId} onChange=${(e) => setDelProviderId(e.target.value)}>
                          ${delEngine === 'grok' ? html`<option value="">Grok 官方默认</option>` : null}
                          ${providers.map((p) => html`<option value=${p.id}>${p.name} (${p.id})</option>`)}
                        </select>
                      </label>`
                    : null}
                  <label>模型 ID
                    ${delEngine === 'agy' && agyModels.length
                      ? html`
                        <select value=${delModel} onChange=${(e) => setDelModel(e.target.value)}>
                          ${!agyModels.some((m) => m.id === delModel) && delModel ? html`<option value=${delModel}>${delModel}</option>` : null}
                          ${agyModels.map((m) => html`<option value=${m.id}>${m.label}</option>`)}
                        </select>`
                      : html`<input value=${delModel} onInput=${(e) => setDelModel(e.target.value)} placeholder="例如 gpt-6.3-astra" />`}
                  </label>
                  ${delEngine !== 'agy'
                    ? html`
                      <label>思考档
                        <select value=${delEffort} onChange=${(e) => setDelEffort(e.target.value)}>
                          ${['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((ef) => html`<option value=${ef}>${ef}</option>`)}
                        </select>
                      </label>`
                    : null}
                </div>`
              : null}
            <button class="btn primary" disabled=${busy || (delEnabled && !delModel.trim())} onClick=${saveDelegateBrain}>保存日常委派大脑</button>
          </div>
        </div>

        <div class="card">
          <h3>主动联系策略 & 当前自然状态</h3>
          <div class="msg-meta" style="margin-bottom:8px">
            状态：${life.state?.statusText || '无'} · 焦点：${life.state?.focus || '无'}
          </div>
          <div style="display:grid;gap:8px">
            <label class="msg-meta">
              <input type="checkbox" checked=${allowPrivate} onChange=${(e) => setAllowPrivate(e.target.checked)} />
              允许主动找号主私聊分享
            </label>
            <label>允许主动开话题的群号（逗号分隔）
              <input value=${allowGroups} onInput=${(e) => setAllowGroups(e.target.value)} placeholder="留空表示仅号主私聊" />
            </label>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
              <label>单会话主动冷却 (分)<input type="number" min="5" max="1440" value=${cooldownMin} onInput=${(e) => setCooldownMin(e.target.value)} /></label>
              <label>单会话每日上限<input type="number" min="1" max="20" value=${maxDaily} onInput=${(e) => setMaxDaily(e.target.value)} /></label>
            </div>
            <button class="btn primary" disabled=${busy} onClick=${saveLifeConfig}>保存生活与记忆配置</button>
          </div>
        </div>

        <div class="card">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <h3 style="margin:0">每日夜间爬楼记忆整理</h3>
            <button class="btn sm primary" disabled=${busy || life.running} onClick=${runMemoryNow}>立即整理一次</button>
          </div>
          <div class="msg-meta" style="margin:6px 0">
            上次：${fmtTime(memState.lastRunAt)} · 状态：${memState.lastStatus || '未运行'} · 追踪会话：${life.memoryRoutine?.trackedScopeCount ?? 0}
          </div>
          ${memState.lastSummary ? html`<div class="msg-meta">摘要：${memState.lastSummary}</div>` : null}
          ${memState.lastError ? html`<div class="error-banner">${memState.lastError}</div>` : null}
          <div style="display:grid;gap:8px;margin-top:8px">
            <label class="msg-meta">
              <input type="checkbox" checked=${memEnabled} onChange=${(e) => setMemEnabled(e.target.checked)} />
              开启每日定时增量爬楼整理活页纸
            </label>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
              <label>每日触发时间 (HH:MM)<input value=${memTime} onInput=${(e) => setMemTime(e.target.value)} /></label>
              <label>整理渠道
                <select value=${memProviderId} onChange=${(e) => setMemProviderId(e.target.value)}>
                  <option value="">跟随日常委派/前台大脑 (无工具)</option>
                  ${providers.map((p) => html`<option value=${p.id}>${p.name} (${p.id})</option>`)}
                </select>
              </label>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
              <label>模型（留空跟随默认）<input value=${memModel} onInput=${(e) => setMemModel(e.target.value)} /></label>
              <label>思考档
                <select value=${memEffort} onChange=${(e) => setMemEffort(e.target.value)}>
                  <option value="">默认</option>
                  ${['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((ef) => html`<option value=${ef}>${ef}</option>`)}
                </select>
              </label>
            </div>
          </div>
          <button class="btn" disabled=${busy} onClick=${saveLifeConfig}>保存整理设置</button>
        </div>

        <div class="card" style="grid-column: 1 / -1">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <h3 style="margin:0">日常后台委派任务记录（self_delegate · ${delegates.length} 条）</h3>
            <button class="btn sm" disabled=${busy} onClick=${loadLists}>刷新</button>
          </div>
          <div style="margin-top:8px;display:grid;gap:6px">
            ${delegates.length === 0
              ? html`<div class="msg-meta">暂无日常委派任务记录。群聊或私聊里交代调查、查资料等重活时会自动派发到这里，与「自主成长」完全隔离。</div>`
              : delegates.map((d) => html`
                <div style="padding:8px 10px;border:1px solid var(--border);border-radius:6px">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                    <div class="msg-meta">
                      <span class="pill mono">#${d.id}</span>
                      <span class="pill ${d.status === 'completed' ? 'ok' : d.status === 'running' ? 'warn' : 'danger'}">${d.status}</span>
                      <span class="pill ${d.trustOrigin === 'external' ? 'warn' : 'ok'}">${d.trustOrigin || 'trusted'}</span>
                      <span class="pill mono">${d.engine}/${d.model}</span>
                      <strong>${d.title}</strong>
                      <span>→ ${d.notifyTargetKey || 'webui'}</span>
                    </div>
                    ${d.status === 'running'
                      ? html`<button class="btn sm danger" disabled=${busy} onClick=${() => cancelDelegate(d.id)}>中止</button>`
                      : null}
                  </div>
                  ${(d.summary || d.errorText)
                    ? html`<div class="msg-meta" style="margin-top:4px">${(d.summary || d.errorText).slice(0, 260)}</div>`
                    : null}
                </div>`)}
          </div>
        </div>

        <div class="card">
          <h3>待交接念头（${thoughts.length}）</h3>
          <div style="display:grid;gap:6px">
            ${thoughts.length === 0
              ? html`<div class="msg-meta">暂无待分享念头。</div>`
              : thoughts.map((t) => html`
                <div style="padding:6px 8px;border:1px solid var(--border);border-radius:6px">
                  <div class="msg-meta">
                    <span class="pill">#${t.id}</span>
                    <span class="pill ${t.status === 'ready' ? 'warn' : ''}">${t.status}</span>
                    <span>${t.targetKey || '号主私聊'}</span>
                  </div>
                  <div>${t.summary}</div>
                  ${t.status === 'ready'
                    ? html`<div class="topbar-group" style="margin-top:4px">
                        <button class="btn sm primary" disabled=${busy} onClick=${() => handoffThought(t.id)}>立即交接发送</button>
                        <button class="btn sm" disabled=${busy} onClick=${() => dismissThought(t.id)}>略过</button>
                      </div>`
                    : null}
                </div>`)}
          </div>
        </div>

        <div class="card">
          <h3>定时预约提醒（${intents.length}）</h3>
          <div style="display:grid;gap:6px">
            ${intents.length === 0
              ? html`<div class="msg-meta">暂无预约记录。</div>`
              : intents.map((it) => html`
                <div style="padding:6px 8px;border:1px solid var(--border);border-radius:6px">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
                    <div class="msg-meta">
                      <span class="pill">#${it.id}</span>
                      <span class="pill">${it.kind}</span>
                      <span class="pill ${it.status === 'pending' ? 'warn' : ''}">${it.status}</span>
                      <strong>${it.title}</strong>
                    </div>
                    ${it.status === 'pending'
                      ? html`<button class="btn sm" disabled=${busy} onClick=${() => updateIntent(it.id, 'canceled')}>取消</button>`
                      : null}
                  </div>
                  <div class="msg-meta">到期：${fmtTime(it.dueAt)}${it.targetKey ? ` · 目标：${it.targetKey}` : ''}</div>
                </div>`)}
          </div>
        </div>
      </div>
    </div>
  `;
}
