import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import {
  apiFetch,
  FLAG_LABELS,
  fmtCost,
  fmtDateTime,
  GATE_STOP_LABELS,
  getToken,
  groupItemsByLocalDate,
  REVIEW_TAGS,
  TRIGGER_LABELS,
} from '../api.js';

const html = htm.bind(h);

export function EvalTurnList({ items, selectedId, onSelect, now }) {
  if (!items?.length) {
    return html`<div class="empty">暂无匹配的留底记录</div>`;
  }
  const refNow = now || new Date();
  const groups = groupItemsByLocalDate(items, refNow);
  return groups.map((group, idx) => html`
    <div class="eval-date-group" key=${`${group.dateKey}-${idx}`}>
      <div class="eval-date-divider">
        <span>${group.heading}</span>
        <span class="count mono">${group.items.length} 条</span>
      </div>
      ${group.items.map((it) => {
        const rev = REVIEW_TAGS.find((t) => t.id === it.reviewTag);
        const modelLabel = `#${it.id} · ${it.model}${it.reasoningEffort ? ` (${it.reasoningEffort})` : ''}`;
        const compactTime = fmtDateTime(it.createdAt, { compact: true, now: refNow });
        const fullTime = fmtDateTime(it.createdAt, { withWeekday: true });
        return html`
          <div
            key=${it.id}
            class="eval-item ${it.id === selectedId ? 'selected' : ''}"
            onClick=${() => onSelect(it)}
          >
            <div class="msg-meta eval-item-head">
              <span class="mono eval-item-model" title=${modelLabel}>${modelLabel}</span>
              <span class="mono eval-item-time" title=${fullTime}>${compactTime}</span>
            </div>
            <div class="snip">${it.promptPreview}</div>
            <div class="msg-meta">
              <span>${(it.durationMs / 1000).toFixed(1)}s · ${fmtCost(it.usage?.costUsdTicks)}</span>
              <span class="pill">${TRIGGER_LABELS[it.trigger] || it.trigger}</span>
              ${GATE_STOP_LABELS[it.stopReason]
                ? html`<span class="pill ${GATE_STOP_LABELS[it.stopReason][1]}">${GATE_STOP_LABELS[it.stopReason][0]}</span>`
                : null}
              ${rev ? html`<span class="pill ${rev.tone}">${rev.label}</span>` : null}
              ${(it.flags || []).map((f) => {
                const [lbl, tone] = FLAG_LABELS[f] || [f, 'muted'];
                return html`<span class="pill ${tone}">${lbl}</span>`;
              })}
            </div>
          </div>
        `;
      })}
    </div>
  `);
}

export function EvalTurnDetail({ selected, noteDraft, saving, onNoteInput, onSaveReview }) {
  if (!selected) {
    return html`<div class="empty">点击左侧一条留底查看完整上下文与标评</div>`;
  }
  const fullTime = fmtDateTime(selected.createdAt, { withWeekday: true }) || '未知时间';
  return html`
    <div class="card eval-detail-head">
      <div class="msg-meta">
        <span class="mono eval-detail-time">#${selected.id}</span>
        <span class="mono eval-detail-time">${fullTime}</span>
        <span class="pill">${TRIGGER_LABELS[selected.trigger] || selected.trigger}</span>
        ${selected.trustTier ? html`<span class="pill">${selected.trustTier}</span>` : null}
        ${selected.gitCommit ? html`<span class="pill mono">${String(selected.gitCommit).slice(0, 7)}</span>` : null}
      </div>
      <div class="msg-meta mono">
        <span>模型：${selected.model}${selected.reasoningEffort ? ` (${selected.reasoningEffort})` : ''}</span>
        ${selected.brainEngine ? html`<span>引擎：${selected.brainEngine}</span>` : null}
        <span>角色：${selected.roleName || '无'}</span>
      </div>
    </div>

    <div class="card">
      <h3>人工标评（记录是否出现抗拒 / 出戏 / 错字）</h3>
      <div class="topbar-group">
        ${REVIEW_TAGS.map((tag) => html`
          <button
            class="btn ${selected.reviewTag === tag.id ? 'primary' : ''}"
            disabled=${saving}
            onClick=${() => onSaveReview(selected.reviewTag === tag.id ? '' : tag.id)}
          >${tag.label}</button>
        `)}
      </div>
      <div style="display:flex;gap:8px">
        <input
          style="flex:1"
          placeholder="写一句复盘备注（例如：遇到某类输入开始讲大道理）…"
          value=${noteDraft}
          onInput=${(e) => onNoteInput(e.target.value)}
        />
        <button class="btn" disabled=${saving} onClick=${() => onSaveReview(selected.reviewTag, noteDraft)}>
          保存备注
        </button>
      </div>
    </div>

    <div class="card">
      <h3>输入内容（${TRIGGER_LABELS[selected.trigger] || selected.trigger} · 角色：${selected.roleName || '无'}）</h3>
      <div class="pre-box">${selected.promptPreview}</div>
    </div>

    <div class="card">
      <h3>模型回复（stop=${selected.stopReason || 'n/a'}）</h3>
      <div class="pre-box">${selected.assistantText || '（空回复）'}</div>
      ${selected.errorText ? html`<div class="error-banner">${selected.errorText}</div>` : null}
    </div>

    ${selected.thinkingText
      ? html`
        <div class="card">
          <h3>思考过程</h3>
          <div class="pre-box mono" style="font-size:12px">${selected.thinkingText}</div>
        </div>`
      : null}

    ${selected.toolCalls?.length
      ? html`
        <div class="card">
          <h3>工具调用（${selected.toolCalls.length}）</h3>
          <div class="pre-box mono" style="font-size:12px">${JSON.stringify(selected.toolCalls, null, 2)}</div>
        </div>`
      : null}

    <div class="card">
      <h3>耗时与用量</h3>
      <div class="msg-meta mono">
        <span>耗时 ${selected.durationMs}ms</span>
        <span>输入 ${selected.usage?.inputTokens || 0}</span>
        <span>缓存 ${selected.usage?.cachedReadTokens || 0}</span>
        <span>输出 ${selected.usage?.outputTokens || 0}</span>
        <span>思考 ${selected.usage?.reasoningTokens || 0}</span>
        <span>折算 ${fmtCost(selected.usage?.costUsdTicks)}</span>
      </div>
    </div>
  `;
}

export function EvalPanel({ onError, initialId }) {
  const [items, setItems] = useState([]);
  const [stats, setStats] = useState({ totalTurns: 0, byModel: [] });
  const [selectedId, setSelectedId] = useState(null);
  const [filter, setFilter] = useState({ model: '', trigger: '', flag: '', reviewTag: '', q: '' });
  const [noteDraft, setNoteDraft] = useState('');
  const [saving, setSaving] = useState(false);

  async function load(nextFilter = filter, id = null) {
    const qs = new URLSearchParams();
    if (nextFilter.model) qs.set('model', nextFilter.model);
    if (nextFilter.trigger) qs.set('trigger', nextFilter.trigger);
    if (nextFilter.flag) qs.set('flag', nextFilter.flag);
    if (nextFilter.reviewTag) qs.set('reviewTag', nextFilter.reviewTag);
    if (nextFilter.q.trim()) qs.set('q', nextFilter.q.trim());
    qs.set('limit', '100');
    if (id) qs.set('id', String(id));
    try {
      const data = await apiFetch(`/api/eval/turns?${qs.toString()}`);
      setItems(data.items || []);
      setStats(data.stats || { totalTurns: 0, byModel: [] });
      if (data.items?.length && !data.items.some((x) => x.id === selectedId)) {
        setSelectedId(data.items[0].id);
        setNoteDraft(data.items[0].reviewNote || '');
      }
    } catch (err) {
      onError(err.message);
    }
  }

  useEffect(() => { load(filter, initialId); }, [initialId]);

  const selected = items.find((x) => x.id === selectedId) || null;

  function selectItem(item) {
    setSelectedId(item.id);
    setNoteDraft(item.reviewNote || '');
  }

  async function saveReview(reviewTag, reviewNote = noteDraft) {
    if (!selected) return;
    setSaving(true);
    try {
      const res = await apiFetch('/api/eval/review', {
        method: 'POST',
        body: { id: selected.id, reviewTag, reviewNote },
      });
      setItems((prev) => prev.map((it) => (it.id === selected.id ? res.item : it)));
      if (res.stats) setStats(res.stats);
    } catch (err) {
      onError(err.message);
    } finally {
      setSaving(false);
    }
  }

  function exportJsonl() {
    const qs = new URLSearchParams({ token: getToken() });
    if (filter.model) qs.set('model', filter.model);
    if (filter.flag) qs.set('flag', filter.flag);
    if (filter.reviewTag) qs.set('reviewTag', filter.reviewTag);
    if (filter.q.trim()) qs.set('q', filter.q.trim());
    window.open(`/api/eval/export.jsonl?${qs.toString()}`, '_blank');
  }

  return html`
    <div class="eval-wrap">
      <div class="stats-strip">
        <div class="stat-card">
          <div class="title"><span>总留底轮数</span><span class="mono">${stats.totalTurns}</span></div>
          <div class="sub">自动存于 SQLite，支持按模型/抗拒筛选</div>
        </div>
        ${(stats.byModel || []).map((m) => {
          const cacheRate = m.totalInputTokens > 0
            ? Math.round((m.totalCachedTokens / (m.totalInputTokens + m.totalCachedTokens)) * 100)
            : 0;
          return html`
            <div class="stat-card">
              <div class="title">
                <span class="mono">${m.model}</span>
                <span>$${m.totalCostUsd.toFixed(4)}</span>
              </div>
              <div class="sub">
                ${m.turns} 轮 · 均 ${(m.avgDurationMs / 1000).toFixed(1)}s · 缓存 ${cacheRate}%
              </div>
              <div class="sub">
                疑似抗拒 ${m.refusalFlagged} · 人工标抗拒 ${m.reviewedRefusal}
              </div>
            </div>
          `;
        })}
      </div>

      <div class="filter-bar">
        <select value=${filter.model} onChange=${(e) => { const n = { ...filter, model: e.target.value }; setFilter(n); load(n); }}>
          <option value="">全部模型</option>
          ${(stats.byModel || []).map((m) => html`<option value=${m.model}>${m.model}</option>`)}
        </select>
        <select value=${filter.trigger} onChange=${(e) => { const n = { ...filter, trigger: e.target.value }; setFilter(n); load(n); }}>
          <option value="">全部触发源</option>
          ${Object.entries(TRIGGER_LABELS).map(([k, lbl]) => html`<option value=${k}>${lbl}</option>`)}
        </select>
        <select value=${filter.flag} onChange=${(e) => { const n = { ...filter, flag: e.target.value }; setFilter(n); load(n); }}>
          <option value="">全部自动标记</option>
          ${Object.entries(FLAG_LABELS).map(([k, [lbl]]) => html`<option value=${k}>${lbl}</option>`)}
        </select>
        <select value=${filter.reviewTag} onChange=${(e) => { const n = { ...filter, reviewTag: e.target.value }; setFilter(n); load(n); }}>
          <option value="">全部人工标评</option>
          ${REVIEW_TAGS.map((t) => html`<option value=${t.id}>${t.label}</option>`)}
        </select>
        <input
          placeholder="搜索输入、回复或备注…"
          value=${filter.q}
          onInput=${(e) => setFilter({ ...filter, q: e.target.value })}
          onKeyDown=${(e) => { if (e.key === 'Enter') load(); }}
        />
        <button class="btn" onClick=${() => load()}>刷新</button>
        <button class="btn" style="margin-left:auto" onClick=${exportJsonl}>导出 JSONL</button>
      </div>

      <div class="eval-split">
        <div class="eval-list">
          <${EvalTurnList} items=${items} selectedId=${selectedId} onSelect=${selectItem} />
        </div>

        <div class="eval-detail">
          <${EvalTurnDetail}
            selected=${selected}
            noteDraft=${noteDraft}
            saving=${saving}
            onNoteInput=${setNoteDraft}
            onSaveReview=${saveReview}
          />
        </div>
      </div>
    </div>
  `;
}
