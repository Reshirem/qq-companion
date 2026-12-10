import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch } from '../api.js';

const html = htm.bind(h);

const STATUS_META = {
  running: ['运行中', 'warn'],
  completed: ['已完成', 'ok'],
  failed: ['失败', 'danger'],
  canceled: ['已取消', ''],
  timeout: ['超时', 'danger'],
  interrupted: ['重启中断', 'warn'],
};

const PERM_OPTIONS = [
  { id: 'auto', label: 'auto（默认，自动编辑与常规命令）' },
  { id: 'accept-edits', label: 'accept-edits（仅自动接受文件修改）' },
  { id: 'plan', label: 'plan（只读规划，不改文件）' },
  { id: 'bypass', label: '全放行（--dangerously-skip-permissions）' },
];

function fmtDateTime(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function fmtDuration(startMs, endMs) {
  if (!startMs) return '-';
  const end = endMs || Date.now();
  const sec = Math.max(0, Math.round((end - startMs) / 1000));
  if (sec >= 60) return `${Math.floor(sec / 60)}分${sec % 60}秒`;
  return `${sec}秒`;
}

function fmtTok(n) {
  const v = Number(n) || 0;
  if (v <= 0) return '-';
  return v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v);
}

function QuotaBar({ label, pct, minPct, resetLabel, below }) {
  const safePct = pct === null || pct === undefined ? 0 : Math.max(0, Math.min(100, Number(pct)));
  const color = below ? 'var(--danger, #e05252)' : safePct < Math.max(30, minPct + 10) ? 'var(--warn, #d99b26)' : 'var(--ok, #3aa76d)';
  return html`
    <div style="margin-bottom:8px">
      <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;margin-bottom:3px;gap:8px">
        <span>${label} ${below ? html`<span class="pill danger" style="margin-left:4px">低于阈值 ${minPct}%</span>` : null}</span>
        <span class="mono">${pct === null || pct === undefined ? '-' : `${pct}%`}${resetLabel ? ` · 刷新 ${resetLabel}` : ''}</span>
      </div>
      <div style="position:relative;height:7px;background:var(--border);border-radius:4px;overflow:hidden">
        <div style="height:100%;width:${safePct}%;background:${color};transition:width 0.25s"></div>
        ${minPct > 0 && minPct < 100
          ? html`<div title="软提醒阈值 ${minPct}%" style="position:absolute;top:0;bottom:0;left:${minPct}%;width:2px;background:var(--fg);opacity:0.45"></div>`
          : null}
      </div>
    </div>
  `;
}

export function AgyDevSection({ statusData, devLogEvent, onRefresh, onError }) {
  const devStatus = statusData?.dev || null;
  const devCfg = statusData?.config?.dev || null;

  const [cfgDraft, setCfgDraft] = useState(null);
  const [usage, setUsage] = useState(devStatus?.lastUsage || null);
  const [models, setModels] = useState([]);
  const [jobs, setJobs] = useState([]);
  const [selectedJobId, setSelectedJobId] = useState(null);
  const [selectedJob, setSelectedJob] = useState(null);
  const [newJob, setNewJob] = useState({ title: '', cwd: '', prompt: '', conversationId: '', notifyTargetKey: 'webui' });
  const [pendingWarning, setPendingWarning] = useState(null);
  const [busy, setBusy] = useState(false);
  const [loadingUsage, setLoadingUsage] = useState(false);
  const [loadingModels, setLoadingModels] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (devCfg) {
      setCfgDraft((prev) => (prev ? prev : { ...devCfg }));
    }
  }, [Boolean(devCfg)]);

  useEffect(() => {
    if (devStatus?.lastUsage) setUsage(devStatus.lastUsage);
  }, [devStatus?.lastUsage?.fetchedAt]);

  async function loadJobs(pickId) {
    try {
      const data = await apiFetch('/api/dev/jobs?limit=30');
      const list = data.items || [];
      setJobs(list);
      const nextId = pickId ?? selectedJobId ?? (list[0]?.id || null);
      if (nextId && list.some((j) => j.id === nextId)) {
        setSelectedJobId(nextId);
      } else if (list.length) {
        setSelectedJobId(list[0].id);
      }
    } catch (err) {
      onError(err.message);
    }
  }

  async function loadJobDetail(id) {
    if (!id) {
      setSelectedJob(null);
      return;
    }
    try {
      const data = await apiFetch(`/api/dev/jobs/${id}`);
      setSelectedJob(data.job || null);
    } catch (err) {
      onError(err.message);
    }
  }

  async function refreshUsage(force = false) {
    setLoadingUsage(true);
    try {
      const data = await apiFetch(`/api/dev/usage${force ? '?refresh=true' : ''}`);
      setUsage(data);
    } catch (err) {
      onError(err.message);
    } finally {
      setLoadingUsage(false);
    }
  }

  async function refreshModels(force = false) {
    setLoadingModels(true);
    try {
      const data = await apiFetch(`/api/dev/models${force ? '?refresh=true' : ''}`);
      setModels(Array.isArray(data.items) ? data.items : []);
    } catch (err) {
      onError(err.message);
    } finally {
      setLoadingModels(false);
    }
  }

  useEffect(() => {
    loadJobs();
    refreshUsage(false);
    refreshModels(false);
  }, []);

  useEffect(() => {
    if (selectedJobId) loadJobDetail(selectedJobId);
  }, [selectedJobId]);

  useEffect(() => {
    if (!devLogEvent) return;
    if (devLogEvent.type === 'start' && devLogEvent.job) {
      loadJobs(devLogEvent.job.id);
      setSelectedJob(devLogEvent.job);
    } else if (devLogEvent.type === 'log' && devLogEvent.jobId) {
      setSelectedJob((prev) => {
        if (!prev || prev.id !== devLogEvent.jobId) return prev;
        const nextTail = `${prev.logTail || ''}${devLogEvent.line}\n`.slice(-16000);
        return { ...prev, logTail: nextTail };
      });
    } else if (devLogEvent.type === 'done' && devLogEvent.job) {
      loadJobs();
      setSelectedJob((prev) => (prev && prev.id === devLogEvent.job.id ? devLogEvent.job : prev));
    }
  }, [devLogEvent?.seq]);

  async function saveDevConfig(patch) {
    const payload = patch || cfgDraft;
    if (!payload) return;
    setBusy(true);
    setNotice('');
    try {
      const res = await apiFetch('/api/dev/config', { method: 'POST', body: payload });
      if (res?.dev) setCfgDraft({ ...res.dev });
      await onRefresh();
      await refreshUsage(false);
      setNotice('agy 开发协作配置已保存（下次后台独处生效）');
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function submitJob(ignoreQuotaWarning = false) {
    if (!newJob.title.trim() || !newJob.prompt.trim()) return;
    setBusy(true);
    setNotice('');
    try {
      const res = await apiFetch('/api/dev/jobs', {
        method: 'POST',
        body: {
          actor: 'webui',
          title: newJob.title.trim(),
          prompt: newJob.prompt.trim(),
          cwd: newJob.cwd.trim() || undefined,
          conversationId: newJob.conversationId.trim() || undefined,
          notifyTargetKey: newJob.notifyTargetKey.trim(),
          ignoreQuotaWarning,
        },
      });
      if (res?.started && res.job) {
        setPendingWarning(null);
        setNewJob({ title: '', cwd: '', prompt: '', conversationId: '', notifyTargetKey: 'webui' });
        setNotice(`已启动后台 agy 任务 #${res.job.id}（${res.job.title}）`);
        await loadJobs(res.job.id);
        await onRefresh();
      } else if (res?.belowThreshold) {
        setPendingWarning(res);
        if (res.quota) setUsage(res.quota);
      }
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function cancelJob(id) {
    setBusy(true);
    try {
      await apiFetch(`/api/dev/jobs/${id}/cancel`, { method: 'POST', body: {} });
      setNotice(`已发送中止信号给任务 #${id}`);
      await loadJobs(id);
      await loadJobDetail(id);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  function prepareResume(job) {
    setNewJob({
      title: `续跑：${job.title}`.slice(0, 120),
      cwd: job.cwd || '',
      prompt: '',
      conversationId: job.conversationId || '',
      notifyTargetKey: job.notifyTargetKey || 'webui',
    });
    setPendingWarning(null);
    setNotice(`已填入任务 #${job.id} 的目录与 conversationId，写好追改说明即可启动`);
  }

  const modelChoices = [...models];
  if (cfgDraft?.model && !modelChoices.some((m) => m.id === cfgDraft.model)) {
    modelChoices.unshift({ id: cfgDraft.model, label: `${cfgDraft.model}（当前配置）`, group: 'gemini' });
  }

  const runningCount = devStatus?.runningCount || 0;
  const groups = Array.isArray(usage?.groups) ? usage.groups : [];
  const min5h = cfgDraft?.min5hPct ?? devStatus?.min5hPct ?? 20;
  const minWeekly = cfgDraft?.minWeeklyPct ?? devStatus?.minWeeklyPct ?? 15;

  return html`
    <div class="runtime-grid">
      ${notice ? html`<div class="ok-banner" style="grid-column:1 / -1">${notice}</div>` : null}

      <div class="card" style="grid-column:1 / -1">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
          <h3>Antigravity CLI (agy) 配额与状态</h3>
          <div class="topbar-group">
            <span class="pill ${runningCount > 0 ? 'warn' : devStatus?.enabled ? 'ok' : ''}">
              ${runningCount > 0 ? `运行中 ${runningCount}/${devStatus?.maxConcurrent || 1}` : devStatus?.enabled ? '已启用' : '未启用'}
            </span>
            <span class="pill mono">${devStatus?.model || 'gemini-4-neon-xhigh'}</span>
            <span class="pill mono">${devStatus?.permissionMode || 'auto'}${devStatus?.sandbox ? ' + sandbox' : ''}</span>
            <button class="btn sm" disabled=${loadingUsage} onClick=${() => refreshUsage(true)}>
              ${loadingUsage ? '查询中…' : '刷新配额'}
            </button>
          </div>
        </div>
        <div class="msg-meta" style="margin:6px 0">
          前台主会话<strong>不挂载</strong>开发工具；实际写代码统一由前台通过 <span class="mono">kind="solo"</span> 派给后台自主活动。涉及写功能代码/页面/原型（含 MVP）默认优先交接给 <span class="mono">agy -p --output-format stream-json</span> 异步完成（仅改几行配置/笔记或配额不足时由 Grok 顺手处理）。非号主群友派单自动禁用 <span class="mono">agy</span> 并强制开启终端守卫。
        </div>
        ${usage?.ok && groups.length
          ? html`
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px;margin-top:10px">
              ${groups.map((g) => {
                const isTarget = g.groupId === usage.targetGroupId;
                return html`
                  <div style="border:1px solid ${isTarget ? 'var(--accent, #5b8cff)' : 'var(--border)'};border-radius:8px;padding:10px">
                    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;gap:6px">
                      <strong style="font-size:13px">${g.name}</strong>
                      ${isTarget ? html`<span class="pill ok">当前模型所属</span>` : html`<span class="pill">另一配额组</span>`}
                    </div>
                    <${QuotaBar} label="5 小时窗口" pct=${g.pct5h} minPct=${min5h} resetLabel=${g.reset5hLabel} below=${g.below5h} />
                    <${QuotaBar} label="每周窗口" pct=${g.pctWeekly} minPct=${minWeekly} resetLabel=${g.resetWeeklyLabel} below=${g.belowWeekly} />
                  </div>
                `;
              })}
            </div>
            <div class="msg-meta mono" style="margin-top:6px">
              更新于 ${fmtDateTime(usage.fetchedAt)}${usage.cached ? '（缓存）' : '（实时）'} · 软提醒阈值：5h ≥ ${min5h}% / 周 ≥ ${minWeekly}%（仅提醒不硬拦）
            </div>`
          : html`
            <div class="warn-banner" style="margin-top:8px">
              ${usage?.error || devStatus?.lastUsageError || '尚未获取到 agy 配额信息，点击「刷新配额」尝试查询。'}
            </div>`}
      </div>

      ${cfgDraft
        ? html`
          <div class="card">
            <h3>配置与软提醒阈值</h3>
            <div class="form-grid" style="display:grid;gap:8px;margin-top:8px">
              <label style="display:flex;align-items:center;gap:8px;font-size:13px">
                <input
                  type="checkbox"
                  checked=${cfgDraft.enabled}
                  onChange=${(e) => setCfgDraft({ ...cfgDraft, enabled: e.target.checked })}
                />
                <span>启用 agy 开发协作（仅挂载到号主/独处权限的后台自主活动）</span>
              </label>

              <div>
                <div class="msg-meta" style="display:flex;justify-content:space-between;margin-bottom:4px">
                  <span>单模型配置（agy models）</span>
                  <button class="btn sm" style="padding:1px 6px;font-size:11px" disabled=${loadingModels} onClick=${() => refreshModels(true)}>
                    ${loadingModels ? '拉取中…' : '刷新列表'}
                  </button>
                </div>
                <select
                  value=${cfgDraft.model}
                  onChange=${(e) => setCfgDraft({ ...cfgDraft, model: e.target.value })}
                  style="width:100%"
                >
                  ${modelChoices.map((m) => html`<option value=${m.id}>${m.label} (${m.id})</option>`)}
                </select>
              </div>

              <div>
                <div class="msg-meta" style="margin-bottom:4px">权限模式（默认 auto，遇卡住回传 Grok）</div>
                <select
                  value=${cfgDraft.permissionMode}
                  onChange=${(e) => setCfgDraft({ ...cfgDraft, permissionMode: e.target.value })}
                  style="width:100%"
                >
                  ${PERM_OPTIONS.map((o) => html`<option value=${o.id}>${o.label}</option>`)}
                </select>
              </div>

              <label style="display:flex;align-items:center;gap:8px;font-size:13px">
                <input
                  type="checkbox"
                  checked=${cfgDraft.sandbox}
                  onChange=${(e) => setCfgDraft({ ...cfgDraft, sandbox: e.target.checked })}
                />
                <span>附加 <span class="mono">--sandbox</span> 终端沙箱限制</span>
              </label>

              <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
                <div>
                  <div class="msg-meta" style="margin-bottom:4px">5h 软提醒阈值 (%)</div>
                  <input
                    type="number"
                    min="0"
                    max="100"
                    value=${cfgDraft.min5hPct}
                    onInput=${(e) => setCfgDraft({ ...cfgDraft, min5hPct: Number(e.target.value) })}
                  />
                </div>
                <div>
                  <div class="msg-meta" style="margin-bottom:4px">周额度软提醒阈值 (%)</div>
                  <input
                    type="number"
                    min="0"
                    max="100"
                    value=${cfgDraft.minWeeklyPct}
                    onInput=${(e) => setCfgDraft({ ...cfgDraft, minWeeklyPct: Number(e.target.value) })}
                  />
                </div>
              </div>

              <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px">
                <div>
                  <div class="msg-meta" style="margin-bottom:4px">最大并发</div>
                  <input
                    type="number"
                    min="1"
                    max="4"
                    value=${cfgDraft.maxConcurrent}
                    onInput=${(e) => setCfgDraft({ ...cfgDraft, maxConcurrent: Number(e.target.value) })}
                  />
                </div>
                <div>
                  <div class="msg-meta" style="margin-bottom:4px">超时（分, 0=不限）</div>
                  <input
                    type="number"
                    min="0"
                    max="180"
                    value=${cfgDraft.timeoutMin}
                    onInput=${(e) => setCfgDraft({ ...cfgDraft, timeoutMin: Number(e.target.value) })}
                  />
                </div>
                <div>
                  <div class="msg-meta" style="margin-bottom:4px">配额缓存（秒）</div>
                  <input
                    type="number"
                    min="5"
                    max="600"
                    value=${cfgDraft.usageCacheSec}
                    onInput=${(e) => setCfgDraft({ ...cfgDraft, usageCacheSec: Number(e.target.value) })}
                  />
                </div>
              </div>

              <div>
                <div class="msg-meta" style="margin-bottom:4px">默认新建项目根目录（绝对路径不做白名单限制）</div>
                <input
                  type="text"
                  class="mono"
                  value=${cfgDraft.defaultProjectsDir}
                  onInput=${(e) => setCfgDraft({ ...cfgDraft, defaultProjectsDir: e.target.value })}
                />
              </div>

              <div>
                <div class="msg-meta" style="margin-bottom:4px">agy CLI 路径 / 命令</div>
                <input
                  type="text"
                  class="mono"
                  value=${cfgDraft.cli}
                  onInput=${(e) => setCfgDraft({ ...cfgDraft, cli: e.target.value })}
                />
              </div>

              <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:4px">
                <button class="btn primary sm" disabled=${busy} onClick=${() => saveDevConfig()}>保存配置</button>
              </div>
            </div>
          </div>`
        : null}

      <div class="card">
        <h3>手动启动 / 续跑 agy 任务</h3>
        <div style="display:grid;gap:8px;margin-top:8px">
          <input
            type="text"
            placeholder="任务标题（例如：补齐倒计时工具测试）"
            value=${newJob.title}
            onInput=${(e) => setNewJob({ ...newJob, title: e.target.value })}
          />
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
            <input
              type="text"
              class="mono"
              placeholder="工作目录（留空=默认根目录，支持任意绝对路径）"
              value=${newJob.cwd}
              onInput=${(e) => setNewJob({ ...newJob, cwd: e.target.value })}
            />
            <input
              type="text"
              class="mono"
              placeholder="回报目标（webui / private:QQ / group:群号 / 留空）"
              value=${newJob.notifyTargetKey}
              onInput=${(e) => setNewJob({ ...newJob, notifyTargetKey: e.target.value })}
            />
          </div>
          <input
            type="text"
            class="mono"
            placeholder="可选 conversationId（填入以续跑已有会话）"
            value=${newJob.conversationId}
            onInput=${(e) => setNewJob({ ...newJob, conversationId: e.target.value })}
          />
          <textarea
            rows="4"
            placeholder="简短任务书：目标、目录/已有 MVP 路径、约束、验收标准…"
            value=${newJob.prompt}
            onInput=${(e) => setNewJob({ ...newJob, prompt: e.target.value })}
          ></textarea>
          ${pendingWarning
            ? html`
              <div class="warn-banner" style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                <span>${pendingWarning.warning || '当前配额低于软提醒阈值'}</span>
                <span style="display:inline-flex;gap:6px">
                  <button class="btn sm primary" disabled=${busy} onClick=${() => submitJob(true)}>忽略提醒仍启动</button>
                  <button class="btn sm" onClick=${() => setPendingWarning(null)}>取消</button>
                </span>
              </div>`
            : null}
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
            <span class="msg-meta">${devStatus?.enabled ? '异步运行，完成后按回报目标回流' : '需先在左侧勾选启用并保存'}</span>
            <button
              class="btn primary sm"
              disabled=${busy || !devStatus?.enabled || !newJob.title.trim() || !newJob.prompt.trim()}
              onClick=${() => submitJob(false)}
            >启动任务</button>
          </div>
        </div>
      </div>

      <div class="card" style="grid-column:1 / -1">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
          <h3>后台开发任务与实时日志（${jobs.length}）</h3>
          <button class="btn sm" onClick=${() => { loadJobs(); if (selectedJobId) loadJobDetail(selectedJobId); }}>刷新</button>
        </div>
        <div style="display:grid;grid-template-columns:280px 1fr;gap:12px;align-items:start">
          <div style="max-height:360px;overflow:auto;display:grid;gap:6px">
            ${jobs.length === 0
              ? html`<div class="empty">暂无 agy 开发任务</div>`
              : jobs.map((j) => {
                const [lbl, tone] = STATUS_META[j.status] || [j.status, ''];
                const active = selectedJobId === j.id;
                return html`
                  <button
                    class="btn sm ${active ? 'primary' : ''}"
                    style="width:100%;display:block;text-align:left;padding:8px"
                    onClick=${() => setSelectedJobId(j.id)}
                  >
                    <div style="display:flex;justify-content:space-between;gap:6px;align-items:center">
                      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600">#${j.id} ${j.title}</span>
                      <span class="pill ${tone}">${lbl}</span>
                    </div>
                    <div class="msg-meta mono" style="margin-top:3px;font-size:11px;opacity:0.8">
                      ${j.actor} · ${fmtDateTime(j.startedAt)} · ${fmtDuration(j.startedAt, j.finishedAt)}
                    </div>
                  </button>
                `;
              })}
          </div>
          <div style="border:1px solid var(--border);border-radius:8px;padding:10px;min-height:220px;max-height:420px;overflow:auto">
            ${selectedJob
              ? html`
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px">
                  <div>
                    <strong>#${selectedJob.id} ${selectedJob.title}</strong>
                    <span class="pill ${(STATUS_META[selectedJob.status] || ['', ''])[1]}" style="margin-left:6px">
                      ${(STATUS_META[selectedJob.status] || [selectedJob.status])[0]}
                    </span>
                  </div>
                  <div style="display:flex;gap:6px">
                    ${selectedJob.status === 'running'
                      ? html`<button class="btn sm danger" disabled=${busy} onClick=${() => cancelJob(selectedJob.id)}>中止</button>`
                      : selectedJob.conversationId
                        ? html`<button class="btn sm" onClick=${() => prepareResume(selectedJob)}>续跑此会话</button>`
                        : null}
                  </div>
                </div>
                <div class="msg-meta mono" style="margin-bottom:6px;line-height:1.5">
                  目录：${selectedJob.cwd}<br />
                  模型：${selectedJob.model} · 权限：${selectedJob.permissionMode}${selectedJob.sandbox ? ' + sandbox' : ''} · 回报：${selectedJob.notifyTargetKey || '念头卡片'}<br />
                  ${selectedJob.conversationId ? `会话：${selectedJob.conversationId} · ` : ''}耗时：${fmtDuration(selectedJob.startedAt, selectedJob.finishedAt)} · Tokens：${fmtTok(selectedJob.usage?.totalTokens)}
                </div>
                ${selectedJob.quotaWarning
                  ? html`<div class="warn-banner" style="margin-bottom:6px;font-size:12px">${selectedJob.quotaWarning}</div>`
                  : null}
                ${selectedJob.errorText
                  ? html`<div class="error-banner" style="margin-bottom:6px;font-size:12px">${selectedJob.errorText}</div>`
                  : null}
                ${selectedJob.summary
                  ? html`
                    <div style="margin-bottom:8px">
                      <div class="msg-meta" style="margin-bottom:3px">结果摘要</div>
                      <pre style="margin:0;white-space:pre-wrap;word-break:break-word;font-size:12.5px;background:var(--panel-2, rgba(127,127,127,0.06));padding:8px;border-radius:6px">${selectedJob.summary}</pre>
                    </div>`
                  : null}
                <div>
                  <div class="msg-meta" style="margin-bottom:3px">任务书（prompt）</div>
                  <pre style="margin:0 0 8px 0;white-space:pre-wrap;word-break:break-word;font-size:12px;opacity:0.85">${selectedJob.prompt}</pre>
                </div>
                <div>
                  <div class="msg-meta" style="margin-bottom:3px">流式日志尾部</div>
                  <pre class="mono" style="margin:0;white-space:pre-wrap;word-break:break-word;font-size:11.5px;line-height:1.45">${selectedJob.logTail || '（暂无日志输出）'}</pre>
                </div>`
              : html`<div class="empty">点击左侧任务查看详情与实时日志</div>`}
          </div>
        </div>
      </div>
    </div>
  `;
}
