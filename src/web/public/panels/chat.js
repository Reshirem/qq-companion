import { ToolList } from './tool-list.js';
import { engines, embeddedEffort, modelEffort } from './channels.js';
import { h } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch, FLAG_LABELS, fmtCost, fmtDateTime, REVIEW_TAGS } from '../api.js';

const html = htm.bind(h);

function fmtTokens(n) {
  const num = Number(n) || 0;
  if (num <= 0) return '-';
  return num >= 1000 ? `${(num / 1000).toFixed(1)}k` : String(num);
}

function shortModelName(model, managedPrefixes) {
  const m = String(model || '').trim();
  if (!m) return '未知模型';
  for (const prefix of managedPrefixes) {
    if (m.startsWith(prefix) && m.length > prefix.length) return m.slice(prefix.length);
  }
  return m;
}

function formatModelWithEffort(name, effort) {
  const ef = String(effort || '').trim();
  return ef ? `${name} (${ef})` : name;
}

function describeModelSwitch(prevModel, prevEffort, nextModel, nextEffort, managedPrefixes) {
  const pm = String(prevModel || '').trim();
  const nm = String(nextModel || '').trim();
  const pe = String(prevEffort || '').trim();
  const ne = String(nextEffort || '').trim();
  if (!pm || !nm) return null;
  if (pm === nm && pe === ne) return null;
  const ps = shortModelName(pm, managedPrefixes);
  const ns = shortModelName(nm, managedPrefixes);
  if (pm !== nm) {
    const leftName = ps === ns ? pm : ps;
    const rightName = ps === ns ? nm : ns;
    return `已切换模型：${formatModelWithEffort(leftName, pe)} → ${formatModelWithEffort(rightName, ne)}`;
  }
  return `已调整思考档：${ns} ${pe || '-'} → ${ne || '-'}`;
}

export function ChatPanel({
  openEval,
  statusData,
  runtime,
  turns,
  liveTurn,
  onRefresh,
  onError,
}) {
  const foreground = statusData?.config?.brain?.foreground;
  const providers = statusData?.config?.providers || [];
  const engine = runtime?.engine || foreground?.engine;
  const grok = engine === 'grok';
  const agy = engine === 'agy' || engine === 'agy-acp';
  const activeProviderId = agy ? '' : runtime?.providerId ?? foreground?.providerId ?? '';
  // Only Grok exposes a managed profile key instead of the upstream model ID.
  const activeModel = grok && activeProviderId && runtime?.model?.startsWith(activeProviderId + '--')
    ? runtime.model.slice(activeProviderId.length + 2) : runtime?.model || foreground?.model;
  const onBackup = runtime?.engine && foreground?.engine && (
    engine !== foreground.engine || activeProviderId !== (foreground.providerId || '') ||
    (foreground.model && activeModel !== foreground.model));
  const providerName = providers.find(p => p.id === activeProviderId)?.name || activeProviderId;
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [selectedProvider, setSelectedProvider] = useState(activeProviderId || '');
  const [providerModelsMap, setProviderModelsMap] = useState({});
  const modelsFetchStateRef = useRef({});
  const scrollRef = useRef(null);
  const follow = useRef(true);
  const isBusy = runtime?.state === 'busy' || runtime?.state === 'starting' || sending || switching || resetting;

  const chatProviders = providers.filter(p => p.enabled !== false && (p.preset !== 'custom' || Boolean(p.baseUrl)));
  const managedPrefixes = grok ? providers.map((p) => `${p.id}--`) : [];

  useEffect(() => {
    setSelectedProvider(activeProviderId || '');
  }, [engine, activeProviderId]);

  async function loadProviderModels(providerId, force = false) {
    const pid = String(providerId || '').trim();
    if (!pid) return;
    const tracker = modelsFetchStateRef.current[pid];
    if (tracker?.loading || (!force && tracker?.loaded)) return;
    modelsFetchStateRef.current[pid] = { loading: true, loaded: Boolean(tracker?.loaded) };
    setProviderModelsMap((prev) => {
      const cur = prev[pid];
      return { ...prev, [pid]: { loading: true, loaded: Boolean(cur?.loaded), models: cur?.models || [], error: '' } };
    });
    try {
      const res = await apiFetch(`/api/providers/models?id=${encodeURIComponent(pid)}${force ? '&refresh=1' : ''}`);
      modelsFetchStateRef.current[pid] = { loading: false, loaded: true };
      setProviderModelsMap((prev) => ({
        ...prev,
        [pid]: {
          loading: false,
          loaded: true,
          models: Array.isArray(res?.models) ? res.models : [],
          error: res?.ok ? '' : (res?.message || '拉取模型列表失败'),
        },
      }));
    } catch (err) {
      modelsFetchStateRef.current[pid] = { loading: false, loaded: true };
      setProviderModelsMap((prev) => ({
        ...prev,
        [pid]: { loading: false, loaded: true, models: prev[pid]?.models || [], error: err.message },
      }));
    }
  }

  useEffect(() => {
    if (selectedProvider) void loadProviderModels(selectedProvider);
  }, [selectedProvider]);

  const chatTurns = [...turns].reverse();
  const lastTurn = chatTurns.length ? chatTurns[chatTurns.length - 1] : null;
  const pendingSwitch = lastTurn && runtime?.model
    ? describeModelSwitch(lastTurn.model, lastTurn.reasoningEffort, runtime.model, runtime.reasoningEffort, managedPrefixes)
    : null;

  useEffect(() => {
    const el = scrollRef.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [chatTurns.length, pendingSwitch, liveTurn?.text?.length, liveTurn?.thinking?.length]);

  async function handleSend() {
    const text = input;
    if (!text.trim() || isBusy) return;
    follow.current = true;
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

  async function handleModelChange(nextProviderId, nextModel, nextEffort) {
    const cleanModel = String(nextModel || '').trim();
    if (!cleanModel || isBusy || onBackup) return;
    setSwitching(true);
    try {
      const catalog = nextProviderId ? providerModelsMap[nextProviderId]?.models : nativeModels;
      const reasoningEffort = modelEffort(engine, cleanModel, nextEffort, catalog?.find(m => m.id === cleanModel)?.efforts);
      const foreground = { providerId: nextProviderId, model: cleanModel, reasoningEffort };
      await apiFetch(grok ? '/api/runtime/model' : '/api/brain/config', {
        method: 'POST',
        body: grok ? foreground : { foreground },
      });
      await onRefresh();
    } catch (err) {
      onError(err.message);
    } finally {
      setSwitching(false);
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

  const rawNativeModels = (runtime?.availableModels || []).filter(
    (m) => !managedPrefixes.some((prefix) => m.id.startsWith(prefix)),
  );
  const nativeModels = !activeProviderId && runtime?.model && !rawNativeModels.some((m) => m.id === runtime.model)
    ? [{ id: runtime.model, name: runtime.model, efforts: ['low', 'medium', 'high'] }, ...rawNativeModels]
    : rawNativeModels;

  const providerEntry = selectedProvider ? providerModelsMap[selectedProvider] : null;
  const providerAll = providerEntry?.models || [];
  const providerChatOnly = providerAll.filter((m) => m.type === 'chat' || !m.type);
  const providerModels = providerChatOnly.length ? providerChatOnly : providerAll.filter((m) => m.type !== 'embedding');
  const isViewingActiveProvider = selectedProvider === (activeProviderId || '');
  const currentSelectValue = isViewingActiveProvider ? activeModel || '' : '';
  const activeEffortListRaw = (() => {
    if (activeProviderId) {
      const activeList = providerModelsMap[activeProviderId]?.models || [];
      const found = activeList.find((m) => m.id === activeModel);
      if (found?.efforts?.length) return found.efforts;
    } else {
      const found = nativeModels.find((m) => m.id === runtime?.model);
      if (found?.efforts?.length) return found.efforts;
    }
    return ['low', 'medium', 'high', 'xhigh'];
  })();
  // Keep the actually-applied tier selectable while its provider menu is still loading.
  const activeEffortList = runtime?.reasoningEffort && !activeEffortListRaw.includes(runtime.reasoningEffort)
    ? [...activeEffortListRaw, runtime.reasoningEffort]
    : activeEffortListRaw;
  const currentEffortValue = activeEffortList.includes(runtime?.reasoningEffort)
    ? runtime.reasoningEffort
    : activeEffortList[0];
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
        <details class="model-picker">
          <summary>${runtime?.roleName || '未选角色'}　·　${providerName || engines[engine]} / ${activeModel || '选择模型'}</summary>
          <div class="topbar-group">
          ${onBackup ? html`<span class="pill warn">当前使用备用连接，调整主选请前往模型分配</span>` : html`
          ${!agy && html`<select
            value=${selectedProvider}
            disabled=${isBusy}
            title=${grok ? '切换外部供应商时更新 Grok CLI 配置' : '先选择供应商，再选择模型生效'}
            onChange=${(e) => setSelectedProvider(e.target.value)}
          >
            ${grok && html`<option value="">渠道：Grok CLI</option>`}
            ${chatProviders.map((p) => html`
              <option value=${p.id}>
                渠道：${p.name}${p.hasApiKey ? '' : '（未配Key）'}
              </option>
            `)}
          </select>`}
          <select
            value=${currentSelectValue}
            disabled=${isBusy || (Boolean(selectedProvider) && Boolean(providerEntry?.loading) && providerModels.length === 0)}
            onChange=${(e) => handleModelChange(selectedProvider, e.target.value, currentEffortValue)}
          >
            ${!currentSelectValue
              ? html`<option value="">${selectedProvider && providerEntry?.loading ? '正在拉取模型列表…' : '-- 选择模型并切换 --'}</option>`
              : null}
            ${selectedProvider
              ? html`
                ${currentSelectValue && !providerModels.some((m) => m.id === currentSelectValue)
                  ? html`<option value=${currentSelectValue}>${currentSelectValue}</option>`
                  : null}
                ${providerModels.map((m) => html`
                  <option value=${m.id}>${m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id}</option>
                `)}
              `
              : nativeModels.map((m) => html`<option value=${m.id}>${m.name && m.name !== m.id ? m.name + ' (' + m.id + ')' : m.id}</option>`)}
          </select>
          ${selectedProvider ? html`
            <button
              class="btn sm"
              disabled=${isBusy || Boolean(providerEntry?.loading)}
              title="刷新该供应商的模型列表"
              onClick=${() => loadProviderModels(selectedProvider, true)}
            >↻</button>
          ` : null}
          ${!embeddedEffort(engine, activeModel) && html`<select
            value=${currentEffortValue}
            disabled=${isBusy || !isViewingActiveProvider}
            onChange=${(e) => handleModelChange(activeProviderId, activeModel, e.target.value)}
          >
            ${activeEffortList.map((ef) => html`<option value=${ef}>思考：${ef}</option>`)}
          </select>`}
          ${switching ? html`<span class="pill warn">写入配置并重载中…</span>` : null}
          ${selectedProvider && providerEntry?.error
            ? html`<span class="pill danger" title=${providerEntry.error}>列表拉取失败</span>`
            : null}
          `}
          <a href="#/settings/routing/foreground">模型分配 ›</a>
        </div>
        </details>
        <div class="topbar-group">
          ${runtime?.sessionId
            ? html`<span class="pill mono" title="当前 ACP 会话 ID：${runtime.sessionId}">会话 ${runtime.sessionId.slice(0, 8)}</span>`
            : null}
          <span class="pill mono ${ctxTone}" title=${ctxTitle}>
            上下文 ${fmtTokens(ctxTokens)}
          </span>
          <button class="btn" disabled=${isBusy} onClick=${handleCompact} title="按生活回忆视角压缩上下文">
            压缩
          </button>
          <button class="btn" disabled=${isBusy} onClick=${handleResetSession} title="清空当前上下文并开启全新会话（历史记录仍保留在记录）">
            ${resetting ? '正在开启…' : '新会话'}
          </button>
        </div>
      </div>

      <div class="chat-scroll" ref=${scrollRef} onScroll=${e => {
        const el = e.currentTarget;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
      }}>
        ${!chatTurns.length && !liveTurn
          ? html`<div class="empty">发条消息，开始对话。</div>`
          : null}

        ${chatTurns.map((t, idx) => {
          const prev = idx > 0 ? chatTurns[idx - 1] : null;
          const switchText = prev
            ? describeModelSwitch(prev.model, prev.reasoningEffort, t.model, t.reasoningEffort, managedPrefixes)
            : null;
          return html`
          <div key=${t.id} style="display:contents">
          ${switchText
            ? html`
              <div class="msg-divider" title="${prev.model} (${prev.reasoningEffort || '-'}) → ${t.model} (${t.reasoningEffort || '-'})">
                <span class="divider-pill">
                  <span class="mono">${switchText}</span>
                  <span title=${fmtDateTime(t.createdAt, { withWeekday: true })}>· ${fmtDateTime(t.createdAt, { compact: true })}</span>
                </span>
              </div>`
            : null}
          <div class="msg msg-user">
            <div class="bubble">${t.promptPreview}</div>
          </div>
          <div class="msg msg-bot">
            <div class="bubble">
              ${t.assistantText || (t.errorText ? `（错误：${t.errorText}）` : (t.trigger === 'compact' ? '（上下文压缩已完成）' : '（空回复）'))}
            </div>
            <div class="msg-meta">
              <span title=${fmtDateTime(t.createdAt, { withWeekday: true })}>${fmtDateTime(t.createdAt, { compact: true })}</span>
              <button class="link" onClick=${() => openEval(t.id)}>回合 #${t.id} ›</button>
              ${(t.flags || []).map((f) => {
                const [lbl, tone] = FLAG_LABELS[f] || [f, 'muted'];
                return html`<span class="pill ${tone}">${lbl}</span>`;
              })}
            </div>
            <details class="msg-details">
              <summary>回合详情与标评${t.toolCalls?.length ? ' · ' + t.toolCalls.length + ' 次调用' : ''}</summary>
              <div class="msg-meta">
              <span class="mono">${t.model} · ${t.reasoningEffort}</span>
              <span>${(t.durationMs / 1000).toFixed(1)}s</span>
              <span>缓存 ${t.usage?.cachedReadTokens || 0} / 累计输入 ${t.usage?.inputTokens || 0} ${t.usage?.requests ? t.usage.requests.calls + " 次请求" : ""}</span>
              <span>${fmtCost(t.usage?.costUsdTicks)}</span>
              <span style="margin-left:auto;display:inline-flex;gap:4px">
                ${REVIEW_TAGS.map((tag) => html`
                  <button
                    class="btn sm ${t.reviewTag === tag.id ? 'primary' : ''}"
                    onClick=${() => handleQuickReview(t.id, t.reviewTag === tag.id ? '' : tag.id)}
                  >${tag.label}</button>
                `)}
              </span>
            </div>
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
                  <${ToolList} tools=${t.toolCalls}/>
                </details>`
              : null}
            </details>
          </div>
          </div>
          `;
        })}

        ${pendingSwitch
          ? html`
            <div class="msg-divider ${liveTurn ? '' : 'pending'}" title="${lastTurn.model} (${lastTurn.reasoningEffort || '-'}) → ${runtime.model} (${runtime.reasoningEffort || '-'})">
              <span class="divider-pill">
                <span class="mono">${pendingSwitch}${liveTurn ? '' : '（下一轮生效）'}</span>
              </span>
            </div>`
          : null}

        ${liveTurn
          ? html`
            <div class="msg msg-user">
              <div class="bubble">${liveTurn.promptPreview}</div>
            </div>
            <div class="msg msg-bot">
              ${liveTurn.thinking
                ? html`
                  <details class="msg-details">
                    <summary>思考中…</summary>
                    <pre>${liveTurn.thinking}</pre>
                  </details>`
                : null}
              ${liveTurn.tools?.length
                ? html`
                  <details class="msg-details">
                    <summary>工具执行（${liveTurn.tools.length}）</summary>
                    <${ToolList} tools=${liveTurn.tools}/>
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
            placeholder="输入消息，Shift + Enter 换行…"
            value=${input}
            onInput=${(e) => setInput(e.target.value)}
            onKeyDown=${(e) => {
              if (!e.isComposing && e.key === 'Enter' && !e.shiftKey) {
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
