import { profileLabel } from './channels.js';
import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch } from '../api.js';

const html = htm.bind(h);

function fmtKb(bytes) {
  const n = Number(bytes) || 0;
  return n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;
}

export function RuntimePanel({ statusData, onRefresh, onError }) {
  const [promptPreview, setPromptPreview] = useState(null);
  const [resetOnSwitch, setResetOnSwitch] = useState(false);
  const [busy, setBusy] = useState(false);

  const rt = statusData?.runtime;
  const roles = statusData?.roles || [];
  const anchor = statusData?.identityAnchor || {};

  const [anchorRole, setAnchorRole] = useState(anchor.lockedRoleName || '');
  const [anchorOwner, setAnchorOwner] = useState(anchor.ownerQQ || '');
  const [anchorRel, setAnchorRel] = useState(anchor.ownerRelationSummary || '');

  useEffect(() => {
    setAnchorRole(anchor.lockedRoleName || '');
    setAnchorOwner(anchor.ownerQQ || '');
    setAnchorRel(anchor.ownerRelationSummary || '');
  }, [anchor.lockedRoleName, anchor.ownerQQ, anchor.ownerRelationSummary]);

  async function loadPrompt() {
    try {
      setPromptPreview(await apiFetch('/api/prompt'));
    } catch (err) {
      onError(err.message);
    }
  }

  useEffect(() => { loadPrompt(); }, [rt?.roleName, rt?.engine]);

  async function saveAnchor() {
    setBusy(true);
    try {
      await apiFetch('/api/identity-anchor', {
        method: 'POST',
        body: {
          lockedRoleName: anchorRole.trim(),
          ownerQQ: anchorOwner.trim(),
          ownerRelationSummary: anchorRel.trim(),
        },
      });
      await onRefresh();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function switchRole(roleName) {
    setBusy(true);
    try {
      await apiFetch('/api/runtime/role', {
        method: 'POST',
        body: { activeRole: roleName, resetSession: resetOnSwitch },
      });
      await onRefresh();
      await loadPrompt();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function resetSession() {
    setBusy(true);
    try {
      await apiFetch('/api/runtime/session/reset', { method: 'POST' });
      await onRefresh();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const meta = statusData?.promptMeta || { coreBytes: 0, roleBytes: 0, baseRoleBytes: 0, extendedRoleBytes: 0, hasExtendedRole: false };

  return html`
    <div class="runtime-wrap">
      <div class="runtime-grid">
        <div class="card">
          <h3>前台主脑</h3>
          <div class="msg-meta" style="margin-bottom:8px">
            <span class="pill ${rt?.state === 'ready' ? 'ok' : rt?.state === 'error' ? 'danger' : 'warn'}">
              ${rt?.engine || 'grok'} · ${rt?.state || 'unknown'}
            </span>
            <span class="pill mono">Trust：${rt?.trustTier || 'trusted'}</span>
            <span class="pill mono">Git：${rt?.gitCommit || '-'}</span>
            <span class="pill mono">RoleHash：${rt?.roleHash || '-'}</span>
          </div>
          <div class="msg-meta mono">Session：${rt?.sessionId || '（未创建）'}</div>
          <div class="msg-meta mono">
            上下文：${rt?.context?.tokens > 0 ? `${(rt.context.tokens / 1000).toFixed(1)}k tokens` : '尚无统计'}
            ${rt?.context?.chatMessages ? `（${rt.context.chatMessages} 条消息）` : ''}
          </div>
          ${rt?.lastError ? html`<div class="error-banner">${rt.lastError}</div>` : null}

          <div class="mono">${profileLabel(rt)}</div>
          <div class="topbar-group">
            <a class="btn primary" href="#/settings/routing/foreground">配置前台模型</a>
            <button class="btn" disabled=${busy || rt?.state === 'busy'} onClick=${resetSession}>重置新建会话</button>
          </div>
        </div>

        <div class="card">
          <h3>身份锚点</h3>
          <div class="msg-meta" style="margin-bottom:8px">
            AI 可自主演进角色细节、工具与源码，但无法越权改写下方核心身份锚点。
          </div>
          <div style="display:grid;gap:8px">
            <label>锁定角色名<input value=${anchorRole} onInput=${(e) => setAnchorRole(e.target.value)} placeholder="留空表示不锁角色切换" /></label>
            <label>锁定号主 QQ<input value=${anchorOwner} onInput=${(e) => setAnchorOwner(e.target.value)} placeholder="与 QQ 配置 ownerQQ 一致" /></label>
            <label>核心关系锚点（≤200字）<textarea rows="2" value=${anchorRel} onInput=${(e) => setAnchorRel(e.target.value)} placeholder="例如：角色与号主的固定归属与核心关系"></textarea></label>
            <button class="btn" disabled=${busy} onClick=${saveAnchor}>更新最小身份锚点</button>
          </div>
          <hr style="margin:12px 0;opacity:0.2" />
          <div class="msg-meta">
            core.md：${fmtKb(meta.coreBytes)} · 活跃角色：${rt?.roleName || '无'}
            ${rt?.roleName ? `（基础 ${fmtKb(meta.baseRoleBytes)}${meta.hasExtendedRole ? ` + 扩展 ${fmtKb(meta.extendedRoleBytes)}` : ''}）` : ''}
          </div>
        </div>

        <div class="card" style="grid-column: 1 / -1">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px">
            <h3>角色卡切换（目录：${statusData?.config?.rolesDir || ''}）</h3>
            <label class="msg-meta" style="cursor:pointer">
              <input type="checkbox" checked=${resetOnSwitch} onChange=${(e) => setResetOnSwitch(e.target.checked)} />
              切换角色卡时顺便新开会话
            </label>
          </div>
          <div class="role-grid">
            <button class="role-btn ${!rt?.roleName ? 'active' : ''}" disabled=${busy || rt?.state === 'busy'} onClick=${() => switchRole('')}>
              <span>不使用角色卡（仅 core.md）</span>
              <span class="pill">基线</span>
            </button>
            ${roles.map((r) => html`
              <button class="role-btn ${rt?.roleName === r.name ? 'active' : ''}" disabled=${busy || rt?.state === 'busy'} onClick=${() => switchRole(r.name)}>
                <span>${r.name}</span>
                <span class="pill mono">
                  ${r.hasExtended ? `基础 ${fmtKb(r.baseBytes)} + 扩展 ${fmtKb(r.extendedBytes)}` : `基础 ${fmtKb(r.baseBytes ?? r.bytes)}`}
                </span>
              </button>
            `)}
          </div>
        </div>

        <div class="card" style="grid-column: 1 / -1">
          <h3>系统提示词</h3>
          <details class="msg-details">
            <summary>展开查看完整提示词（共 ${promptPreview?.prompt?.length || 0} 字符）</summary>
            <pre>${promptPreview?.prompt || ''}</pre>
          </details>
        </div>
      </div>
    </div>
  `;
}
