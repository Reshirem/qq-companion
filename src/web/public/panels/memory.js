import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch } from '../api.js';

const html = htm.bind(h);

export function MemoryPanel({ statusData, onRefresh, onError }) {
  const [cfgDraft, setCfgDraft] = useState(null);
  const [testResult, setTestResult] = useState(null);
  const [query, setQuery] = useState('');
  const [origin, setOrigin] = useState('');
  const [mode, setMode] = useState('SEARCH_MODE_SEARCH');
  const [timeStart, setTimeStart] = useState('');
  const [timeEnd, setTimeEnd] = useState('');
  const [searchResult, setSearchResult] = useState(null);
  const [newMem, setNewMem] = useState({ content: '', origin: 'assistant', tags: '', sourceContext: '' });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const memStatus = statusData?.memory || null;
  const memSvc = statusData?.memoryService || null;

  async function controlLocalService(action) {
    setBusy(true);
    setNotice('');
    try {
      await apiFetch(`/api/memory/service/${action}`, { method: 'POST' });
      await onRefresh();
      setNotice(action === 'start' ? '本地 A_Memorix 服务已启动' : action === 'stop' ? '本地 A_Memorix 服务已停止' : '本地 A_Memorix 服务已重启');
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!memStatus) return;
    setCfgDraft({
      enabled: Boolean(memStatus.enabled),
      baseUrl: memStatus.baseUrl || 'http://127.0.0.1:8080',
      namespace: memStatus.namespace || 'qq-companion',
      apiKey: '',
      apiKeyEnv: memStatus.apiKeyEnv || 'AMEMORIX_API_KEY',
      clearApiKey: false,
      timeoutMs: Number(memStatus.timeoutMs ?? 45000),
    });
  }, [memStatus?.enabled, memStatus?.baseUrl, memStatus?.namespace, memStatus?.hasSavedConfigKey, memStatus?.apiKeyEnv, memStatus?.timeoutMs]);

  async function saveMemoryConfig() {
    if (!cfgDraft) return;
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/memory/config', {
        method: 'POST',
        body: {
          enabled: cfgDraft.enabled,
          baseUrl: cfgDraft.baseUrl,
          namespace: cfgDraft.namespace,
          apiKey: cfgDraft.apiKey,
          apiKeyEnv: cfgDraft.apiKeyEnv,
          clearApiKey: cfgDraft.clearApiKey,
          timeoutMs: Number(cfgDraft.timeoutMs),
        },
      });
      await onRefresh();
      setCfgDraft((prev) => (prev ? { ...prev, apiKey: '', clearApiKey: false } : prev));
      setNotice('长期记忆（A_Memorix）配置已保存');
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function runTest() {
    if (!cfgDraft) return;
    setBusy(true);
    setTestResult(null);
    try {
      const res = await apiFetch('/api/memory/test', {
        method: 'POST',
        body: {
          baseUrl: cfgDraft.baseUrl,
          namespace: cfgDraft.namespace,
          apiKey: cfgDraft.apiKey,
          apiKeyEnv: cfgDraft.apiKeyEnv,
          timeoutMs: Number(cfgDraft.timeoutMs),
        },
      });
      setTestResult(res);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function runSearch() {
    setBusy(true);
    setNotice('');
    try {
      const res = await apiFetch('/api/memory/search', {
        method: 'POST',
        body: {
          query,
          origin: origin || undefined,
          mode,
          timeStart: timeStart.trim() || undefined,
          timeEnd: timeEnd.trim() || undefined,
          limit: 15,
        },
      });
      setSearchResult(res.result);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveNewMemory() {
    if (!newMem.content.trim()) return;
    setBusy(true);
    setNotice('');
    try {
      const tags = newMem.tags.split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean);
      const res = await apiFetch('/api/memory/save', {
        method: 'POST',
        body: {
          content: newMem.content.trim(),
          origin: newMem.origin,
          tags,
          metadata: newMem.sourceContext.trim() ? { sourceContext: newMem.sourceContext.trim() } : {},
        },
      });
      setNewMem({ content: '', origin: 'assistant', tags: '', sourceContext: '' });
      setNotice(`已写入长期记忆：${(res.result?.storedIds || []).join(', ')}`);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function forgetMemory(memoryId) {
    if (!confirm(`确定永久删除记忆 ${memoryId} 吗？`)) return;
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/memory/forget', { method: 'POST', body: { memoryId, reason: 'Deleted in WebUI' } });
      setNotice(`已删除记忆 ${memoryId}`);
      if (searchResult) await runSearch();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return html`
    <div class="runtime-wrap">
      <div class="runtime-grid">
        ${notice ? html`<div class="ok-banner" style="grid-column:1 / -1">${notice}</div>` : null}

        ${memSvc ? html`
          <div class="card" style="grid-column:1 / -1">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
              <h3>本地 A_Memorix 记忆服务（state/a-memorix）</h3>
              <div class="topbar-group">
                <span class="pill ${memSvc.running ? 'ok' : memSvc.installed ? 'warn' : ''}">
                  ${memSvc.running ? '运行中' : memSvc.installed ? '已安装 · 未运行' : '未安装'}
                </span>
                <span class="pill mono ${memSvc.serverListening ? 'ok' : ''}">
                  gRPC :${memSvc.grpcPort}${memSvc.serverPid ? ` (PID ${memSvc.serverPid})` : ''}
                </span>
                <span class="pill mono ${memSvc.gatewayHealthy ? 'ok' : ''}">
                  HTTP :${memSvc.httpPort}${memSvc.gatewayPid ? ` (PID ${memSvc.gatewayPid})` : ''}
                </span>
              </div>
            </div>
            <div class="msg-meta mono">数据目录：${memSvc.stateDir}</div>
            <div class="topbar-group">
              <button class="btn primary" disabled=${busy || !memSvc.installed || memSvc.running} onClick=${() => controlLocalService('start')}>启动服务</button>
              <button class="btn" disabled=${busy || !memSvc.installed} onClick=${() => controlLocalService('restart')}>重启服务</button>
              <button class="btn danger" disabled=${busy || !memSvc.installed || (!memSvc.running && !memSvc.serverPid && !memSvc.gatewayPid)} onClick=${() => controlLocalService('stop')}>停止服务</button>
            </div>
          </div>
        ` : null}

        ${cfgDraft ? html`
          <div class="card" style="grid-column:1 / -1">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
              <h3>A_Memorix 长期记忆网关（挂载独立 memory MCP · 5 个工具）</h3>
              <span class="pill ${memStatus?.configured ? 'ok' : memStatus?.enabled ? 'warn' : ''}">
                ${memStatus?.configured
                  ? `已就绪 · ${memStatus.namespace}`
                  : memStatus?.enabled
                    ? (memStatus.error || '配置不完整')
                    : '未启用'}
              </span>
            </div>

            <div class="check-row">
              <label>
                <input type="checkbox" checked=${cfgDraft.enabled} onChange=${(e) => setCfgDraft({ ...cfgDraft, enabled: e.target.checked })} />
                启用 A_Memorix 长期记忆
              </label>
            </div>

            <div class="form-grid">
              <label class="field">
                <span>A_Memorix Gateway 地址</span>
                <input class="mono" placeholder="http://127.0.0.1:8080" value=${cfgDraft.baseUrl} onInput=${(e) => setCfgDraft({ ...cfgDraft, baseUrl: e.target.value })} />
              </label>
              <label class="field">
                <span>Namespace（可填 qq-bridge 复用旧记忆，或 qq-companion 独立空间）</span>
                <div class="topbar-group">
                  <input class="mono" style="flex:1" value=${cfgDraft.namespace} onInput=${(e) => setCfgDraft({ ...cfgDraft, namespace: e.target.value })} />
                  <button class="btn sm mono" onClick=${() => setCfgDraft({ ...cfgDraft, namespace: 'qq-bridge' })}>qq-bridge</button>
                  <button class="btn sm mono" onClick=${() => setCfgDraft({ ...cfgDraft, namespace: 'qq-companion' })}>qq-companion</button>
                </div>
              </label>
              <label class="field">
                <span>Namespace API Key（留空保持不变，绝不回显 · 当前：${memStatus?.hasApiKey ? (memStatus.keySource === 'env' ? memStatus.matchedEnv : '已保存') : '未配置'}）</span>
                <input type="password" placeholder="粘贴 A_Memorix namespace API Key…" value=${cfgDraft.apiKey} onInput=${(e) => setCfgDraft({ ...cfgDraft, apiKey: e.target.value, clearApiKey: false })} />
              </label>
              <label class="field">
                <span>环境变量回退名 / 请求超时(ms)</span>
                <div class="topbar-group">
                  <input class="mono" style="flex:1" value=${cfgDraft.apiKeyEnv} onInput=${(e) => setCfgDraft({ ...cfgDraft, apiKeyEnv: e.target.value })} />
                  <input class="mono" style="width:96px" type="number" min="1000" max="120000" step="1000" value=${cfgDraft.timeoutMs} onInput=${(e) => setCfgDraft({ ...cfgDraft, timeoutMs: e.target.value })} />
                </div>
              </label>
            </div>

            ${memStatus?.hasSavedConfigKey ? html`
              <div class="check-row">
                <label>
                  <input type="checkbox" checked=${cfgDraft.clearApiKey} onChange=${(e) => setCfgDraft({ ...cfgDraft, clearApiKey: e.target.checked, apiKey: e.target.checked ? '' : cfgDraft.apiKey })} />
                  清除 config.json 中保存的 API Key（改用环境变量）
                </label>
              </div>
            ` : null}

            <div class="topbar-group">
              <button class="btn primary" disabled=${busy} onClick=${saveMemoryConfig}>保存记忆配置</button>
              <button class="btn" disabled=${busy} onClick=${runTest}>测试 A_Memorix 连通性</button>
            </div>

            ${testResult ? html`
              <div class=${testResult.ok ? 'ok-banner' : 'error-banner'}>
                ${testResult.ok
                  ? `连通正常（${testResult.baseUrl} / ${testResult.namespace} · 耗时 ${testResult.latencyMs}ms · 样例命中 ${testResult.sampleHits ?? 0} 条）`
                  : `连通失败（${testResult.latencyMs}ms）：${testResult.message}`}
              </div>
            ` : null}
          </div>
        ` : null}

        <div class="card">
          <h3>检索与浏览长期记忆</h3>
          <div class="topbar-group">
            <input
              style="flex:1;min-width:180px"
              placeholder="输入自然语言关键词检索…"
              value=${query}
              onInput=${(e) => setQuery(e.target.value)}
              onKeyDown=${(e) => { if (e.key === 'Enter') runSearch(); }}
            />
            <select value=${origin} onChange=${(e) => setOrigin(e.target.value)}>
              <option value="">全部来源</option>
              <option value="qq">qq</option>
              <option value="assistant">assistant</option>
            </select>
            <select value=${mode} onChange=${(e) => setMode(e.target.value)}>
              <option value="SEARCH_MODE_SEARCH">语义检索</option>
              <option value="SEARCH_MODE_HYBRID">混合(词+时间)</option>
              <option value="SEARCH_MODE_TIME">按时间</option>
            </select>
            <button class="btn primary" disabled=${busy} onClick=${runSearch}>检索</button>
          </div>

          ${mode !== 'SEARCH_MODE_SEARCH' ? html`
            <div class="form-grid">
              <input class="mono" placeholder="起始 ISO 时间（如 2026-12-01T00:00:00Z）" value=${timeStart} onInput=${(e) => setTimeStart(e.target.value)} />
              <input class="mono" placeholder="结束 ISO 时间（可选）" value=${timeEnd} onInput=${(e) => setTimeEnd(e.target.value)} />
            </div>
          ` : null}

          ${searchResult ? html`
            <div style="display:flex;flex-direction:column;gap:8px;max-height:460px;overflow:auto">
              ${!(searchResult.hits || []).length
                ? html`<div class="empty">没有命中相关记忆。</div>`
                : (searchResult.hits || []).map((hit) => html`
                  <div style="border:1px solid var(--border);border-radius:8px;padding:10px;display:flex;flex-direction:column;gap:6px">
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
                      <span class="mono" style="font-size:11px;color:var(--muted)">
                        ${hit.memoryId} · score=${Number(hit.score || 0).toFixed(2)} · origin=${hit.metadata?.origin || hit.source || '-'}
                      </span>
                      <button class="btn sm danger" disabled=${busy} onClick=${() => forgetMemory(hit.memoryId)}>删</button>
                    </div>
                    <div style="font-size:13px;white-space:pre-wrap">${hit.content}</div>
                    ${hit.metadata?.sourceContext ? html`<div style="font-size:11px;color:var(--muted)">来源：${hit.metadata.sourceContext}</div>` : null}
                  </div>
                `)}
            </div>
          ` : html`<div class="empty">输入关键词点「检索」查看当前 namespace 中的长期记忆。</div>`}
        </div>

        <div class="card">
          <h3>手动补录一条记忆</h3>
          <label class="field">
            <span>记忆正文</span>
            <textarea rows="4" placeholder="写清人物、事实、来源和上下文…" value=${newMem.content} onInput=${(e) => setNewMem({ ...newMem, content: e.target.value })}></textarea>
          </label>
          <div class="form-grid">
            <label class="field">
              <span>来源类别</span>
              <select value=${newMem.origin} onChange=${(e) => setNewMem({ ...newMem, origin: e.target.value })}>
                <option value="assistant">assistant（角色自身/号主交代）</option>
                <option value="qq">qq（来自 QQ 对话）</option>
              </select>
            </label>
            <label class="field">
              <span>标签（逗号分隔，可选）</span>
              <input placeholder="例如 喜好, 约定" value=${newMem.tags} onInput=${(e) => setNewMem({ ...newMem, tags: e.target.value })} />
            </label>
          </div>
          <label class="field">
            <span>来源上下文（可选，QQ 记忆建议注明 group:群号 或 private:QQ号）</span>
            <input placeholder="例如 private:123456 哥哥交代" value=${newMem.sourceContext} onInput=${(e) => setNewMem({ ...newMem, sourceContext: e.target.value })} />
          </label>
          <div class="topbar-group">
            <button class="btn primary" disabled=${busy || !newMem.content.trim()} onClick=${saveNewMemory}>写入记忆</button>
          </div>
        </div>
      </div>
    </div>
  `;
}
