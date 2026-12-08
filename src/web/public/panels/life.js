import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch, FLAG_LABELS, fmtCost, TRIGGER_LABELS } from '../api.js';
import { AgyDevSection } from './agy-dev.js';

const html = htm.bind(h);

const ELIG_LABELS = {
  ok: ['可自动交接', 'ok'],
  no_target: ['未指定对象且未配 ownerQQ', 'warn'],
  channel_disallowed: ['不在 QQ 通道允许名单', 'warn'],
  private_disabled: ['已关闭私聊主动开话题', 'warn'],
  group_not_whitelisted: ['群未勾选主动白名单', 'warn'],
  awaiting_reply: ['等待对方回应（防连发）', 'warn'],
  cooldown: ['主动冷却中', 'warn'],
  daily_cap: ['已达今日主动上限', 'warn'],
  invalid_target: ['目标格式无效', 'danger'],
};

const INTENT_KIND_LABELS = {
  reminder: '约定提醒',
  followup: '事后关心',
  activity: '活动节点',
  solo: '独处自查',
};

const THOUGHT_KIND_LABELS = {
  share: '分享/吐槽',
  activity: '发起活动',
  checkin: '打招呼',
};

function fmtDateTime(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function fmtRelative(ms, nowMs) {
  if (!ms) return '-';
  const diff = Math.round((ms - nowMs) / 1000);
  if (diff <= 0) return '即将触发';
  const h = Math.floor(diff / 3600);
  const m = Math.floor((diff % 3600) / 60);
  const s = diff % 60;
  if (h > 0) return `${h}小时${m}分后`;
  if (m > 0) return `${m}分${s}秒后`;
  return `${s}秒后`;
}

function fmtTok(n) {
  const v = Number(n) || 0;
  if (v <= 0) return '-';
  return v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v);
}

export function LifePanel({ statusData, liveSoloTurn, devLogEvent, onRefresh, onError }) {
  const [subTab, setSubTab] = useState('solo');
  const [cfgDraft, setCfgDraft] = useState(null);
  const [manualGroupInput, setManualGroupInput] = useState('');
  const [stateDraft, setStateDraft] = useState({ statusText: '', focus: '' });
  const [intents, setIntents] = useState([]);
  const [thoughts, setThoughts] = useState([]);
  const [wsFiles, setWsFiles] = useState([]);
  const [selectedFile, setSelectedFile] = useState(null);
  const [sessionFilter, setSessionFilter] = useState('solo-life');
  const [soloTurns, setSoloTurns] = useState([]);
  const [selectedTurnId, setSelectedTurnId] = useState(null);
  const [newIntent, setNewIntent] = useState({ kind: 'reminder', title: '', reason: '', targetKey: '', inMinutes: '30' });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());

  const life = statusData?.life || null;
  const solo = life?.solo || null;
  const autoCfg = statusData?.config?.autonomy || null;
  const knownGroups = Array.isArray(life?.knownGroups) ? life.knownGroups : [];
  const availableModels = Array.isArray(statusData?.runtime?.availableModels)
    ? statusData.runtime.availableModels
    : [];

  async function loadSessions(triggerKey = sessionFilter) {
    try {
      const data = await apiFetch(`/api/eval/turns?trigger=${encodeURIComponent(triggerKey)}&limit=20`);
      const list = data.items || [];
      setSoloTurns(list);
      setSelectedTurnId((prev) => {
        if (prev && list.some((it) => it.id === prev)) return prev;
        return list.length ? list[0].id : null;
      });
    } catch (err) {
      onError(err.message);
    }
  }

  async function loadDetails() {
    try {
      const [inRes, thRes, wsRes] = await Promise.all([
        apiFetch('/api/life/intents?status=all&limit=40'),
        apiFetch('/api/life/thoughts?status=all&limit=30'),
        apiFetch('/api/life/workspace'),
      ]);
      setIntents(inRes.items || []);
      setThoughts(thRes.items || []);
      setWsFiles(wsRes.files || []);
    } catch (err) {
      onError(err.message);
    }
    await loadSessions();
  }

  useEffect(() => {
    loadDetails();
  }, [solo?.running, solo?.lastRunAt, life?.counts?.pendingIntents, life?.counts?.readyThoughts]);

  useEffect(() => {
    loadSessions(sessionFilter);
  }, [sessionFilter]);

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 5000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (!autoCfg) return;
    setCfgDraft({
      enabled: Boolean(autoCfg.enabled),
      minIntervalMin: Number(autoCfg.minIntervalMin ?? 180),
      maxIntervalMin: Number(autoCfg.maxIntervalMin ?? 360),
      model: autoCfg.model || '',
      reasoningEffort: autoCfg.reasoningEffort || '',
      readOnlyGuard: autoCfg.readOnlyGuard !== false,
      timeoutMs: Number(autoCfg.timeoutMs ?? 300000),
      proactiveAllowPrivate: autoCfg.proactiveAllowPrivate !== false,
      proactiveAllowGroups: Array.isArray(autoCfg.proactiveAllowGroups) ? [...autoCfg.proactiveAllowGroups] : [],
      proactiveCooldownMin: Number(autoCfg.proactiveCooldownMin ?? 180),
      maxDailyProactivePerKey: Number(autoCfg.maxDailyProactivePerKey ?? 2),
      requireReplyBeforeFollowup: autoCfg.requireReplyBeforeFollowup !== false,
      defaultThoughtTtlHours: Number(autoCfg.defaultThoughtTtlHours ?? 12),
    });
  }, [JSON.stringify(autoCfg)]);

  useEffect(() => {
    if (!life?.state) return;
    setStateDraft({
      statusText: life.state.statusText || '',
      focus: life.state.focus || '',
    });
  }, [life?.state?.statusText, life?.state?.focus, life?.state?.updatedAt]);

  function toggleGroup(groupId) {
    setCfgDraft((prev) => {
      if (!prev) return prev;
      const has = prev.proactiveAllowGroups.includes(groupId);
      return {
        ...prev,
        proactiveAllowGroups: has
          ? prev.proactiveAllowGroups.filter((id) => id !== groupId)
          : [...prev.proactiveAllowGroups, groupId],
      };
    });
  }

  function addManualGroup() {
    const clean = manualGroupInput.trim().replace(/^group:/i, '');
    if (!/^[1-9]\d{4,19}$/.test(clean)) {
      onError('请输入有效的纯数字 QQ 群号');
      return;
    }
    setCfgDraft((prev) => {
      if (!prev) return prev;
      if (prev.proactiveAllowGroups.includes(clean)) return prev;
      return { ...prev, proactiveAllowGroups: [...prev.proactiveAllowGroups, clean] };
    });
    setManualGroupInput('');
  }

  async function saveAutonomyConfig() {
    if (!cfgDraft) return;
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/life/config', { method: 'POST', body: cfgDraft });
      await onRefresh();
      await loadDetails();
      setNotice('自主生活配置已保存（下次后台独处立即生效，无需重启）');
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveSelfState() {
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/life/state', { method: 'POST', body: stateDraft });
      await onRefresh();
      setNotice('当下状态已更新');
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function triggerSoloNow() {
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/life/solo/run', { method: 'POST', body: { reason: '控制台手动触发' } });
      await onRefresh();
      setNotice('已启动一次独立后台独处探索（不阻塞前台 QQ 对话）');
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function cancelSoloNow() {
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/life/solo/cancel', { method: 'POST' });
      await onRefresh();
      setNotice('已发送中止指令给后台独处会话');
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function createIntent() {
    if (!newIntent.title.trim()) return;
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/life/intents', {
        method: 'POST',
        body: {
          kind: newIntent.kind,
          title: newIntent.title.trim(),
          reason: newIntent.reason.trim(),
          targetKey: newIntent.kind === 'solo' ? '' : newIntent.targetKey.trim(),
          inMinutes: Number(newIntent.inMinutes),
        },
      });
      setNewIntent({ kind: 'reminder', title: '', reason: '', targetKey: '', inMinutes: '30' });
      await onRefresh();
      await loadDetails();
      setNotice('已添加预约提醒');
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
      await onRefresh();
      await loadDetails();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function resolveThought(id, status) {
    setBusy(true);
    try {
      await apiFetch('/api/life/thoughts/resolve', { method: 'POST', body: { id, status } });
      await onRefresh();
      await loadDetails();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handoffThought(id) {
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/life/thoughts/handoff', { method: 'POST', body: { id } });
      await onRefresh();
      await loadDetails();
      setNotice(`念头 #${id} 已交接给前台主会话处理`);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function previewFile(relPath) {
    try {
      const data = await apiFetch(`/api/life/workspace/file?path=${encodeURIComponent(relPath)}`);
      setSelectedFile(data);
    } catch (err) {
      onError(err.message);
    }
  }

  const groupNameMap = new Map(knownGroups.map((g) => [g.id, g.name]));
  const allListedGroupIds = cfgDraft
    ? [...new Set([...knownGroups.map((g) => g.id), ...cfgDraft.proactiveAllowGroups])]
    : [];

  const devRunning = statusData?.dev?.runningCount || 0;
  const devEnabled = Boolean(statusData?.dev?.enabled);

  return html`
    <div class="runtime-wrap">
      <div style="display:flex;gap:8px;align-items:center;margin-bottom:12px;flex-wrap:wrap">
        <button class="btn sm ${subTab === 'solo' ? 'primary' : ''}" onClick=${() => setSubTab('solo')}>
          独处与日程
        </button>
        <button class="btn sm ${subTab === 'dev' ? 'primary' : ''}" onClick=${() => setSubTab('dev')}>
          开发协作 (agy)
          <span class="pill ${devRunning > 0 ? 'warn' : devEnabled ? 'ok' : ''}" style="margin-left:6px">
            ${devRunning > 0 ? `跑${devRunning}` : devEnabled ? '开' : '关'}
          </span>
        </button>
      </div>
      ${subTab === 'dev'
        ? html`<${AgyDevSection} statusData=${statusData} devLogEvent=${devLogEvent} onRefresh=${onRefresh} onError=${onError} />`
        : html`
      <div class="runtime-grid">
        ${notice ? html`<div class="ok-banner" style="grid-column:1 / -1">${notice}</div>` : null}

        <div class="card" style="grid-column:1 / -1">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
            <h3>后台独处探索（独立短会话）</h3>
            <div class="topbar-group">
              <span class="pill ${solo?.running ? 'warn' : solo?.enabled ? 'ok' : ''}">
                ${solo?.running ? '探索中…' : solo?.enabled ? '已启用定时' : '定时未开'}
              </span>
              <span class="pill mono">${solo?.effectiveModel || '-'} (${solo?.effectiveEffort || '-'})</span>
              <span class="pill ${solo?.readOnlyGuard !== false ? 'ok' : 'warn'}">
                ${solo?.readOnlyGuard !== false ? '终端守卫：开' : '终端守卫：关'}
              </span>
            </div>
          </div>
          <div class="msg-meta" style="margin:6px 0">
            后台独处<strong>不受睡眠模式限制</strong>，不连接 QQ（实时消息与未读由前台主会话负责）；网页正文用完即毁，仅交接简短念头给前台在清醒时发声。回合留底可在「评估留底」按 <span class="mono">独处探索</span> 查看。
          </div>
          <div class="msg-meta mono">
            ${solo?.running
              ? `当前触发：${solo.currentReason}（开始于 ${fmtDateTime(solo.startedAt)}）`
              : `下次随机窗口：${solo?.nextRunAt ? `${fmtDateTime(solo.nextRunAt)}（${fmtRelative(solo.nextRunAt, nowMs)}）` : '未排程'}`}
            ${solo?.lastRunAt
              ? ` · 上次：${fmtDateTime(solo.lastRunAt)}（${(solo.lastDurationMs / 1000).toFixed(1)}s，新念头 ${solo.lastThoughtsCreated} 条）`
              : ''}
          </div>
          ${solo?.lastSummary ? html`<div class="msg-meta" style="margin-top:4px">上次独白：${solo.lastSummary}</div>` : null}
          ${solo?.lastError ? html`<div class="warn-banner" style="margin-top:8px">上次异常：${solo.lastError}</div>` : null}
          <div class="topbar-group" style="margin-top:10px">
            <button class="btn primary" disabled=${busy || solo?.running} onClick=${triggerSoloNow}>立即独处一次</button>
            <button class="btn danger" disabled=${busy || !solo?.running} onClick=${cancelSoloNow}>中止探索</button>
            <button class="btn" disabled=${busy} onClick=${() => { onRefresh(); loadDetails(); }}>刷新</button>
          </div>
        </div>

        <div class="card" style="grid-column:1 / -1">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
            <h3>自主会话预览（实时 + 近期记录）</h3>
            <div class="topbar-group">
              ${['solo-life', 'self-intent', 'self-thought'].map((tk) => html`
                <button
                  class="btn sm ${sessionFilter === tk ? 'primary' : ''}"
                  onClick=${() => setSessionFilter(tk)}
                >
                  ${TRIGGER_LABELS[tk] || tk}
                </button>
              `)}
            </div>
          </div>

          ${liveSoloTurn || solo?.running
            ? html`
              <div style="margin-top:10px;border:1px solid var(--accent, #5b8def);border-radius:8px;padding:10px 12px;background:rgba(91,141,239,0.06)">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px">
                  <strong>正在进行的独处回合（实时推流）</strong>
                  <span class="pill warn">运行中 · ${(liveSoloTurn?.tools || []).length} 次工具调用</span>
                </div>
                ${liveSoloTurn?.promptPreview
                  ? html`<details style="margin-bottom:6px"><summary class="msg-meta" style="cursor:pointer">唤醒输入</summary><pre style="margin:4px 0 0;white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.5">${liveSoloTurn.promptPreview}</pre></details>`
                  : null}
                ${liveSoloTurn?.thinking
                  ? html`<details open style="margin-bottom:6px"><summary class="msg-meta" style="cursor:pointer">思考过程（${liveSoloTurn.thinking.length} 字）</summary><pre style="margin:4px 0 0;white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.5;opacity:0.85;max-height:180px;overflow:auto">${liveSoloTurn.thinking}</pre></details>`
                  : null}
                ${(liveSoloTurn?.tools || []).length
                  ? html`
                    <div style="display:flex;flex-direction:column;gap:4px;margin-bottom:6px;max-height:160px;overflow:auto">
                      ${liveSoloTurn.tools.map((t) => html`
                        <div class="mono" style="font-size:11.5px;border:1px solid var(--border);border-radius:6px;padding:4px 8px">
                          <span class="pill ${t.status === 'failed' || t.status === 'error' ? 'danger' : t.status === 'running' ? 'warn' : 'ok'}" style="margin-right:6px">${t.status || 'done'}</span>
                          <strong>${t.name}</strong>
                          ${t.inputPreview ? html`<span style="opacity:0.75;margin-left:6px">${String(t.inputPreview).slice(0, 140)}</span>` : null}
                          ${t.error ? html`<div style="color:var(--danger, #e55353);margin-top:2px">${t.error}</div>` : null}
                        </div>
                      `)}
                    </div>`
                  : null}
                <div style="font-size:13px;line-height:1.55;white-space:pre-wrap;word-break:break-word">
                  ${liveSoloTurn?.text || '正在等待模型输出…（若刚更新代码尚未重启 npm start，实时流将在下次重启后生效）'}
                </div>
              </div>`
            : null}

          <div style="display:grid;grid-template-columns:280px 1fr;gap:12px;margin-top:10px;min-height:220px">
            <div style="border:1px solid var(--border);border-radius:8px;padding:6px;max-height:420px;overflow:auto;display:flex;flex-direction:column;gap:6px">
              ${!soloTurns.length
                ? html`<div class="empty">暂无「${TRIGGER_LABELS[sessionFilter] || sessionFilter}」记录</div>`
                : soloTurns.map((it) => html`
                  <button
                    class="btn sm ${selectedTurnId === it.id ? 'primary' : ''}"
                    style="width:100%;flex-direction:column;align-items:flex-start;gap:3px;padding:7px 9px;text-align:left;height:auto"
                    onClick=${() => setSelectedTurnId(it.id)}
                  >
                    <div style="display:flex;justify-content:space-between;width:100%;gap:6px" class="mono">
                      <span>#${it.id} · ${fmtDateTime(Date.parse(it.createdAt))}</span>
                      <span>${((it.durationMs || 0) / 1000).toFixed(1)}s</span>
                    </div>
                    <div class="mono" style="font-size:11px;opacity:0.8">
                      ${it.model} · ${(it.toolCalls || []).length} 工具 · in ${fmtTok(it.usage?.inputTokens)}
                      ${it.usage?.costUsdTicks ? ` · ${fmtCost(it.usage.costUsdTicks)}` : ''}
                    </div>
                    <div style="font-size:12px;opacity:0.9;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;width:100%">
                      ${it.errorText ? `报错：${it.errorText}` : (it.assistantText || '（无正文）').slice(0, 48)}
                    </div>
                  </button>
                `)}
            </div>
            <div style="border:1px solid var(--border);border-radius:8px;padding:10px 12px;max-height:420px;overflow:auto">
              ${(() => {
                const cur = soloTurns.find((x) => x.id === selectedTurnId) || null;
                if (!cur) return html`<div class="empty">点击左侧记录查看完整会话内容</div>`;
                return html`
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">
                    <span class="mono" style="font-size:12px">
                      #${cur.id} · session ${(cur.sessionId || '').slice(0, 8)} · ${cur.model} (${cur.reasoningEffort || '-'}) · ${((cur.durationMs || 0) / 1000).toFixed(1)}s
                    </span>
                    <span style="display:inline-flex;gap:4px;flex-wrap:wrap">
                      <span class="pill mono">in ${fmtTok(cur.usage?.inputTokens)} / cache ${fmtTok(cur.usage?.cachedReadTokens)} / out ${fmtTok(cur.usage?.outputTokens)}</span>
                      ${cur.usage?.costUsdTicks ? html`<span class="pill mono">${fmtCost(cur.usage.costUsdTicks)}</span>` : null}
                      ${(cur.flags || []).map((fl) => {
                        const meta = FLAG_LABELS[fl] || [fl, ''];
                        return html`<span class="pill ${meta[1]}">${meta[0]}</span>`;
                      })}
                    </span>
                  </div>
                  ${cur.errorText ? html`<div class="error-banner" style="margin-bottom:8px">${cur.errorText}</div>` : null}
                  <details style="margin-bottom:8px">
                    <summary class="msg-meta" style="cursor:pointer"><strong>唤醒输入（prompt）</strong></summary>
                    <pre style="margin:6px 0 0;padding:8px;border-radius:6px;border:1px solid var(--border);white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.5">${cur.promptPreview || '（空）'}</pre>
                  </details>
                  ${cur.thinkingText
                    ? html`
                      <details style="margin-bottom:8px">
                        <summary class="msg-meta" style="cursor:pointer"><strong>思考过程（${cur.thinkingText.length} 字）</strong></summary>
                        <pre style="margin:6px 0 0;padding:8px;border-radius:6px;border:1px solid var(--border);white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.5;opacity:0.9">${cur.thinkingText}</pre>
                      </details>`
                    : null}
                  <details open=${(cur.toolCalls || []).length > 0 && (cur.toolCalls || []).length <= 12} style="margin-bottom:8px">
                    <summary class="msg-meta" style="cursor:pointer"><strong>工具调用（${(cur.toolCalls || []).length} 次）</strong></summary>
                    ${!(cur.toolCalls || []).length
                      ? html`<div class="msg-meta" style="margin-top:4px">无工具调用</div>`
                      : html`
                        <div style="display:flex;flex-direction:column;gap:5px;margin-top:6px">
                          ${cur.toolCalls.map((t, idx) => html`
                            <div style="border:1px solid var(--border);border-radius:6px;padding:6px 8px;font-size:12px">
                              <div class="mono" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                                <span style="opacity:0.6">#${idx + 1}</span>
                                <span class="pill ${t.status === 'failed' || t.status === 'error' ? 'danger' : 'ok'}">${t.status || 'done'}</span>
                                <strong>${t.name}</strong>
                              </div>
                              ${t.inputPreview ? html`<pre style="margin:4px 0 0;white-space:pre-wrap;word-break:break-word;font-size:11.5px;opacity:0.85">${t.inputPreview}</pre>` : null}
                              ${t.error ? html`<div style="color:var(--danger, #e55353);margin-top:4px">${t.error}</div>` : null}
                            </div>
                          `)}
                        </div>`}
                  </details>
                  <div>
                    <div class="msg-meta" style="margin-bottom:4px"><strong>输出正文 / 内心独白</strong></div>
                    <pre style="margin:0;padding:8px;border-radius:6px;border:1px solid var(--border);white-space:pre-wrap;word-break:break-word;font-size:13px;line-height:1.6">${cur.assistantText || '（空）'}</pre>
                  </div>
                `;
              })()}
            </div>
          </div>
        </div>

        <div class="card" style="grid-column:1 / -1">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
            <h3>上次自记状态（变更后 6 小时内仅向主会话附带 1 次）</h3>
            <span class="msg-meta mono">
              ${life?.state?.updatedAt ? `更新于 ${fmtDateTime(life.state.updatedAt)} · ${life.state.updatedBy}` : '尚未记录'}
            </span>
          </div>
          <div style="display:grid;grid-template-columns:2fr 1fr auto;gap:8px;margin-top:8px;align-items:center">
            <input
              placeholder="一句自然状态，例如：刚翻了会儿新游戏发售评价，挺有意思"
              value=${stateDraft.statusText}
              onInput=${(e) => setStateDraft({ ...stateDraft, statusText: e.target.value })}
            />
            <input
              placeholder="近期焦点（可选）"
              value=${stateDraft.focus}
              onInput=${(e) => setStateDraft({ ...stateDraft, focus: e.target.value })}
            />
            <button class="btn" disabled=${busy} onClick=${saveSelfState}>更新状态</button>
          </div>
        </div>

        ${cfgDraft ? html`
          <div class="card" style="grid-column:1 / -1">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
              <h3>自主生活配置与群主动冒泡白名单</h3>
              <button class="btn primary" disabled=${busy} onClick=${saveAutonomyConfig}>保存配置</button>
            </div>
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px;margin-top:10px">
              <label style="display:flex;align-items:center;gap:6px" title="关闭后仅停用随机周期巡航；明确约好的「独处自查 (solo)」预约仍会准点触发">
                <input type="checkbox" checked=${cfgDraft.enabled} onChange=${(e) => setCfgDraft({ ...cfgDraft, enabled: e.target.checked })} />
                <span>启用随机定时独处（solo 预约始终准点跑）</span>
              </label>
              <label style="display:flex;align-items:center;gap:6px">
                <input type="checkbox" checked=${cfgDraft.proactiveAllowPrivate} onChange=${(e) => setCfgDraft({ ...cfgDraft, proactiveAllowPrivate: e.target.checked })} />
                <span>允许私聊主动开新话题</span>
              </label>
              <label style="display:flex;align-items:center;gap:6px">
                <input type="checkbox" checked=${cfgDraft.requireReplyBeforeFollowup} onChange=${(e) => setCfgDraft({ ...cfgDraft, requireReplyBeforeFollowup: e.target.checked })} />
                <span>无人回应时不连发追问</span>
              </label>
              <label style="display:flex;align-items:center;gap:6px">
                <input type="checkbox" checked=${cfgDraft.readOnlyGuard} onChange=${(e) => setCfgDraft({ ...cfgDraft, readOnlyGuard: e.target.checked })} />
                <span>后台禁终端 + 锁工作区守卫</span>
              </label>
            </div>
            ${!cfgDraft.readOnlyGuard
              ? html`<div class="warn-banner" style="margin-top:8px">提示：关闭后台守卫后，独处会话可执行本机终端与访问外部文件；公网网页或陌生群消息中的 Prompt Injection 无法靠纯文本完全过滤，请确认已接受该风险。</div>`
              : null}
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin-top:10px">
              <label class="field">
                <span>最小间隔（分钟）</span>
                <input type="number" min="15" max="1440" value=${cfgDraft.minIntervalMin} onInput=${(e) => setCfgDraft({ ...cfgDraft, minIntervalMin: Number(e.target.value) })} />
              </label>
              <label class="field">
                <span>最大间隔（分钟）</span>
                <input type="number" min="15" max="1440" value=${cfgDraft.maxIntervalMin} onInput=${(e) => setCfgDraft({ ...cfgDraft, maxIntervalMin: Number(e.target.value) })} />
              </label>
              <label class="field">
                <span>独立模型（留空跟主会话）</span>
                <input list="solo-models" placeholder="留空继承主模型" value=${cfgDraft.model} onInput=${(e) => setCfgDraft({ ...cfgDraft, model: e.target.value })} />
                <datalist id="solo-models">
                  ${availableModels.map((m) => html`<option value=${m.id}>${m.name || m.id}</option>`)}
                </datalist>
              </label>
              <label class="field">
                <span>思考档（留空跟主会话）</span>
                <select value=${cfgDraft.reasoningEffort} onChange=${(e) => setCfgDraft({ ...cfgDraft, reasoningEffort: e.target.value })}>
                  <option value="">继承主会话</option>
                  <option value="low">low</option>
                  <option value="medium">medium</option>
                  <option value="high">high</option>
                  <option value="xhigh">xhigh</option>
                </select>
              </label>
              <label class="field">
                <span>单会话主动冷却（分钟）</span>
                <input type="number" min="5" max="1440" value=${cfgDraft.proactiveCooldownMin} onInput=${(e) => setCfgDraft({ ...cfgDraft, proactiveCooldownMin: Number(e.target.value) })} />
              </label>
              <label class="field">
                <span>单会话每日主动上限</span>
                <input type="number" min="1" max="20" value=${cfgDraft.maxDailyProactivePerKey} onInput=${(e) => setCfgDraft({ ...cfgDraft, maxDailyProactivePerKey: Number(e.target.value) })} />
              </label>
              <label class="field">
                <span>念头默认有效期（小时）</span>
                <input type="number" min="1" max="168" value=${cfgDraft.defaultThoughtTtlHours} onInput=${(e) => setCfgDraft({ ...cfgDraft, defaultThoughtTtlHours: Number(e.target.value) })} />
              </label>
              <label class="field">
                <span>单次独处超时（秒）</span>
                <input type="number" min="30" max="900" value=${Math.round(cfgDraft.timeoutMs / 1000)} onInput=${(e) => setCfgDraft({ ...cfgDraft, timeoutMs: Number(e.target.value) * 1000 })} />
              </label>
            </div>
            <div style="margin-top:12px">
              <div class="msg-meta" style="margin-bottom:6px">
                <strong>允许主动开新话题的 QQ 群白名单</strong>（未勾选的群仍可正常 P1/P2/P3 回复与兑现明确约定提醒，只是不会无故开新话题）：
              </div>
              <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:8px">
                ${allListedGroupIds.length === 0
                  ? html`<span class="msg-meta">暂未发现已知群，可在下方手动添加群号</span>`
                  : allListedGroupIds.map((gid) => html`
                    <label class="pill ${cfgDraft.proactiveAllowGroups.includes(gid) ? 'ok' : ''}" style="cursor:pointer;display:inline-flex;align-items:center;gap:4px">
                      <input
                        type="checkbox"
                        checked=${cfgDraft.proactiveAllowGroups.includes(gid)}
                        onChange=${() => toggleGroup(gid)}
                      />
                      <span>${groupNameMap.get(gid) && groupNameMap.get(gid) !== gid ? `${groupNameMap.get(gid)} (${gid})` : gid}</span>
                    </label>
                  `)}
              </div>
              <div style="display:flex;gap:8px;max-width:360px">
                <input
                  placeholder="手动输入群号…"
                  value=${manualGroupInput}
                  onInput=${(e) => setManualGroupInput(e.target.value)}
                  onKeyDown=${(e) => { if (e.key === 'Enter') addManualGroup(); }}
                />
                <button class="btn sm" onClick=${addManualGroup}>加入勾选</button>
              </div>
            </div>
          </div>
        ` : null}

        <div class="card">
          <h3>念头卡片队列（${thoughts.filter((t) => t.status === 'ready').length} 待交接）</h3>
          ${!thoughts.length ? html`<div class="empty">暂无念头卡片</div>` : null}
          <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;max-height:360px;overflow:auto">
            ${thoughts.map((t) => {
              const elig = t.eligibility ? (ELIG_LABELS[t.eligibility.reason] || [t.eligibility.reason, '']) : null;
              return html`
                <div style="border:1px solid var(--border);border-radius:8px;padding:8px 10px">
                  <div style="display:flex;justify-content:space-between;gap:6px;flex-wrap:wrap;align-items:center">
                    <span class="mono" style="font-size:12px">#${t.id} · ${THOUGHT_KIND_LABELS[t.kind] || t.kind} · ${t.targetKey || '默认号主私聊'}</span>
                    <span style="display:inline-flex;gap:4px;flex-wrap:wrap">
                      ${t.mood ? html`<span class="pill">${t.mood}</span>` : null}
                      <span class="pill ${t.status === 'sent' ? 'ok' : t.status === 'ready' ? 'warn' : ''}">${t.status}</span>
                      ${elig ? html`<span class="pill ${elig[1]}">${elig[0]}</span>` : null}
                    </span>
                  </div>
                  <div style="margin:6px 0;font-size:13px;line-height:1.5">${t.summary}</div>
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                    <span class="msg-meta mono">创建 ${fmtDateTime(t.createdAt)} · 过期 ${fmtDateTime(t.expiresAt)}</span>
                    ${t.status === 'ready'
                      ? html`
                        <span class="topbar-group">
                          <button class="btn sm primary" disabled=${busy} onClick=${() => handoffThought(t.id)}>立刻交前台</button>
                          <button class="btn sm" disabled=${busy} onClick=${() => resolveThought(t.id, 'dismissed')}>略过</button>
                        </span>`
                      : null}
                  </div>
                </div>
              `;
            })}
          </div>
        </div>

        <div class="card">
          <h3>自我预约提醒（${intents.filter((i) => i.status === 'pending').length} 待触发）</h3>
          <div style="display:grid;grid-template-columns:110px 1fr 80px;gap:6px;margin-top:8px">
            <select value=${newIntent.kind} onChange=${(e) => setNewIntent({ ...newIntent, kind: e.target.value })}>
              <option value="reminder">约定提醒</option>
              <option value="followup">事后关心</option>
              <option value="activity">活动节点</option>
              <option value="solo">独处自查</option>
            </select>
            <input placeholder="标题，如：喊哥哥打本" value=${newIntent.title} onInput=${(e) => setNewIntent({ ...newIntent, title: e.target.value })} />
            <input type="number" min="0" placeholder="分钟" title="多少分钟后触发" value=${newIntent.inMinutes} onInput=${(e) => setNewIntent({ ...newIntent, inMinutes: e.target.value })} />
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr auto;gap:6px;margin-top:6px">
            <input placeholder="目标（如 private:12345 / group:67890）" disabled=${newIntent.kind === 'solo'} value=${newIntent.targetKey} onInput=${(e) => setNewIntent({ ...newIntent, targetKey: e.target.value })} />
            <input placeholder="备注理由（可选）" value=${newIntent.reason} onInput=${(e) => setNewIntent({ ...newIntent, reason: e.target.value })} />
            <button class="btn sm primary" disabled=${busy || !newIntent.title.trim()} onClick=${createIntent}>新增</button>
          </div>
          <div style="display:flex;flex-direction:column;gap:8px;margin-top:10px;max-height:290px;overflow:auto">
            ${!intents.length ? html`<div class="empty">暂无预约记录</div>` : null}
            ${intents.map((it) => html`
              <div style="border:1px solid var(--border);border-radius:8px;padding:8px 10px">
                <div style="display:flex;justify-content:space-between;gap:6px;align-items:center;flex-wrap:wrap">
                  <strong>#${it.id} ${it.title}</strong>
                  <span style="display:inline-flex;gap:4px">
                    <span class="pill">${INTENT_KIND_LABELS[it.kind] || it.kind}</span>
                    <span class="pill ${it.status === 'done' ? 'ok' : it.status === 'pending' ? 'warn' : ''}">${it.status}</span>
                  </span>
                </div>
                ${it.reason ? html`<div class="msg-meta" style="margin-top:4px">${it.reason}</div>` : null}
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:6px;flex-wrap:wrap">
                  <span class="msg-meta mono">
                    ${fmtDateTime(it.dueAt)}${it.status === 'pending' ? ` (${fmtRelative(it.dueAt, nowMs)})` : ''}
                    ${it.targetKey ? ` · ${it.targetKey}` : ''} · ${it.createdBy}
                  </span>
                  ${it.status === 'pending' || it.status === 'triggered'
                    ? html`
                      <span class="topbar-group">
                        <button class="btn sm" disabled=${busy} onClick=${() => updateIntent(it.id, 'done')}>标完成</button>
                        <button class="btn sm" disabled=${busy} onClick=${() => updateIntent(it.id, 'canceled')}>取消</button>
                      </span>`
                    : null}
                </div>
              </div>
            `)}
          </div>
        </div>

        <div class="card" style="grid-column:1 / -1">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px">
            <h3>私人书桌（state/grok-workspace/）</h3>
            <span class="msg-meta mono">${wsFiles.length} 个文件</span>
          </div>
          <div style="display:grid;grid-template-columns:260px 1fr;gap:12px;margin-top:8px;min-height:160px">
            <div style="border:1px solid var(--border);border-radius:8px;padding:6px;max-height:280px;overflow:auto">
              ${!wsFiles.length
                ? html`<div class="empty">暂无笔记文件（角色独处时可创建 journal.md / threads.md / projects/*.md）</div>`
                : wsFiles.map((f) => html`
                  <button
                    class="btn sm ${selectedFile?.path === f.path ? 'primary' : ''}"
                    style="width:100%;justify-content:space-between;margin-bottom:4px;text-align:left"
                    onClick=${() => previewFile(f.path)}
                  >
                    <span class="mono" style="overflow:hidden;text-overflow:ellipsis">${f.path}</span>
                    <span class="mono" style="opacity:0.7">${f.bytes}B</span>
                  </button>
                `)}
            </div>
            <div style="border:1px solid var(--border);border-radius:8px;padding:10px;max-height:280px;overflow:auto">
              ${selectedFile
                ? html`
                  <div class="msg-meta mono" style="margin-bottom:6px">
                    ${selectedFile.path} · ${selectedFile.bytes} B${selectedFile.truncated ? '（仅预览前 64 KB）' : ''}
                  </div>
                  <pre style="margin:0;white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.55">${selectedFile.content}</pre>`
                : html`<div class="empty">点击左侧文件预览内容</div>`}
            </div>
          </div>
        </div>
      </div>`}
    </div>
  `;
}
