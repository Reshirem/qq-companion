import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch } from '../api.js';

const html = htm.bind(h);

const EMPTY_DRAFT = {
  id: '',
  userIds: '',
  name: '',
  aliases: '',
  relation: '',
  impression: '',
  confirmed: true,
  isNew: true,
};

export function PeoplePanel({ onRefresh, onError }) {
  const [listData, setListData] = useState({ items: [], total: 0, totalAll: 0, namedCount: 0, confirmedCount: 0, legacyImport: { available: false, count: 0 } });
  const [query, setQuery] = useState('');
  const [onlyNamed, setOnlyNamed] = useState(true);
  const [confirmedOnly, setConfirmedOnly] = useState(false);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [mergeTargetId, setMergeTargetId] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  async function loadPeople(overrides = {}) {
    const q = overrides.query !== undefined ? overrides.query : query;
    const named = overrides.onlyNamed !== undefined ? overrides.onlyNamed : onlyNamed;
    const conf = overrides.confirmedOnly !== undefined ? overrides.confirmedOnly : confirmedOnly;
    try {
      const qs = new URLSearchParams({ limit: '120' });
      if (q.trim()) qs.set('q', q.trim());
      if (named) qs.set('onlyNamed', 'true');
      if (conf) qs.set('confirmedOnly', 'true');
      const data = await apiFetch(`/api/people?${qs}`);
      setListData(data);
    } catch (err) {
      onError(err.message);
    }
  }

  useEffect(() => { loadPeople(); }, [onlyNamed, confirmedOnly]);

  function selectPerson(p) {
    setDraft({
      id: p.id,
      userIds: (p.userIds || []).join(', '),
      name: p.name || '',
      aliases: (p.aliases || []).join(', '),
      relation: p.relation || '',
      impression: p.impression || '',
      confirmed: Boolean(p.confirmed),
      qqNickname: p.qqNickname || '',
      groupCards: p.groupCards || {},
      source: p.source || 'auto',
      seenCount: p.seenCount || 0,
      isNew: false,
    });
    setMergeTargetId('');
    setNotice('');
  }

  async function savePerson() {
    setBusy(true);
    setNotice('');
    try {
      const res = await apiFetch('/api/people/save', {
        method: 'POST',
        body: {
          id: draft.isNew ? undefined : draft.id,
          userIds: draft.userIds,
          name: draft.name,
          aliases: draft.aliases,
          relation: draft.relation,
          impression: draft.impression,
          confirmed: draft.confirmed,
        },
      });
      await loadPeople();
      await onRefresh();
      if (res.person) selectPerson(res.person);
      setNotice('人物档案已保存');
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function deletePerson(id, label) {
    if (!confirm(`确定删除人物档案「${label}」吗？`)) return;
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/people/delete', { method: 'POST', body: { id } });
      if (draft.id === id) setDraft(EMPTY_DRAFT);
      await loadPeople();
      await onRefresh();
      setNotice(`已删除人物档案「${label}」`);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function mergeIntoTarget() {
    if (!draft.id || !mergeTargetId) return;
    setBusy(true);
    setNotice('');
    try {
      const res = await apiFetch('/api/people/merge', {
        method: 'POST',
        body: { targetId: mergeTargetId, sourceId: draft.id },
      });
      await loadPeople();
      await onRefresh();
      if (res.person) selectPerson(res.person);
      setNotice('已合并两个人物档案');
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function importLegacy() {
    setBusy(true);
    setNotice('');
    try {
      const res = await apiFetch('/api/people/import-legacy', { method: 'POST', body: {} });
      await loadPeople();
      await onRefresh();
      setNotice(`导入完成：新增 ${res.imported} 条、补全 ${res.updated} 条、跳过 ${res.skipped} 条（现共 ${res.total} 条）`);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const items = listData.items || [];
  const legacy = listData.legacyImport || { available: false, count: 0 };

  return html`
    <div class="runtime-wrap">
      <div class="runtime-grid">
        ${notice ? html`<div class="ok-banner" style="grid-column:1 / -1">${notice}</div>` : null}

        <div class="card" style="grid-column:1 / -1">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
            <h3>人物画像库（qq-people · 以 QQ 号为主键，读历史自动附带给模型认人）</h3>
            <div class="msg-meta mono">
              <span>总计 ${listData.totalAll ?? 0}</span>
              <span>已建档 ${listData.namedCount ?? 0}</span>
              <span>已锁定 ${listData.confirmedCount ?? 0}</span>
            </div>
          </div>

          <div class="topbar-group">
            <input
              style="flex:1;min-width:220px"
              placeholder="按 QQ 号、常用称呼、外号、群名片、关系或印象检索…"
              value=${query}
              onInput=${(e) => setQuery(e.target.value)}
              onKeyDown=${(e) => { if (e.key === 'Enter') loadPeople(); }}
            />
            <button class="btn primary" disabled=${busy} onClick=${() => loadPeople()}>搜索</button>
            <button class="btn" disabled=${busy} onClick=${() => { setDraft(EMPTY_DRAFT); setNotice(''); }}>+ 新建人物</button>
            ${legacy.available ? html`
              <button class="btn" disabled=${busy} onClick=${importLegacy}>
                从 qq-bridge 一键导入 (${legacy.count} 条)
              </button>
            ` : null}
          </div>

          <div class="check-row">
            <label>
              <input type="checkbox" checked=${onlyNamed} onChange=${(e) => setOnlyNamed(e.target.checked)} />
              仅看有称呼/外号/关系/印象的熟人
            </label>
            <label>
              <input type="checkbox" checked=${confirmedOnly} onChange=${(e) => setConfirmedOnly(e.target.checked)} />
              仅看已锁定档案
            </label>
          </div>
        </div>

        <div class="card">
          <h3>人物列表（显示 ${items.length}/${listData.total ?? 0}）</h3>
          ${!items.length
            ? html`<div class="empty">暂无匹配的人物档案。可取消勾选「仅看熟人」，或从 qq-bridge 一键导入旧档案。</div>`
            : html`
              <div class="role-grid" style="max-height:540px;overflow:auto">
                ${items.map((p) => html`
                  <div class="role-btn ${draft.id === p.id ? 'active' : ''}" onClick=${() => selectPerson(p)}>
                    <div style="min-width:0">
                      <div style="font-weight:500">
                        ${p.name || p.qqNickname || p.userIds?.[0] || p.id}
                        ${listData.ownerQQ && p.userIds?.includes(listData.ownerQQ) ? html` <span class="pill ok">号主</span>` : null}
                        ${p.confirmed ? html` <span class="pill">已锁</span>` : null}
                      </div>
                      <div class="mono" style="font-size:12px;color:var(--muted)">
                        QQ: ${(p.userIds || []).join(', ')}${p.aliases?.length ? ` · 外号: ${p.aliases.slice(0, 4).join(' / ')}` : ''}
                      </div>
                      ${p.relation ? html`<div style="font-size:12px;color:var(--muted)">关系：${p.relation}</div>` : null}
                    </div>
                  </div>
                `)}
              </div>
            `}
        </div>

        <div class="card">
          <h3>${draft.isNew ? '新建人物档案' : `编辑档案：${draft.name || draft.qqNickname || draft.id}`}</h3>
          <label class="field">
            <span>绑定 QQ 号（支持多号逗号分隔，用于识别同一人的大小号）</span>
            <input class="mono" placeholder="例如 123456789" value=${draft.userIds} onInput=${(e) => setDraft({ ...draft, userIds: e.target.value })} />
          </label>
          <div class="form-grid">
            <label class="field">
              <span>常用称呼（name）</span>
              <input placeholder="例如 哥哥 / 小明" value=${draft.name} onInput=${(e) => setDraft({ ...draft, name: e.target.value })} />
            </label>
            <label class="field">
              <span>外号 / 别名（逗号分隔）</span>
              <input placeholder="例如 龙獭, 獭獭" value=${draft.aliases} onInput=${(e) => setDraft({ ...draft, aliases: e.target.value })} />
            </label>
          </div>
          <label class="field">
            <span>关系定位（relation）</span>
            <input placeholder="例如 哥哥 / 同好群画师" value=${draft.relation} onInput=${(e) => setDraft({ ...draft, relation: e.target.value })} />
          </label>
          <label class="field">
            <span>稳定印象（impression，仅记「他是谁」，不写跨群私密）</span>
            <textarea rows="3" placeholder="一两句稳定印象…" value=${draft.impression} onInput=${(e) => setDraft({ ...draft, impression: e.target.value })}></textarea>
          </label>
          <div class="check-row">
            <label>
              <input type="checkbox" checked=${draft.confirmed} onChange=${(e) => setDraft({ ...draft, confirmed: e.target.checked })} />
              锁定已填字段（防止模型调用 qq_update_person 覆盖你的手动设定）
            </label>
          </div>

          ${!draft.isNew && Object.keys(draft.groupCards || {}).length ? html`
            <div style="font-size:12px;color:var(--muted)">
              已观察群名片：
              ${Object.entries(draft.groupCards).slice(0, 6).map(([gk, v]) => `${gk}=${v.card}`).join(' · ')}
            </div>
          ` : null}

          <div class="topbar-group">
            <button class="btn primary" disabled=${busy || !draft.userIds.trim()} onClick=${savePerson}>保存档案</button>
            ${!draft.isNew ? html`
              <button class="btn danger" disabled=${busy} onClick=${() => deletePerson(draft.id, draft.name || draft.userIds)}>删除</button>
            ` : null}
          </div>

          ${!draft.isNew && items.length > 1 ? html`
            <div style="border-top:1px solid var(--border);padding-top:10px;display:flex;flex-direction:column;gap:8px">
              <span style="font-size:12px;color:var(--muted)">将当前档案合并进另一个档案（合并 QQ 号、外号与群名片）：</span>
              <div class="topbar-group">
                <select style="flex:1" value=${mergeTargetId} onChange=${(e) => setMergeTargetId(e.target.value)}>
                  <option value="">选择合并目标档案…</option>
                  ${items.filter((p) => p.id !== draft.id).slice(0, 80).map((p) => html`
                    <option value=${p.id}>${p.name || p.qqNickname || p.userIds?.[0]} (${p.userIds?.[0]})</option>
                  `)}
                </select>
                <button class="btn sm" disabled=${busy || !mergeTargetId} onClick=${mergeIntoTarget}>执行合并</button>
              </div>
            </div>
          ` : null}
        </div>
      </div>
    </div>
  `;
}
