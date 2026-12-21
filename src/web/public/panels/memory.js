import { preview } from './personal-life.js';
import { h } from 'preact';
import { useEffect, useState, useRef } from 'preact/hooks';
import htm from 'htm';
import { apiFetch } from '../api.js';

const html = htm.bind(h);

const KIND_GROUPS = [
  { kind: 'self', label: '自我笔记' },
  { kind: 'scope', label: '群聊 / 私聊' },
  { kind: 'person', label: '人物备注' },
  { kind: 'diary', label: '月度记录' },
];

const TEXT_ENCODER = new TextEncoder();

function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  return n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;
}

function fmtDateTime(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function ScopePreview({ doc, text }) {
  return html`<article class="paper">
    ${doc.filtered && html`<div class="msg-meta">场合预览 · ${doc.filtered} ${doc.kind === 'person' ? ' · 共同基础印象与当前场合小节' : ''}</div>`}
    ${text ? preview(text) : '暂无内容'}
  </article>`;
}

export function MemoryPanel({ statusData, onRefresh, onError }) {
  const [editing, setEditing] = useState(false);
  const request = useRef(0);
  const [docs, setDocs] = useState([]);
  const [selectedTarget, setSelectedTarget] = useState('');
  const [activeDoc, setActiveDoc] = useState(null);
  const [editText, setEditText] = useState('');
  const [newTargetInput, setNewTargetInput] = useState('');
  const [query, setQuery] = useState('');
  const [sources, setSources] = useState([]);
  const [scopeFilter, setScopeFilter] = useState('');
  const [searchResult, setSearchResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const memStatus = statusData?.memory || null;
  const enabled = Boolean(memStatus?.enabled);
  const liveBytes = TEXT_ENCODER.encode(editText).length;
  const isDirty = Boolean(activeDoc && editText !== activeDoc.content);
  const titleByTarget = Object.fromEntries(docs.filter((d) => d.title).map((d) => [d.target, d.title]));
  const activeTitle = activeDoc ? (activeDoc.title || titleByTarget[activeDoc.target] || '') : '';

  useEffect(() => {
    if (!isDirty) return;
    const warn = event => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [isDirty]);

  async function loadIndex(keepSelection = true, saved = false, scope = scopeFilter.trim()) {
    try {
      const res = await apiFetch('/api/memory/index?admin=1&scope=' + encodeURIComponent(scope));
      setSources(res?.result?.sources || []);
      const items = res?.result?.items || [];
      setDocs(items);
      if (!keepSelection || !selectedTarget || !items.some(d => d.target === selectedTarget)) {
        const first = items.find(d => d.kind === 'self')?.target || items[0]?.target || '';
        if (first) await openTarget(first, saved, scope);
        else { setActiveDoc(null); setSelectedTarget(''); setEditText(''); }
      }
    } catch (err) {
      onError(err.message);
    }
  }

  async function openTarget(target, saved = false, scope = scopeFilter.trim()) {
    const clean = String(target || '').trim();
    if (!clean || (!saved && isDirty && !window.confirm('放弃当前未保存的编辑？'))) return;
    const id = ++request.current;
    setNotice('');
    try {
      const res = await apiFetch('/api/memory/read', {
        method: 'POST',
        body: { target: clean, admin: true, scope: scope || undefined },
      });
      const doc = res?.result;
      if (!doc || id !== request.current) return;
      doc.filtered = scope;
      setEditing(!doc.found && !doc.filtered);
      setSelectedTarget(doc.target);
      setActiveDoc(doc);
      setEditText(doc.content || '');
    } catch (err) {
      onError(err.message);
    }
  }

  useEffect(() => {
    loadIndex(false);
  }, []);

  async function toggleEnabled(nextEnabled) {
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/memory/config', {
        method: 'POST',
        body: { enabled: nextEnabled },
      });
      await onRefresh();
      setNotice(nextEnabled ? '已启用本地长期记忆（MCP 工具已放行）' : '已关闭本地长期记忆（MCP 读写暂停，控制台仍可查看编辑）');
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function rebuildIndex() {
    setBusy(true);
    setNotice('');
    try {
      const res = await apiFetch('/api/memory/reindex', { method: 'POST' });
      await onRefresh();
      await loadIndex(true);
      setNotice(`已完成 FTS5 全文索引重建（共 ${res.docCount ?? 0} 篇文档）`);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function runSearch() {
    const q = query.trim();
    if (!q) {
      setSearchResult(null);
      return;
    }
    setBusy(true);
    setNotice('');
    try {
      const res = await apiFetch('/api/memory/search', {
        method: 'POST',
        body: {
          query: q,
          scope: scopeFilter.trim() || undefined,
          limit: 15,
          admin: true,
        },
      });
      setSearchResult(res?.result || { query: q, scope: scopeFilter.trim(), hits: [] });
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveDoc() {
    if (!activeDoc || activeDoc.filtered) return;
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/memory/write', {
        method: 'POST',
        body: { target: activeDoc.target, content: editText },
      });
      await onRefresh();
      await loadIndex(true);
      await openTarget(activeDoc.target, true);
      setNotice(`已保存 ${activeDoc.relPath} 并更新索引`);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function deleteDoc() {
    if (!activeDoc || !activeDoc.found) return;
    if (!window.confirm(`确定删除长期记忆文件 ${activeDoc.relPath} 吗？删除后无法在页面直接恢复。`)) return;
    setBusy(true);
    setNotice('');
    try {
      const removedPath = activeDoc.relPath;
      await apiFetch('/api/memory/delete', {
        method: 'POST',
        body: { target: activeDoc.target },
      });
      setActiveDoc(null);
      setSelectedTarget('');
      setEditText('');
      await onRefresh();
      await loadIndex(false, true);
      setNotice(`已删除 ${removedPath}`);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenNewTarget() {
    const clean = newTargetInput.trim();
    if (!clean) return;
    await openTarget(clean);
    setNewTargetInput('');
  }

  return html`<div class="runtime-wrap">
    <div class="runtime-grid stack">
      ${notice && html`<div class="ok-banner">${notice}</div>`}
      <div class="search-line">
        <input placeholder="搜索记忆…" value=${query} onInput=${e => setQuery(e.target.value)}
          onKeyDown=${e => { if (!e.isComposing && e.key === 'Enter') runSearch(); }} />
        <input placeholder="范围（可选）" title="self / group:群号 / private:QQ号" value=${scopeFilter}
          onInput=${e => setScopeFilter(e.target.value)} onKeyDown=${e => { if (!e.isComposing && e.key === 'Enter') runSearch(); }} />
        <button class="btn" disabled=${busy || isDirty} onClick=${() => {setSearchResult(null); loadIndex(false);}}>按场合查看</button>
        <button class="btn primary" disabled=${busy || !query.trim()} onClick=${runSearch}>搜索</button>
        ${(searchResult || scopeFilter || activeDoc?.filtered) && html`<button class="btn" disabled=${busy || isDirty} onClick=${() => { setSearchResult(null); setQuery(''); setScopeFilter(''); loadIndex(false, false, ''); }}>清空</button>`}
        <button class="btn" disabled=${busy || isDirty} onClick=${() => { onRefresh(); loadIndex(false); }}>刷新</button>
      </div>
      <details><summary>整理来源（${sources.length}）</summary>${sources.map(row => html`<div class="msg-meta">${row.sourceKey} · ${fmtDateTime(row.updatedAt)}</div>`)}</details>
      <section class="library">
        <div class="directory">
          <div class="topbar-group">
            <input style="flex:1" placeholder="新建或打开，如 self" title="self、group:群号、private:QQ号、person:QQ号、diary:YYYY-MM"
              value=${newTargetInput} onInput=${e => setNewTargetInput(e.target.value)}
              onKeyDown=${e => { if (e.key === 'Enter' && !e.isComposing && !busy) handleOpenNewTarget(); }}/>
            <button class="btn sm" disabled=${busy || !newTargetInput.trim()} onClick=${handleOpenNewTarget}>打开</button>
          </div>
          ${searchResult ? html`<h4>匹配结果 · ${searchResult.hits.length}</h4>
            ${searchResult.hits.map(hit => html`<button class="file-link" disabled=${busy}
              aria-current=${selectedTarget === hit.target ? 'true' : null} onClick=${() => openTarget(hit.target)}>
              ${titleByTarget[hit.target] || hit.relPath}<small>${hit.snippets?.join(' … ')}</small></button>`)}`
          : KIND_GROUPS.map(grp => {
            const list = docs.filter(d => d.kind === grp.kind);
            return html`<details key=${grp.kind} open=${grp.kind === 'self' || activeDoc?.kind === grp.kind}>
              <summary>${grp.label} · ${list.length}</summary>
              ${list.map(d => html`<button class="file-link" title=${d.target} disabled=${busy}
                aria-current=${selectedTarget === d.target ? 'true' : null} onClick=${() => openTarget(d.target)}>
                ${d.title || d.target}
                ${d.softLimitBytes > 0 && d.bytes > d.softLimitBytes && html`<small class="over-limit">超过建议大小</small>`}
              </button>`)}
            </details>`;
          })}
        </div>
        <div class="reader" key=${selectedTarget}>
          ${activeDoc ? html`
            <div class="spread">
              <h3>${activeTitle || activeDoc.relPath}</h3>
              <div class="topbar-group">
                ${editing ? html`
                  <button class="btn primary" disabled=${busy || !isDirty} onClick=${saveDoc}>保存</button>
                  <button class="btn" disabled=${busy} onClick=${() => { setEditText(activeDoc.content || ''); setEditing(false); }}>取消</button>
                  ${activeDoc.found && html`<button class="btn danger" disabled=${busy} onClick=${deleteDoc}>删除</button>`}`
                : html`<button class="btn" disabled=${!!activeDoc.filtered} onClick=${() => setEditing(true)}>编辑</button>`}
              </div>
            </div>
            <div class="msg-meta">
              ${activeTitle && activeDoc.relPath}　${fmtBytes(liveBytes)}
              ${activeDoc.softLimitBytes > 0 && ' / 建议 ' + fmtBytes(activeDoc.softLimitBytes)}
              ${activeDoc.found ? ' · 更新于 ' + fmtDateTime(activeDoc.updatedAt) : ' · 保存后创建'}
              ${isDirty && html`<span class="pill warn">未保存</span>`}
            </div>
            ${editing ? html`<textarea class="mono" data-unsaved=${isDirty ? "true" : null} disabled=${busy} value=${editText}
              placeholder="使用 Markdown 编写记忆…" onInput=${e => setEditText(e.target.value)}/>`
              : html`<${ScopePreview} doc=${activeDoc} text=${editText}/>`}`
            : html`<div class="empty">选择或新建一篇记忆</div>`}
        </div>
      </section>
      <details class="maintenance">
        <summary>记忆工具${enabled ? '已开启' : '已关闭'}　·　${memStatus?.docCount ?? docs.length} 篇　·　${fmtBytes(memStatus?.totalBytes)}</summary>
        <div class="spread">
          <label><input type="checkbox" checked=${enabled} disabled=${busy} onChange=${e => toggleEnabled(e.target.checked)} /> 允许角色读写长期记忆</label>
          <button class="btn" disabled=${busy} onClick=${rebuildIndex}>重建全文索引</button>
        </div>
      </details>
    </div>
  </div>`;
}
