import { h } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch, FLAG_LABELS, fmtCost, fmtTime, REVIEW_TAGS } from '../api.js';

const html = htm.bind(h);

function fmtTokens(n) {
  const num = Number(n) || 0;
  if (num <= 0) return '-';
  return num >= 1000 ? `${(num / 1000).toFixed(1)}k` : String(num);
}

export function ChatPanel({ runtime, turns, liveTurn, onRefresh, onError }) {
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [resetting, setResetting] = useState(false);
  const scrollRef = useRef(null);
  const isBusy = runtime?.state === 'busy' || runtime?.state === 'starting' || sending || resetting;

  const chatTurns = [...turns].reverse();

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chatTurns.length, liveTurn?.text?.length, liveTurn?.thinking?.length]);

  async function handleSend() {
    const text = input.trim();
    if (!text || isBusy) return;
    setInput('');
    setSending(true);
    try {
      await apiFetch('/api/chat', { method: 'POST', body: { text } });
      await onRefresh();
    } catch (err) {
      onError(err.message);
    } finally {
      setSending(false);
    }
  }

  async function handleCancel() {
    try {
      await apiFetch('/api/chat/cancel', { method: 'POST' });
    } catch (err) {
      onError(err.message);
    }
  }

  async function handleCompact() {
    if (isBusy) return;
    setSending(true);
    try {
      await apiFetch('/api/chat/compact', { method: 'POST', body: {} });
      await onRefresh();
    } catch (err) {
      onError(err.message);
    } finally {
      setSending(false);
    }
  }

  async function handleQuickReview(turnId, reviewTag) {
    try {
      await apiFetch('/api/eval/review', { method: 'POST', body: { id: turnId, reviewTag } });
      await onRefresh();
    } catch (err) {
      onError(err.message);
    }
  }

  async function handleModelChange(nextModel, nextEffort) {
    try {
      await apiFetch('/api/runtime/model', {
        method: 'POST',
        body: { model: nextModel, reasoningEffort: nextEffort },
      });
      await onRefresh();
    } catch (err) {
      onError(err.message);
    }
  }

  async function handleResetSession() {
    if (isBusy) return;
    setResetting(true);
    try {
      await apiFetch('/api/runtime/session/reset', { method: 'POST' });
      await onRefresh();
    } catch (err) {
      onError(err.message);
    } finally {
      setResetting(false);
    }
  }

  const rawModels = runtime?.availableModels || [];
  const models = runtime?.model && !rawModels.some((m) => m.id === runtime.model)
    ? [{ id: runtime.model, name: runtime.model, efforts: ['low', 'medium', 'high'] }, ...rawModels]
    : rawModels;
  const activeModelObj = models.find((m) => m.id === runtime?.model);
  const efforts = activeModelObj?.efforts || ['low', 'medium', 'high'];
  const ctx = runtime?.context || {};
  const ctxTokens = Number(ctx.tokens) || 0;
  const ctxTone = ctxTokens >= 130_000 ? 'danger' : ctxTokens >= 80_000 ? 'warn' : '';
  const ctxTitle = ctxTokens > 0
    ? [
        `当前单次上下文约 ${ctxTokens.toLocaleString()} tokens`,
        ctx.modelCalls ? `上轮 ${ctx.modelCalls} 次模型调用累计输入 ${(ctx.lastTurnInputTokens || 0).toLocaleString()}` : '',
        ctx.chatMessages ? `会话消息 ${ctx.chatMessages} 条` : '',
        ctx.lastCompaction ? `上次压缩 ${fmtTokens(ctx.lastCompaction.before)} → ${fmtTokens(ctx.lastCompaction.after)}` : '',
      ].filter(Boolean).join(' · ')
    : '尚无上下文用量（对话一轮后更新）';

  return html`
    <div class="chat-wrap">
      <div class="topbar">
        <div class="topbar-group">
          <span class="pill ${runtime?.roleName ? 'ok' : ''}">
            ${runtime?.roleName ? `角色：${runtime.roleName}` : '未选角色卡'}
          </span>
          <select
            value=${runtime?.model || 'grok-4.7'}
            disabled=${isBusy}
            onChange=${(e) => handleModelChange(e.target.value, runtime?.reasoningEffort || 'low')}
          >
            ${models.map((m) => html`<option value=${m.id}>${m.name} (${m.id})</option>`)}
          </select>
          <select
            value=${runtime?.reasoningEffort || 'low'}
            disabled=${isBusy}
            onChange=${(e) => handleModelChange(runtime?.model || 'grok-4.7', e.target.value)}
          >
            ${efforts.map((ef) => html`<option value=${ef}>思考：${ef}</option>`)}
          </select>
        </div>
        <div class="topbar-group">
          ${runtime?.sessionId
            ? html`<span class="pill mono" title="当前 ACP 会话 ID：${runtime.sessionId}">会话 ${runtime.sessionId.slice(0, 8)}</span>`
            : null}
          <span class="pill mono ${ctxTone}" title=${ctxTitle}>
            上下文 ${fmtTokens(ctxTokens)}
          </span>
          <button class="btn" disabled=${isBusy} onClick=${handleCompact} title="按生活回忆视角压缩上下文">
            压缩 /compact
          </button>
          <button class="btn" disabled=${isBusy} onClick=${handleResetSession} title="清空当前上下文并开启全新会话（历史记录仍保留在评估留底）">
            ${resetting ? '正在开启…' : '新会话'}
          </button>
        </div>
      </div>

      <div class="chat-scroll" ref=${scrollRef}>
        ${!chatTurns.length && !liveTurn
          ? html`<div class="empty">发一句话开始实测吧。每一轮都会自动留底到 SQLite，可在下方一键标评是否有抗拒反应。</div>`
          : null}

        ${chatTurns.map((t) => html`
          <div key=${t.id} style="display:contents">
          <div class="msg msg-user">
            <div class="bubble">${t.promptPreview}</div>
          </div>
          <div class="msg msg-bot">
            ${t.thinkingText
              ? html`
                <details class="msg-details">
                  <summary>思考过程（${t.thinkingText.length} 字）</summary>
                  <pre>${t.thinkingText}</pre>
                </details>`
              : null}
            ${t.toolCalls?.length
              ? html`
                <details class="msg-details">
                  <summary>工具调用（${t.toolCalls.length} 次）</summary>
                  <pre>${JSON.stringify(t.toolCalls, null, 2)}</pre>
                </details>`
              : null}
            <div class="bubble">
              ${t.assistantText || (t.errorText ? `（错误：${t.errorText}）` : (t.trigger === 'compact' ? '（上下文压缩已完成）' : '（空回复）'))}
            </div>
            <div class="msg-meta">
              <span>${fmtTime(t.createdAt)}</span>
              <span class="mono">${t.model} · ${t.reasoningEffort}</span>
              <span>${(t.durationMs / 1000).toFixed(1)}s</span>
              <span>缓存 ${t.usage?.cachedReadTokens || 0} / 输入 ${t.usage?.inputTokens || 0}</span>
              <span>${fmtCost(t.usage?.costUsdTicks)}</span>
              ${(t.flags || []).map((f) => {
                const [lbl, tone] = FLAG_LABELS[f] || [f, 'muted'];
                return html`<span class="pill ${tone}">${lbl}</span>`;
              })}
              <span style="margin-left:auto;display:inline-flex;gap:4px">
                ${REVIEW_TAGS.map((tag) => html`
                  <button
                    class="btn sm ${t.reviewTag === tag.id ? 'primary' : ''}"
                    onClick=${() => handleQuickReview(t.id, t.reviewTag === tag.id ? '' : tag.id)}
                  >${tag.label}</button>
                `)}
              </span>
            </div>
          </div>
          </div>
        `)}

        ${liveTurn
          ? html`
            <div class="msg msg-user">
              <div class="bubble">${liveTurn.promptPreview}</div>
            </div>
            <div class="msg msg-bot">
              ${liveTurn.thinking
                ? html`
                  <details class="msg-details" open>
                    <summary>思考中…</summary>
                    <pre>${liveTurn.thinking}</pre>
                  </details>`
                : null}
              ${liveTurn.tools?.length
                ? html`
                  <details class="msg-details">
                    <summary>工具执行（${liveTurn.tools.length}）</summary>
                    <pre>${JSON.stringify(liveTurn.tools, null, 2)}</pre>
                  </details>`
                : null}
              <div class="bubble">${liveTurn.text || '正在生成…'}</div>
            </div>`
          : null}
      </div>

      <div class="composer">
        <div class="composer-inner">
          <textarea
            rows="2"
            placeholder="输入消息测试角色表现（Enter 发送，Shift+Enter 换行）…"
            value=${input}
            onInput=${(e) => setInput(e.target.value)}
            onKeyDown=${(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleSend();
              }
            }}
          ></textarea>
          ${isBusy
            ? html`<button class="btn danger" onClick=${handleCancel}>中止</button>`
            : html`<button class="btn primary" disabled=${!input.trim()} onClick=${handleSend}>发送</button>`}
        </div>
      </div>
    </div>
  `;
}
