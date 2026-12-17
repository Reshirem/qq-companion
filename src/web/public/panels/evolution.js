import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch } from '../api.js';

const html = htm.bind(h);

function fmtTime(ms) {
  if (!ms) return '-';
  try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }); } catch { return String(ms); }
}

function fmtDur(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (s >= 60) return `${Math.floor(s / 60)}分${s % 60}秒`;
  return `${s}秒`;
}

export function EvolutionPanel({ statusData, liveEvoTurn, onRefresh, onError }) {
  const [state, setState] = useState(null);
  const [agyCatalog, setAgyCatalog] = useState(null);
  const [busy, setBusy] = useState(false);
  const [diffView, setDiffView] = useState({ sha: '', text: '' });

  // Quick single-box goal dispatch
  const [quickTask, setQuickTask] = useState('');
  const [newKind, setNewKind] = useState('capability');

  // Editable evolution & background brain config
  const cfgEvo = statusData?.config?.evolution || {};
  const cfgBrain = statusData?.config?.brain || {};
  const providers = statusData?.config?.providers || [];

  const [enabled, setEnabled] = useState(Boolean(cfgEvo.enabled));
  const [reserve5hPct, setReserve5hPct] = useState(cfgEvo.reserve5hPct ?? 25);
  const [reserveWeeklyPct, setReserveWeeklyPct] = useState(cfgEvo.reserveWeeklyPct ?? 20);
  const [idleIntervalMin, setIdleIntervalMin] = useState(cfgEvo.idleIntervalMin ?? 60);
  const [maxContinuousSteps, setMaxContinuousSteps] = useState(cfgEvo.maxContinuousSteps ?? 5);
  const [observationTurns, setObservationTurns] = useState(cfgEvo.observationTurns ?? 10);
  const [autoTriggerOnErrors, setAutoTriggerOnErrors] = useState(cfgEvo.autoTriggerOnErrors ?? 3);
  const [allowCuriosity, setAllowCuriosity] = useState(cfgEvo.allowCuriosityProactive !== false);

  const [evoEngine, setEvoEngine] = useState(cfgBrain.evolution?.engine || 'agy');
  const [evoProviderId, setEvoProviderId] = useState(cfgBrain.evolution?.providerId || '');
  const [evoModel, setEvoModel] = useState(cfgBrain.evolution?.model || 'claude-opus-5-5-high');
  const [evoEffort, setEvoEffort] = useState(cfgBrain.evolution?.reasoningEffort || 'high');

  const [fbEnabled, setFbEnabled] = useState(Boolean(cfgBrain.fallback && cfgBrain.fallback.model));
  const [fbEngine, setFbEngine] = useState(cfgBrain.fallback?.engine || 'native');
  const [fbProviderId, setFbProviderId] = useState(cfgBrain.fallback?.providerId || cfgBrain.foreground?.providerId || providers[0]?.id || '');
  const [fbModel, setFbModel] = useState(cfgBrain.fallback?.model || cfgBrain.foreground?.model || '');
  const [fbEffort, setFbEffort] = useState(cfgBrain.fallback?.reasoningEffort || 'medium');

  useEffect(() => {
    setEnabled(Boolean(cfgEvo.enabled));
    setReserve5hPct(cfgEvo.reserve5hPct ?? 25);
    setReserveWeeklyPct(cfgEvo.reserveWeeklyPct ?? 20);
    setIdleIntervalMin(cfgEvo.idleIntervalMin ?? 60);
    setMaxContinuousSteps(cfgEvo.maxContinuousSteps ?? 5);
    setObservationTurns(cfgEvo.observationTurns ?? 10);
    setAutoTriggerOnErrors(cfgEvo.autoTriggerOnErrors ?? 3);
    setAllowCuriosity(cfgEvo.allowCuriosityProactive !== false);
  }, [statusData?.config?.evolution]);

  useEffect(() => {
    if (!cfgBrain.evolution) return;
    setEvoEngine(cfgBrain.evolution.engine || 'agy');
    setEvoProviderId(cfgBrain.evolution.providerId || '');
    setEvoModel(cfgBrain.evolution.model || '');
    setEvoEffort(cfgBrain.evolution.reasoningEffort || 'high');
    setFbEnabled(Boolean(cfgBrain.fallback && cfgBrain.fallback.model));
    setFbEngine(cfgBrain.fallback?.engine || 'native');
    setFbProviderId(cfgBrain.fallback?.providerId || cfgBrain.foreground?.providerId || providers[0]?.id || '');
    setFbModel(cfgBrain.fallback?.model || cfgBrain.foreground?.model || '');
    setFbEffort(cfgBrain.fallback?.reasoningEffort || 'medium');
  }, [statusData?.config?.brain]);

  async function loadAll(refreshAgy = false) {
    try {
      const [evSt, agy] = await Promise.all([
        apiFetch('/api/evolution/state?status=all&limit=30'),
        apiFetch(`/api/brain/agy-catalog${refreshAgy ? '?refresh=true' : ''}`).catch(() => null),
      ]);
      setState(evSt);
      if (agy) setAgyCatalog(agy);
    } catch (err) {
      onError(err.message);
    }
  }

  useEffect(() => { loadAll(false); }, [statusData?.evolution?.lastRunAt, statusData?.evolution?.running]);

  async function saveEvoSettings() {
    setBusy(true);
    try {
      await apiFetch('/api/evolution/config', {
        method: 'POST',
        body: {
          enabled,
          reserve5hPct: Number(reserve5hPct),
          reserveWeeklyPct: Number(reserveWeeklyPct),
          idleIntervalMin: Number(idleIntervalMin),
          maxContinuousSteps: Number(maxContinuousSteps),
          observationTurns: Number(observationTurns),
          autoTriggerOnErrors: Number(autoTriggerOnErrors),
          allowCuriosityProactive: allowCuriosity,
        },
      });
      await apiFetch('/api/brain/config', {
        method: 'POST',
        body: {
          evolution: {
            engine: evoEngine,
            providerId: evoEngine === 'agy' ? '' : evoProviderId,
            model: evoModel.trim(),
            reasoningEffort: evoEffort,
          },
          fallback: fbEnabled && fbModel.trim()
            ? {
                engine: fbEngine,
                providerId: fbProviderId,
                model: fbModel.trim(),
                reasoningEffort: fbEffort,
              }
            : null,
        },
      });
      await onRefresh();
      await loadAll(false);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function triggerNow() {
    setBusy(true);
    try {
      await apiFetch('/api/evolution/run', { method: 'POST', body: { reason: '控制台立即推进自主演进', ignoreQuota: true } });
      await onRefresh();
      await loadAll(false);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function togglePause(paused) {
    setBusy(true);
    try {
      await apiFetch('/api/evolution/pause', { method: 'POST', body: { paused } });
      await onRefresh();
      await loadAll(false);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function cancelRun() {
    setBusy(true);
    try {
      await apiFetch('/api/evolution/cancel', { method: 'POST', body: {} });
      await onRefresh();
      await loadAll(false);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function submitGoal(runNow) {
    const text = quickTask.trim();
    if (!text) return;
    setBusy(true);
    try {
      await apiFetch('/api/evolution/goals', {
        method: 'POST',
        body: {
          text,
          kind: newKind,
          priority: 8,
          runNow: Boolean(runNow),
        },
      });
      setQuickTask('');
      await onRefresh();
      await loadAll(false);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function rollbackRun(runId) {
    if (!window.confirm(`确定一键回滚 Run #${runId}？（将恢复快照并按需回退源码提交）`)) return;
    setBusy(true);
    try {
      await apiFetch('/api/system/rollback', { method: 'POST', body: { runId, reason: '号主在控制台一键回滚' } });
      await onRefresh();
      await loadAll(false);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function markRunKept(runId) {
    setBusy(true);
    try {
      await apiFetch('/api/evolution/runs/review', {
        method: 'POST',
        body: { runId, decision: 'kept', evidence: '号主在控制台手动确认保留固化' },
      });
      await loadAll(false);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function inspectDiff(sha) {
    try {
      const res = await apiFetch(`/api/system/git-diff?commit=${encodeURIComponent(sha)}`);
      setDiffView({ sha, text: res.diff || res.error || '无 Diff 输出' });
    } catch (err) {
      onError(err.message);
    }
  }

  async function toggleExtension(id, nextEnabled) {
    setBusy(true);
    try {
      await apiFetch('/api/extensions/toggle', { method: 'POST', body: { id, enabled: nextEnabled } });
      await onRefresh();
      await loadAll(false);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function reloadExtensions() {
    setBusy(true);
    try {
      await apiFetch('/api/extensions/reload', { method: 'POST', body: {} });
      await onRefresh();
      await loadAll(false);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const evoSt = state?.status || statusData?.evolution || {};
  const goals = state?.goals || [];
  const runs = state?.runs || [];
  const delegates = state?.delegates || [];
  const extensions = state?.extensions || statusData?.extensions || [];
  const agyUsage = agyCatalog?.usage || evoSt.lastQuota;
  const agyModels = agyCatalog?.models?.items || [];

  return html`
    <div class="runtime-wrap">
      <div class="runtime-grid">
        <div class="card" style="grid-column: 1 / -1">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
            <div>
              <h3 style="margin:0">持续自主与自演进引擎</h3>
              <div class="msg-meta" style="margin-top:6px">
                <span class="pill ${evoSt.running ? 'warn' : evoSt.paused ? 'danger' : evoSt.enabled ? 'ok' : ''}">
                  ${evoSt.running ? `运行中：${evoSt.currentReason || evoSt.currentKind}` : evoSt.paused ? '已暂停' : evoSt.enabled ? '自动巡航中' : '仅手动触发'}
                </span>
                <span class="pill ${statusData?.supervised ? 'ok' : 'warn'}">
                  ${statusData?.supervised ? 'Supervisor 托管（支持崩溃回滚）' : '非托管模式（建议 npm start）'}
                </span>
                <span class="pill mono">连续步数：${evoSt.continuousSteps ?? 0}</span>
                <span class="pill mono">下次唤醒：${fmtTime(evoSt.nextWakeAt)}</span>
                <span class="pill mono">
                  日常委派：${cfgBrain.delegate?.model ? `${cfgBrain.delegate.engine}/${cfgBrain.delegate.model}` : '跟随演进'}
                </span>
              </div>
            </div>
            <div class="topbar-group">
              <button class="btn primary" disabled=${busy || evoSt.running} onClick=${triggerNow}>立即推进演进</button>
              ${evoSt.running
                ? html`<button class="btn danger" disabled=${busy} onClick=${cancelRun}>中止当前回合</button>`
                : html`<button class="btn" disabled=${busy} onClick=${() => togglePause(!evoSt.paused)}>
                    ${evoSt.paused ? '恢复循环' : '暂停循环'}
                  </button>`}
              <button class="btn" disabled=${busy} onClick=${() => loadAll(true)}>刷新状态与配额</button>
            </div>
          </div>

          ${evoSt.quotaPausedReason
            ? html`<div class="error-banner" style="margin-top:10px">配额水位保护阀：${evoSt.quotaPausedReason}</div>`
            : null}
          ${evoSt.lastCrashReport
            ? html`<div class="error-banner" style="margin-top:10px">
                最近一次启动器自动回滚：Run #${evoSt.lastCrashReport.runId}（${evoSt.lastCrashReport.reason}）已回退至 ${evoSt.lastCrashReport.rolledBackTo?.slice(0, 8)}
              </div>`
            : null}
          ${evoSt.lastError
            ? html`<div class="error-banner" style="margin-top:10px">上次异常：${evoSt.lastError}</div>`
            : null}
          ${evoSt.lastSummary
            ? html`<div class="msg-meta" style="margin-top:8px">上次摘要（${fmtDur(evoSt.lastDurationMs)}）：${evoSt.lastSummary}</div>`
            : null}

          ${agyUsage?.groups?.length
            ? html`
              <div style="margin-top:12px;display:flex;gap:12px;flex-wrap:wrap">
                ${agyUsage.groups.map((g) => html`
                  <div class="pill mono ${g.belowThreshold ? 'warn' : 'ok'}">
                    ${g.name}: 5h=${g.pct5h ?? '-'}%${g.reset5hLabel ? `(${g.reset5hLabel})` : ''} · 周=${g.pctWeekly ?? '-'}%
                  </div>
                `)}
              </div>`
            : null}
        </div>

        ${liveEvoTurn
          ? html`
            <div class="card" style="grid-column: 1 / -1">
              <h3>正在进行的后台演进回合</h3>
              ${liveEvoTurn.thinking ? html`<pre style="max-height:160px;overflow:auto;opacity:0.8">${liveEvoTurn.thinking}</pre>` : null}
              ${liveEvoTurn.tools?.length
                ? html`<div class="msg-meta">${liveEvoTurn.tools.map((t) => html`<span class="pill mono">${t.name}:${t.status}</span>`)}</div>`
                : null}
              ${liveEvoTurn.text ? html`<pre style="max-height:200px;overflow:auto">${liveEvoTurn.text}</pre>` : null}
            </div>`
          : null}

        <div class="card">
          <h3>后台演进大脑与配额护栏</h3>
          <div class="form-grid" style="display:grid;gap:8px">
            <label class="msg-meta">
              <input type="checkbox" checked=${enabled} onChange=${(e) => setEnabled(e.target.checked)} />
              开启持续自主演进循环
            </label>
            <label class="msg-meta">
              <input type="checkbox" checked=${allowCuriosity} onChange=${(e) => setAllowCuriosity(e.target.checked)} />
              空闲无待修 Bug 时允许主动好奇心立项
            </label>
            <label>演进引擎
              <select value=${evoEngine} onChange=${(e) => setEvoEngine(e.target.value)}>
                <option value="agy">Antigravity CLI（agy · Claude Opus 5.5 / Gemini 4）</option>
                <option value="native">Native（Pi 引擎 · 全协议零折叠）</option>
                <option value="grok">Grok ACP（兼容旧版，可逐步弃用）</option>
              </select>
            </label>
            ${evoEngine !== 'agy'
              ? html`
                <label>供应商渠道
                  <select value=${evoProviderId} onChange=${(e) => setEvoProviderId(e.target.value)}>
                    ${evoEngine === 'grok' ? html`<option value="">Grok 官方默认</option>` : null}
                    ${providers.map((p) => html`<option value=${p.id}>${p.name} (${p.id})</option>`)}
                  </select>
                </label>`
              : null}
            <label>模型 ID
              ${evoEngine === 'agy' && agyModels.length
                ? html`
                  <select value=${evoModel} onChange=${(e) => setEvoModel(e.target.value)}>
                    ${!agyModels.some((m) => m.id === evoModel) && evoModel ? html`<option value=${evoModel}>${evoModel}</option>` : null}
                    ${agyModels.map((m) => html`<option value=${m.id}>${m.label}</option>`)}
                  </select>`
                : html`<input value=${evoModel} onInput=${(e) => setEvoModel(e.target.value)} placeholder="模型 ID" />`}
            </label>
            ${evoEngine !== 'agy'
              ? html`
                <label>思考档
                  <select value=${evoEffort} onChange=${(e) => setEvoEffort(e.target.value)}>
                    ${['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((ef) => html`<option value=${ef}>${ef}</option>`)}
                  </select>
                </label>`
              : null}
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
              <label>agy 5h 预留水位 (%)<input type="number" min="0" max="95" value=${reserve5hPct} onInput=${(e) => setReserve5hPct(e.target.value)} /></label>
              <label>agy 周预留水位 (%)<input type="number" min="0" max="95" value=${reserveWeeklyPct} onInput=${(e) => setReserveWeeklyPct(e.target.value)} /></label>
              <label>空闲巡检基础间隔 (分)<input type="number" min="5" max="1440" value=${idleIntervalMin} onInput=${(e) => setIdleIntervalMin(e.target.value)} /></label>
              <label>单轮最大连续步数<input type="number" min="1" max="20" value=${maxContinuousSteps} onInput=${(e) => setMaxContinuousSteps(e.target.value)} /></label>
              <label>观测窗最少回合数<input type="number" min="1" max="100" value=${observationTurns} onInput=${(e) => setObservationTurns(e.target.value)} /></label>
              <label>异常累计触发阈值 (0关)<input type="number" min="0" max="50" value=${autoTriggerOnErrors} onInput=${(e) => setAutoTriggerOnErrors(e.target.value)} /></label>
            </div>
            <hr style="margin:6px 0;opacity:0.2" />
            <label class="msg-meta">
              <input type="checkbox" checked=${fbEnabled} onChange=${(e) => setFbEnabled(e.target.checked)} />
              启用低配额自动兜底大脑（agy 低于预留线时自动切换）
            </label>
            ${fbEnabled
              ? html`
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
                  <label>兜底引擎
                    <select value=${fbEngine} onChange=${(e) => setFbEngine(e.target.value)}>
                      <option value="native">Native（Pi 引擎）</option>
                      <option value="grok">Grok ACP</option>
                    </select>
                  </label>
                  <label>兜底渠道
                    <select value=${fbProviderId} onChange=${(e) => setFbProviderId(e.target.value)}>
                      ${fbEngine === 'grok' ? html`<option value="">Grok 官方默认</option>` : null}
                      ${providers.map((p) => html`<option value=${p.id}>${p.name} (${p.id})</option>`)}
                    </select>
                  </label>
                  <label>兜底模型<input value=${fbModel} onInput=${(e) => setFbModel(e.target.value)} placeholder="例如 gpt-6.3-astra" /></label>
                  <label>思考档
                    <select value=${fbEffort} onChange=${(e) => setFbEffort(e.target.value)}>
                      ${['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((ef) => html`<option value=${ef}>${ef}</option>`)}
                    </select>
                  </label>
                </div>`
              : null}
            <button class="btn primary" disabled=${busy} onClick=${saveEvoSettings}>保存演进与大脑配置</button>
          </div>
        </div>

        <div class="card">
          <h3>号主直派（一句话安排，无需起标题）</h3>
          <div style="display:grid;gap:8px">
            <textarea
              rows="4"
              placeholder="直接写想让它做什么、改什么或查什么，例如：给自己加个能截屏看桌面窗口的扩展，或者查一下刚才群里为啥没回…"
              value=${quickTask}
              onInput=${(e) => setQuickTask(e.target.value)}
              onKeyDown=${(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && quickTask.trim() && !busy) {
                  e.preventDefault();
                  submitGoal(true);
                }
              }}
            ></textarea>
            <div class="topbar-group">
              <button class="btn primary" disabled=${busy || !quickTask.trim() || evoSt.running} onClick=${() => submitGoal(true)}>直派并立即开始</button>
              <button class="btn" disabled=${busy || !quickTask.trim()} onClick=${() => submitGoal(false)}>仅加入队列</button>
            </div>
            <details class="msg-meta">
              <summary style="cursor:pointer">可选分类（默认：${newKind}）</summary>
              <select style="margin-top:6px" value=${newKind} onChange=${(e) => setNewKind(e.target.value)}>
                <option value="capability">capability（新工具/器官）</option>
                <option value="bugfix">bugfix（修 Bug）</option>
                <option value="refactor">refactor（改代码/重构）</option>
                <option value="persona">persona（表达/角色习惯）</option>
                <option value="project">project（个人作品）</option>
                <option value="explore">explore（自由调研）</option>
              </select>
            </details>
          </div>

          <hr style="margin:14px 0;opacity:0.2" />
          <div style="display:flex;justify-content:space-between;align-items:center">
            <h3 style="margin:0">动态器官库（extensions/）</h3>
            <button class="btn sm" disabled=${busy} onClick=${reloadExtensions}>零重启热重载</button>
          </div>
          <div style="margin-top:8px;display:grid;gap:6px">
            ${extensions.length === 0
              ? html`<div class="msg-meta">尚无已安装动态器官，AI 可自主在 <span class="mono">extensions/</span> 目录生长新技能或 MCP 工具。</div>`
              : extensions.map((ext) => html`
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 8px;border:1px solid var(--border);border-radius:6px">
                  <div>
                    <div class="mono"><strong>${ext.id}</strong> · ${ext.name}</div>
                    <div class="msg-meta">
                      <span class="pill">${ext.trust === 'all' ? '全场合' : '仅 trusted'}</span>
                      ${ext.hasSkill ? html`<span class="pill ok">SKILL.md</span>` : null}
                      ${ext.hasMcp ? html`<span class="pill ok">MCP</span>` : null}
                      ${ext.error ? html`<span class="pill danger">${ext.error}</span>` : null}
                    </div>
                  </div>
                  <button class="btn sm" disabled=${busy} onClick=${() => toggleExtension(ext.id, !ext.enabled)}>
                    ${ext.enabled ? '停用' : '启用'}
                  </button>
                </div>`)}
          </div>
        </div>

        <div class="card" style="grid-column: 1 / -1">
          <h3>持续目标账本（${goals.length} 条）</h3>
          <div style="display:grid;gap:8px">
            ${goals.length === 0
              ? html`<div class="msg-meta">暂无演进目标记录。</div>`
              : goals.map((g) => html`
                <div style="padding:8px 10px;border:1px solid var(--border);border-radius:6px">
                  <div class="msg-meta">
                    <span class="pill mono">#${g.id}</span>
                    <span class="pill ${g.status === 'active' ? 'warn' : g.status === 'completed' ? 'ok' : ''}">${g.status}</span>
                    <span class="pill">${g.kind}</span>
                    <span class="pill ${g.trustOrigin === 'external' ? 'warn' : 'ok'}">${g.trustOrigin}</span>
                    <strong>${g.title}</strong>
                  </div>
                  ${g.hypothesis ? html`<div class="msg-meta" style="margin-top:4px">假设：${g.hypothesis}</div>` : null}
                  ${g.progressNote ? html`<div class="msg-meta">进展：${g.progressNote}</div>` : null}
                  ${g.nextStep ? html`<div class="msg-meta">下一步：${g.nextStep}</div>` : null}
                </div>`)}
          </div>
        </div>

        <div class="card" style="grid-column: 1 / -1">
          <h3>实验与版本历史（${runs.length} 次）</h3>
          <div style="display:grid;gap:8px">
            ${runs.length === 0
              ? html`<div class="msg-meta">暂无实验发布记录。</div>`
              : runs.map((r) => html`
                <div style="padding:8px 10px;border:1px solid var(--border);border-radius:6px">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                    <div class="msg-meta">
                      <span class="pill mono">Run #${r.id} (Goal #${r.goalId})</span>
                      <span class="pill">${r.mode}</span>
                      <span class="pill ${r.verdict === 'kept' ? 'ok' : r.verdict === 'observing' ? 'warn' : r.verdict === 'reverted' ? 'danger' : ''}">${r.verdict}</span>
                      ${r.appliedCommit ? html`<span class="pill mono">${r.appliedCommit.slice(0, 8)}</span>` : null}
                    </div>
                    <div class="topbar-group">
                      ${r.appliedCommit ? html`<button class="btn sm" onClick=${() => inspectDiff(r.appliedCommit)}>查看 Diff</button>` : null}
                      ${r.verdict === 'observing' ? html`<button class="btn sm primary" disabled=${busy} onClick=${() => markRunKept(r.id)}>确认固化</button>` : null}
                      ${r.verdict === 'observing' || r.verdict === 'kept'
                        ? html`<button class="btn sm danger" disabled=${busy} onClick=${() => rollbackRun(r.id)}>一键回滚</button>`
                        : null}
                    </div>
                  </div>
                  <div class="msg-meta" style="margin-top:4px">冻结验收标准：${r.acceptanceCriteria}</div>
                  ${r.verdictEvidence ? html`<div class="msg-meta">观测结论：${r.verdictEvidence}</div>` : null}
                </div>`)}
          </div>
          ${diffView.sha
            ? html`
              <details open style="margin-top:10px">
                <summary class="mono">Git Diff (${diffView.sha.slice(0, 8)}) <button class="btn sm" onClick=${() => setDiffView({ sha: '', text: '' })}>关闭</button></summary>
                <pre style="max-height:360px;overflow:auto">${diffView.text}</pre>
              </details>`
            : null}
        </div>

        ${delegates.length > 0
          ? html`
            <div class="card" style="grid-column: 1 / -1">
              <h3>近期异步委派任务（sys_delegate）</h3>
              <div style="display:grid;gap:6px">
                ${delegates.slice(0, 10).map((d) => html`
                  <div class="msg-meta" style="padding:6px 8px;border:1px solid var(--border);border-radius:6px">
                    <span class="pill mono">#${d.id}</span>
                    <span class="pill ${d.status === 'completed' ? 'ok' : d.status === 'running' ? 'warn' : 'danger'}">${d.status}</span>
                    <span class="pill mono">${d.engine}/${d.model}</span>
                    <strong>${d.title}</strong>
                    <span>${(d.summary || d.errorText || '').slice(0, 160)}</span>
                  </div>`)}
              </div>
            </div>`
          : null}
      </div>
    </div>
  `;
}
