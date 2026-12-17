import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch } from '../api.js';

const html = htm.bind(h);

function fmtTime(ms) {
  if (!ms) return '-';
  try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }); } catch { return String(ms); }
}

export function LifePanel({ statusData, onRefresh, onError }) {
  const [intents, setIntents] = useState([]);
  const [thoughts, setThoughts] = useState([]);
  const [busy, setBusy] = useState(false);

  const auto = statusData?.config?.autonomy || {};
  const memCfg = auto.routines?.memory_consolidate || {};
  const providers = statusData?.config?.providers || [];

  const [allowPrivate, setAllowPrivate] = useState(auto.proactiveAllowPrivate !== false);
  const [allowGroups, setAllowGroups] = useState((auto.proactiveAllowGroups || []).join(', '));
  const [cooldownMin, setCooldownMin] = useState(auto.proactiveCooldownMin ?? 180);
  const [maxDaily, setMaxDaily] = useState(auto.maxDailyProactivePerKey ?? 2);

  const [memEnabled, setMemEnabled] = useState(Boolean(memCfg.enabled));
  const [memTime, setMemTime] = useState(memCfg.time || '04:00');
  const [memProviderId, setMemProviderId] = useState(memCfg.providerId || '');
  const [memModel, setMemModel] = useState(memCfg.model || '');
  const [memEffort, setMemEffort] = useState(memCfg.reasoningEffort || '');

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
  }, [statusData?.config?.autonomy]);

  async function loadLists() {
    try {
      const [iRes, tRes] = await Promise.all([
        apiFetch('/api/life/intents?status=all&limit=30'),
        apiFetch('/api/life/thoughts?status=all&limit=25'),
      ]);
      setIntents(iRes.items || []);
      setThoughts(tRes.items || []);
    } catch (err) {
      onError(err.message);
    }
  }

  useEffect(() => { loadLists(); }, [statusData?.life?.counts?.pendingIntents, statusData?.life?.counts?.readyThoughts]);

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
  const delBrain = statusData?.config?.brain?.delegate;
  const evoBrain = statusData?.config?.brain?.evolution;

  return html`
    <div class="runtime-wrap">
      <div class="runtime-grid">
        <div class="card">
          <h3>主动联系策略 & 当前自然状态</h3>
          <div class="msg-meta" style="margin-bottom:8px">
            状态：${life.state?.statusText || '无'} · 焦点：${life.state?.focus || '无'}
          </div>
          <div class="msg-meta" style="margin-bottom:8px">
            <span class="pill mono">
              日常委派 / solo 大脑：${delBrain?.model ? `${delBrain.engine}/${delBrain.model}` : `跟随自主成长 (${evoBrain?.engine || 'agy'}/${evoBrain?.model || '-'})`}
            </span>
            <span>（可在「双脑与角色」独立配置）</span>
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
                  <option value="">跟随演进大脑 (无工具)</option>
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
