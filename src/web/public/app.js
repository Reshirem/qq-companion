import { h, render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch, bootstrapTokenFromHash, openEventStream, setToken } from './api.js';
import { ChatPanel } from './panels/chat.js';
import { EvalPanel } from './panels/eval.js';
import { RuntimePanel } from './panels/runtime.js';

const html = htm.bind(h);

function App() {
  const [tokenReady, setTokenReady] = useState(Boolean(bootstrapTokenFromHash()));
  const [tokenInput, setTokenInput] = useState('');
  const [tab, setTab] = useState('chat');
  const [statusData, setStatusData] = useState(null);
  const [turns, setTurns] = useState([]);
  const [liveTurn, setLiveTurn] = useState(null);
  const [errorMsg, setErrorMsg] = useState('');

  async function refreshAll() {
    try {
      const [st, ev] = await Promise.all([
        apiFetch('/api/status'),
        apiFetch('/api/eval/turns?limit=40'),
      ]);
      setStatusData(st);
      setTurns(ev.items || []);
      setErrorMsg('');
    } catch (err) {
      if (err.status === 401) {
        setToken('');
        setTokenReady(false);
      } else {
        setErrorMsg(err.message);
      }
    }
  }

  useEffect(() => {
    if (!tokenReady) return;
    refreshAll();
    const es = openEventStream({
      status: (rt) => setStatusData((prev) => (prev ? { ...prev, runtime: rt } : { runtime: rt })),
      turn_start: (ev) => setLiveTurn({ turnId: ev.turnId, promptPreview: ev.promptPreview, text: '', thinking: '', tools: [] }),
      text_delta: (ev) => setLiveTurn((prev) => (prev ? { ...prev, text: prev.text + (ev.text || '') } : prev)),
      thought_delta: (ev) => setLiveTurn((prev) => (prev ? { ...prev, thinking: prev.thinking + (ev.text || '') } : prev)),
      tool_call: (ev) => setLiveTurn((prev) => (prev ? { ...prev, tools: [...prev.tools, ev.tool] } : prev)),
      tool_update: (ev) => setLiveTurn((prev) => {
        if (!prev) return prev;
        const tools = prev.tools.map((t) => (t.id === ev.tool?.id ? { ...t, ...ev.tool } : t));
        return { ...prev, tools };
      }),
      turn_end: () => {
        setLiveTurn(null);
        refreshAll();
      },
    });
    return () => es.close();
  }, [tokenReady]);

  if (!tokenReady) {
    return html`
      <div class="auth-screen">
        <div class="auth-box">
          <h3 style="margin:0">qq-companion 本机控制台</h3>
          <div style="font-size:13px;color:var(--muted)">
            请输入终端启动时输出的访问令牌（保存在 <span class="mono">state/console-token</span>），或直接打开终端打印的带令牌链接。
          </div>
          <input
            type="password"
            placeholder="粘贴 consoleToken…"
            value=${tokenInput}
            onInput=${(e) => setTokenInput(e.target.value)}
            onKeyDown=${(e) => {
              if (e.key === 'Enter' && tokenInput.trim()) {
                setToken(tokenInput.trim());
                setTokenReady(true);
              }
            }}
          />
          <button
            class="btn primary"
            disabled=${!tokenInput.trim()}
            onClick=${() => { setToken(tokenInput.trim()); setTokenReady(true); }}
          >解锁进入</button>
        </div>
      </div>
    `;
  }

  const rt = statusData?.runtime;

  return html`
    <div class="shell">
      <aside class="sidebar">
        <div class="brand">
          <span class="dot ${rt?.state || ''}"></span>
          <span>qq-companion</span>
        </div>
        <nav class="nav">
          <button class=${tab === 'chat' ? 'active' : ''} onClick=${() => setTab('chat')}>
            <span>对话</span>
            <span class="pill">${rt?.state === 'busy' ? '生成中' : '在线'}</span>
          </button>
          <button class=${tab === 'eval' ? 'active' : ''} onClick=${() => setTab('eval')}>
            <span>评估留底</span>
            <span class="pill mono">${statusData?.stats?.totalTurns ?? 0}</span>
          </button>
          <button class=${tab === 'runtime' ? 'active' : ''} onClick=${() => setTab('runtime')}>
            <span>运行与角色</span>
          </button>
        </nav>
        <div class="side-foot">
          <div class="mono">${rt?.model || 'grok-4.7'} (${rt?.reasoningEffort || 'low'})</div>
          <div>角色：${rt?.roleName || '未选'}</div>
        </div>
      </aside>

      <main class="main">
        ${errorMsg
          ? html`
            <div style="padding:10px 20px 0">
              <div class="error-banner" style="display:flex;justify-content:space-between;align-items:center">
                <span>${errorMsg}</span>
                <button class="btn sm" onClick=${() => setErrorMsg('')}>关闭</button>
              </div>
            </div>`
          : null}
        ${tab === 'chat'
          ? html`<${ChatPanel} runtime=${rt} turns=${turns} liveTurn=${liveTurn} onRefresh=${refreshAll} onError=${setErrorMsg} />`
          : tab === 'eval'
            ? html`<${EvalPanel} onError=${setErrorMsg} />`
            : html`<${RuntimePanel} statusData=${statusData} onRefresh=${refreshAll} onError=${setErrorMsg} />`}
      </main>
    </div>
  `;
}

render(html`<${App} />`, document.getElementById('root'));
