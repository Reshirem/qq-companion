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

const scenarioLabels = {
  relationship: '共同印象与场合细节', memory_access: '记忆访问权限', continuity: '独处连续性',
  external_state: '外部状态候选', mock_model: '模拟整理与兴趣去留', no_contact: '候选与主动联系分离',
  proactive: '原有联系规则', observation: '观察样本筛选', offline_runner: '回放环境',
};

export function RunAcceptance({ r, goals }) {
  const candidateId = r.candidateId || goals.find(g => g.id === r.goalId)?.candidateId;
  const profile = { life: '生活', relationship: '关系', runtime: '运行时' }[r.observationProfile] || '运行时';
  const replay = r.replayPassed === true ? '通过' : r.replayPassed === false ? '失败' : '未验证';
  return html`<div>
    <div class="msg-meta">
      ${profile} · 对应样本 ${r.observedSamples || 0}/${r.observationMinTurns}
      · 已确认退化 ${r.regressions || 0} · 回放 ${replay}
      ${candidateId ? ' · 兴趣 #' + candidateId : ''}
    </div>
    <details><summary>验收与观测</summary>
      <div>验收标准　${r.acceptanceCriteria}</div>
      <div class="mono">Git ${r.appliedCommit || '—'} · 角色 ${r.targetRoleHash || '—'}</div>
      ${Object.entries(r.observationHashes || {}).map(([name, hash]) => html`<div class="mono">${name} · ${hash}</div>`)}
      ${(r.replays || []).map(row => html`<div class="msg-meta" key=${row.scenarioId}>
        ${scenarioLabels[row.scenarioId] || row.scenarioId} · 基线 ${row.baseline === 'ok' ? '通过' : row.baseline}
        · 候选 ${row.passed ? '通过' : row.details || row.candidate}
      </div>`)}
      ${r.verdictEvidence && html`<div>观测结论　${r.verdictEvidence}</div>`}
    </details>
  </div>`;
}

export function ApprovalPanel({ state, busy, onPolicy, onDecision }) {
  const approvals = state?.approvals ?? [];
  const disabled = busy || typeof state?.requireExternalApproval !== 'boolean';
  return html`<section class="card">
    <label><input type="checkbox" disabled=${disabled} checked=${!!state?.requireExternalApproval}
      onChange=${e => onPolicy(e.currentTarget.checked)} /> 接收外部成长建议</label>
    <div class="msg-meta">关闭时拒收群聊和非号主私聊建议，已有建议暂停采纳。开启后由角色独立复核，号主批准才能入队。</div>
    <h3>待审核 · ${state?.status?.counts?.pendingApprovals ?? approvals.length}</h3>
    ${approvals.map(g => html`<details class="list-row" key=${g.id}>
      <summary>${g.ownerDecision === 'defer' ? '已暂缓 · ' : ''}${g.title}</summary>
      <div class="msg-meta">#${g.id} · ${g.sourceScope}</div>
      <${GoalOrigin} goal=${g} />
      ${g.hypothesis && html`<div>假设　${g.hypothesis}</div>`}
      <div>独立判断　${g.assessment}</div>
      <div>依据　${g.evidence}</div>
      ${g.nextStep && html`<div>下一步　${g.nextStep}</div>`}
      <div class="topbar-group">
        <button class="btn primary" disabled=${disabled || !state?.requireExternalApproval} onClick=${() => onDecision(g.id, 'approve')}>批准入队</button>
        <button class="btn" disabled=${disabled} onClick=${() => onDecision(g.id, 'defer')}>暂缓</button>
        <button class="btn danger" disabled=${disabled} onClick=${() => onDecision(g.id, 'reject')}>拒绝</button>
      </div>
    </details>`)}
  </section>`;
}

export function EvolutionPanel({ view, statusData, liveEvoTurn, onRefresh, onError }) {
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
  }, [JSON.stringify(statusData?.config?.evolution)]);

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
  }, [JSON.stringify(statusData?.config?.brain)]);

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

  useEffect(() => { loadAll(false); }, [statusData?.evolution?.lastRunAt, statusData?.evolution?.running, statusData?.evolution?.counts?.pendingApprovals]);

  async function updateApproval(path, body) {
    setBusy(true);
    try {
      await apiFetch('/api/evolution/' + path, { method: 'POST', body });
      await onRefresh();
    } catch (err) {
      onError(err.message);
    } finally {
      await loadAll();
      setBusy(false);
    }
  }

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

  const evoSt = statusData?.evolution || state?.status || {};
  const goals = (state?.goals || []).filter(g => g.status !== 'pending_approval').sort((a,b) => Number(b.status === 'active') - Number(a.status === 'active'));
  const labels = {
    proposed:'待判断', active:'进行中', abandoned:'已放弃', in_progress:'执行中', queued:'排队中', pending:'待处理', completed:'已完成', paused:'已暂停', canceled:'已取消', failed:'失败',
    capability:'新增能力', bugfix:'修复', refactor:'重构', persona:'角色', project:'作品', explore:'探索',
    observing:'观测中', kept:'已保留', reverted:'已回滚', worktree:'代码发布', hot_reload:'热重载',
  };
  const runs = state?.runs || [];
  const extensions = state?.extensions || statusData?.extensions || [];
  const agyUsage = agyCatalog?.usage || evoSt.lastQuota;
  const agyModels = agyCatalog?.models?.items || [];

  return html`
    <div class="runtime-wrap">
      <div class="runtime-grid stack">
        ${view === 'goals' && html`
        <div class="card" style="grid-column: 1 / -1">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
            <div>
              <h3 style="margin:0">自主成长</h3>
              <div class="msg-meta" style="margin-top:6px">
                <span class="pill ${evoSt.running ? 'warn' : evoSt.paused ? 'warn' : evoSt.enabled ? 'ok' : ''}">
                  ${evoSt.running ? `运行中：${evoSt.currentReason || evoSt.currentKind}` : evoSt.paused ? '已暂停' : evoSt.enabled ? '自动巡航中' : '仅手动触发'}
                </span>
                <span class="pill ${statusData?.supervised ? 'ok' : 'warn'}">
                  ${statusData?.supervised ? '守护进程托管' : '未托管'}
                </span>
                <span class="pill mono">连续步数：${evoSt.continuousSteps ?? 0}</span>
                <span class="pill mono">下次唤醒：${evoSt.paused ? '暂停中' : fmtTime(evoSt.nextWakeAt)}</span>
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
            ? html`<div class="msg-meta" style="margin-top:8px">上次进展（${fmtDur(evoSt.lastDurationMs)}）：${evoSt.lastSummary}</div>`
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
              ${liveEvoTurn.thinking ? html`<details><summary>思考过程</summary><pre class="pre-box">${liveEvoTurn.thinking}</pre></details>` : null}
              ${liveEvoTurn.tools?.length
                ? html`<div class="msg-meta">${liveEvoTurn.tools.map((t) => html`<span class="pill mono">${t.name}:${t.status}</span>`)}</div>`
                : null}
              ${liveEvoTurn.text ? html`<pre style="max-height:200px;overflow:auto">${liveEvoTurn.text}</pre>` : null}
            </div>`
          : null}
        <${ApprovalPanel} state=${state} busy=${busy}
          onPolicy=${enabled => updateApproval('approval-policy', { enabled })}
          onDecision=${(id, decision) => updateApproval('approvals', { id, decision })} />
        <details class="card">
          <summary>＋ 添加成长目标</summary>
          <div style="display:grid;gap:8px">
            <textarea
              rows="4"
              placeholder="描述要改进的能力或需要解决的问题…"
              value=${quickTask}
              onInput=${(e) => setQuickTask(e.target.value)}
              onKeyDown=${(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && quickTask.trim() && !busy && !evoSt.paused) {
                  e.preventDefault();
                  submitGoal(true);
                }
              }}
            ></textarea>
            <div class="topbar-group">
              <button class="btn primary" disabled=${busy || !quickTask.trim() || evoSt.running || evoSt.paused} onClick=${() => submitGoal(true)}>直派并立即开始</button>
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
        </details>

        <section class="card">
          <h3>成长目标 · ${goals.length}</h3>
          ${!goals.length && html`<div class="empty">还没有成长目标</div>`}
          ${goals.map(g => html`<details key=${g.id} class="list-row" open=${g.status === 'active'}>
            <summary><span class="pill">${labels[g.status] || g.status}</span>　${g.title}</summary>
            <div class="msg-meta">#${g.id} · ${labels[g.kind] || g.kind} · ${g.sourceScope === 'free_solo' ? '源自独处' : g.sourceScope} ${g.trustOrigin} ${g.candidateId ? " · 兴趣 #" + g.candidateId : ""}</div>
            <div class="msg-meta">${({ self: '自主分析', suggestion: '他人建议', assigned: '控制台指派', legacy: '历史目标' })[g.ideaOrigin]}</div>
            ${g.ownerDecision && html`<div class="msg-meta">${g.ownerDecision === 'approve' ? '号主已批准' : '号主已拒绝'}</div>`}
            ${g.evidence && html`<div>依据　${g.evidence}</div>`}
            ${g.assessment && html`<div>取舍　${g.assessment}</div>`}
            ${g.progressNote && html`<div>进展　${g.progressNote}</div>`}
            ${g.nextStep && html`<div>下一步　${g.nextStep}</div>`}
            <${GoalOrigin} goal=${g} />
            ${g.hypothesis && html`<div class="msg-meta">假设　${g.hypothesis}</div>`}
          </details>`)}
        </section>`}
        ${view === 'extensions' && html`<div class="card">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <h3 style="margin:0">扩展模块</h3>
            <button class="btn sm" disabled=${busy} onClick=${reloadExtensions}>重新加载</button>
          </div>
          <div style="margin-top:8px;display:grid;gap:6px">
            ${extensions.length === 0
              ? html`<div class="msg-meta">暂无已安装的扩展模块。</div>`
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
        </div>`}
        ${view === 'runs' && html`
        <div class="card" style="grid-column: 1 / -1">
          <div class="spread"><h3>发布记录（${runs.length} 次）</h3>
            <button class="btn sm" disabled=${busy} onClick=${() => loadAll(false)}>刷新观察结果</button>
          </div>
          <div style="display:grid;gap:8px">
            ${runs.length === 0
              ? html`<div class="msg-meta">暂无实验发布记录。</div>`
              : runs.map((r) => html`
                <div class="list-row">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                    <div class="msg-meta">
                      <span class="pill mono">Run #${r.id} (Goal #${r.goalId})</span>
                      <span class="pill">${labels[r.mode] || r.mode}</span>
                      <span class="pill ${r.verdict === 'kept' ? 'ok' : r.verdict === 'observing' ? 'warn' : r.verdict === 'reverted' ? 'danger' : ''}">${labels[r.verdict] || r.verdict}</span>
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
                  <strong>${goals.find(g => g.id === r.goalId)?.title || '目标 #' + r.goalId}</strong>
                  <${RunAcceptance} r=${r} goals=${goals}/>
          ${diffView.sha && diffView.sha === r.appliedCommit
            ? html`
              <details open style="margin-top:10px">
                <summary class="mono">Git Diff (${diffView.sha.slice(0, 8)}) <button class="btn sm" onClick=${() => setDiffView({ sha: '', text: '' })}>关闭</button></summary>
                <pre style="max-height:360px;overflow:auto">${diffView.text}</pre>
              </details>`
            : null}
                </div>`)}
          </div>
        </div>`}
        ${view === 'engine' && html`
        <div class="card">
          <h3>演进主脑与配额</h3>
          <div class="form-grid">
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
            <div class="form-grid wide">
              <label>agy 5h 预留水位 (%)<input type="number" min="0" max="95" value=${reserve5hPct} onInput=${(e) => setReserve5hPct(e.target.value)} /></label>
              <label>agy 周预留水位 (%)<input type="number" min="0" max="95" value=${reserveWeeklyPct} onInput=${(e) => setReserveWeeklyPct(e.target.value)} /></label>
              <label>空闲巡检基础间隔 (分)<input type="number" min="5" max="1440" value=${idleIntervalMin} onInput=${(e) => setIdleIntervalMin(e.target.value)} /></label>
              <label>单轮最大连续步数<input type="number" min="1" max="20" value=${maxContinuousSteps} onInput=${(e) => setMaxContinuousSteps(e.target.value)} /></label>
              <label>观测窗最少回合数<input type="number" min="1" max="100" value=${observationTurns} onInput=${(e) => setObservationTurns(e.target.value)} /></label>
              <label>异常累计触发阈值 (0关)<input type="number" min="0" max="50" value=${autoTriggerOnErrors} onInput=${(e) => setAutoTriggerOnErrors(e.target.value)} /></label>
            </div>
            <h3 class="wide">备用主脑</h3>
            <label class="msg-meta">
              <input type="checkbox" checked=${fbEnabled} onChange=${(e) => setFbEnabled(e.target.checked)} />
              启用低配额自动兜底大脑（agy 低于预留线时自动切换）
            </label>
            ${fbEnabled
              ? html`
                <div class="form-grid wide">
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
            <button class="btn primary wide" disabled=${busy} onClick=${saveEvoSettings}>保存演进与大脑配置</button>
          </div>
        </div>`}
      </div>
    </div>
  `;
}

function GoalOrigin({ goal: g }) {
  return html`<div class="msg-meta">
    <div>原始动机　${g.originalMotive}</div>
    ${g.originalEvidence && g.originalEvidence !== g.evidence && html`<div>最初依据　${g.originalEvidence}</div>`}
    <div>${[g.sourceActor, g.sourceTurnId, g.sourceTaskId && '委派 #' + g.sourceTaskId, g.candidateId && '兴趣 #' + g.candidateId].filter(Boolean).join(' · ')}</div>
  </div>`;
}
