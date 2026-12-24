import { h } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch, fmtDateTime } from '../api.js';

const html = htm.bind(h);

const AUDIO_TEST_STATES = {
  unverified: '未验证', testing: '进行中', passed: '已通过', unsupported: '不支持', failed: '失败',
};

const REMINDER_ITEMS = [
  ['private', '私聊直通 (P1)'],
  ['atMention', '群 @自己 (P1)'],
  ['reply', '引用回复自己 (P1)'],
  ['roleCardName', '提及角色名 (P1)'],
  ['keyword', '自定义关键词 (P1)'],
  ['poke', '戳一戳 (P1)'],
  ['groupFollowup', '热群跟进 (P2)'],
  ['groupActivity', '冷群观察 (P3)'],
];

function joinIds(list) {
  return Array.isArray(list) ? list.join(', ') : '';
}

function fmtBackoffRemaining(backoffUntil, now) {
  const sec = Math.max(0, Math.ceil((backoffUntil - now) / 1000));
  if (sec >= 60) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return s > 0 ? `${m}分${s}秒` : `${m}分`;
  }
  return `${sec}秒`;
}

export function QQSettingsPanel({ statusData, onRefresh, onError }) {
  const [qqDraft, setQqDraft] = useState(null);
  const [schedDraft, setSchedDraft] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());

  const qq = statusData?.qq;
  const audio = statusData?.audioInput;
  const agyAcp = (statusData?.runtime?.engine ?? statusData?.config?.brain?.foreground?.engine) === 'agy-acp';
  const testing = !agyAcp && audio?.state === 'testing';
  const sched = statusData?.scheduler;
  const backoffActive = Boolean(sched?.consecutiveErrors > 0 && sched?.backoffUntil > nowMs);

  const refresh = useRef(onRefresh);
  refresh.current = onRefresh;
  useEffect(() => {
    if (!testing) return;
    let pending = false;
    const id = setInterval(async () => {
      if (pending) return;
      pending = true;
      try {
        await refresh.current();
      } catch (err) {
        onError(err.message);
      } finally {
        pending = false;
      }
    }, 5000);
    return () => clearInterval(id);
  }, [testing]);

  useEffect(() => {
    if (!sched?.backoffUntil || sched.backoffUntil <= Date.now()) return undefined;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [sched?.backoffUntil, sched?.consecutiveErrors]);

  useEffect(() => {
    const cfgQQ = statusData?.config?.qq;
    if (cfgQQ) {
      setQqDraft({
        enabled: Boolean(cfgQQ.enabled),
        voiceMode: cfgQQ.voiceMode ?? 'local',
        ntqqStateDir: cfgQQ.ntqqStateDir || './state',
        ownerQQ: cfgQQ.ownerQQ || '',
        allowGroups: joinIds(cfgQQ.allow?.groups),
        allowPrivate: joinIds(cfgQQ.allow?.private),
        denyGroups: joinIds(cfgQQ.deny?.groups),
        denyPrivate: joinIds(cfgQQ.deny?.private),
        allowAllWhenEmpty: Boolean(cfgQQ.allowAllWhenEmpty),
        attentionKeywords: joinIds(cfgQQ.attentionKeywords),
        sendDelayPerCharMs: Number(cfgQQ.sendDelayPerCharMs ?? 20),
        reminders: { ...(cfgQQ.reminders || {}) },
      });
    }
    const cfgSched = statusData?.config?.scheduler;
    if (cfgSched) {
      setSchedDraft({
        hotWindowSec: Math.round((cfgSched.hotWindowMs ?? 240_000) / 1000),
        hotDebounceSec: Math.round((cfgSched.hotDebounceMs ?? 5_000) / 1000),
        hotExtendSec: Math.round((cfgSched.hotExtendMs ?? 3_000) / 1000),
        hotMaxDebounceSec: Math.round((cfgSched.hotMaxDebounceMs ?? 10_000) / 1000),
        sleepEnabled: Boolean(cfgSched.sleepSchedule?.enabled),
        sleepTime: cfgSched.sleepSchedule?.sleepTime || '',
        wakeTime: cfgSched.sleepSchedule?.wakeTime || '',
      });
    }
  }, [JSON.stringify(statusData?.config?.qq), JSON.stringify(statusData?.config?.scheduler)]);

  async function saveQQ() {
    if (!qqDraft) return;
    setBusy(true);
    setNotice('');
    try {
      const res = await apiFetch('/api/qq/config', {
        method: 'POST',
        body: {
          enabled: qqDraft.enabled,
          voiceMode: qqDraft.voiceMode,
          ntqqStateDir: qqDraft.ntqqStateDir,
          ownerQQ: qqDraft.ownerQQ,
          allow: { groups: qqDraft.allowGroups, private: qqDraft.allowPrivate },
          deny: { groups: qqDraft.denyGroups, private: qqDraft.denyPrivate },
          allowAllWhenEmpty: qqDraft.allowAllWhenEmpty,
          attentionKeywords: qqDraft.attentionKeywords,
          sendDelayPerCharMs: Number(qqDraft.sendDelayPerCharMs),
          reminders: qqDraft.reminders,
        },
      });
      await onRefresh();
      setNotice(res.warning ? `配置已保存，通道提示：${res.warning}` : 'QQ 配置已保存并立即生效');
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function testAudio() {
    if (!audio?.canTest || testing || busy) return;
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/qq/audio-test', { method: 'POST', body: {} });
      await onRefresh();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function reconnectQQ() {
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/qq/reconnect', { method: 'POST' });
      await onRefresh();
      setNotice('已触发 QQ 通道重连');
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function toggleSleep() {
    setBusy(true);
    try {
      await apiFetch('/api/scheduler/sleep', { method: 'POST', body: { sleeping: !sched?.sleeping } });
      await onRefresh();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function retryBackoff() {
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/scheduler/retry', { method: 'POST' });
      await onRefresh();
      setNotice('已解除模型请求退避并触发重试');
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveScheduler() {
    if (!schedDraft) return;
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/scheduler/gate', {
        method: 'POST',
        body: {
          hotWindowMs: Math.round(Number(schedDraft.hotWindowSec) * 1000),
          hotDebounceMs: Math.round(Number(schedDraft.hotDebounceSec) * 1000),
          hotExtendMs: Math.round(Number(schedDraft.hotExtendSec) * 1000),
          hotMaxDebounceMs: Math.round(Number(schedDraft.hotMaxDebounceSec) * 1000),
          sleepSchedule: {
            enabled: schedDraft.sleepEnabled,
            sleepTime: schedDraft.sleepTime,
            wakeTime: schedDraft.wakeTime,
          },
        },
      });
      await onRefresh();
      setNotice('调度与定时睡眠已保存');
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

        <div class="card">
          <h3>桌面 QQ 运行状态</h3>
          <div class="msg-meta">
            <span class="pill ${qq?.connected ? 'ok' : qq?.enabled ? 'warn' : ''}">
              通道：${qq?.connected ? '已连接' : qq?.enabled ? '等待桌面 QQ' : '未启用'}
            </span>
            <span class="pill ${qq?.readerReady ? 'ok' : ''}">
              只读历史库：${qq?.readerReady ? '就绪' : '未就绪'}
            </span>
          </div>
          <div class="msg-meta mono">登录账号：${qq?.account || '—'} · 已载入会话：${qq?.conversations ?? 0}</div>
          ${qq?.hint ? html`<div class="msg-meta">${qq.hint}</div>` : null}
          ${statusData?.voice && html`<div class="msg-meta">
            <span class="pill ${statusData.voice.ready ? 'ok' : ''}">本机转写 · ${statusData.voice.model}</span>
            ${statusData.voice.hint}
          </div>`}
          ${qq?.readerError ? html`<div class="msg-meta" style="color:var(--warn)">${qq.readerError}</div>` : null}
          <div class="topbar-group">
            <button class="btn" disabled=${busy || !qq?.enabled} onClick=${reconnectQQ}>重新连接 QQ</button>
          </div>
        </div>

        <div class="card">
          <h3>注意调度与睡眠开关</h3>
          <div class="msg-meta">
            <span class="pill ${sched?.sleeping ? 'warn' : 'ok'}">
              ${sched?.sleeping ? '睡眠中（仅记未读，不唤醒）' : '清醒监听中'}
            </span>
            ${backoffActive
              ? html`<span class="pill danger">模型退避中（连错 ${sched.consecutiveErrors} 次）</span>`
              : null}
            <span class="pill mono">待唤醒：${sched?.pendingCount ?? 0}</span>
            <span class="pill mono">热群防抖：${sched?.hotGroups ?? 0}</span>
            <span class="pill mono">冷群聚合：${sched?.coldPending ?? 0}</span>
          </div>
          ${backoffActive ? html`
            <div class="error-banner" style="display:flex;flex-direction:column;gap:4px">
              <div>
                模型请求连续失败 ${sched.consecutiveErrors} 次，已进入指数退避，约 ${fmtBackoffRemaining(sched.backoffUntil, nowMs)} 后重试（${new Date(sched.backoffUntil).toLocaleTimeString()}）
              </div>
              ${sched.lastFailureReason ? html`<div class="mono" style="font-size:12px;opacity:.9">${sched.lastFailureReason}</div>` : null}
            </div>
          ` : null}
          <div class="topbar-group">
            <button class="btn ${sched?.sleeping ? 'primary' : ''}" disabled=${busy} onClick=${toggleSleep}>
              ${sched?.sleeping ? '立即唤醒' : '进入睡眠'}
            </button>
            ${backoffActive ? html`
              <button class="btn primary" disabled=${busy} onClick=${retryBackoff}>解除退避并重试</button>
            ` : null}
          </div>
        </div>

        ${qqDraft ? html`
          <div class="card" style="grid-column: 1 / -1">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
              <h3>QQ 接入与访问名单</h3>
              <button class="btn primary" disabled=${busy} onClick=${saveQQ}>保存并应用 QQ 配置</button>
            </div>
            <div class="check-row">
              <label>
                <input type="checkbox" checked=${qqDraft.enabled} onChange=${(e) => setQqDraft({ ...qqDraft, enabled: e.target.checked })} />
                启用桌面 QQ 通道
              </label>
              <label>
                <input type="checkbox" checked=${qqDraft.allowAllWhenEmpty} onChange=${(e) => setQqDraft({ ...qqDraft, allowAllWhenEmpty: e.target.checked })} />
                白名单为空时放行全部群与私聊
              </label>
            </div>
            <div class="form-grid">
              <label class="field">
                <span>号主 QQ（ownerQQ，用于结构化 isOwner 认人）</span>
                <input class="mono" placeholder="例如 123456789" value=${qqDraft.ownerQQ} onInput=${(e) => setQqDraft({ ...qqDraft, ownerQQ: e.target.value })} />
              </label>
              <label class="field">
                <span>NTQQ 环境目录（venv / VFS / 密钥）</span>
                <input class="mono" placeholder="./state" value=${qqDraft.ntqqStateDir} onInput=${(e) => setQqDraft({ ...qqDraft, ntqqStateDir: e.target.value })} />
              </label>
              <label class="field">
                <span>允许的群号白名单（逗号或空格分隔）</span>
                <input class="mono" placeholder="例如 12345678, 87654321" value=${qqDraft.allowGroups} onInput=${(e) => setQqDraft({ ...qqDraft, allowGroups: e.target.value })} />
              </label>
              <label class="field">
                <span>允许的私聊 QQ 白名单（逗号或空格分隔）</span>
                <input class="mono" placeholder="例如 123456789" value=${qqDraft.allowPrivate} onInput=${(e) => setQqDraft({ ...qqDraft, allowPrivate: e.target.value })} />
              </label>
              <label class="field">
                <span>屏蔽群号黑名单（优先级高于白名单）</span>
                <input class="mono" placeholder="可选" value=${qqDraft.denyGroups} onInput=${(e) => setQqDraft({ ...qqDraft, denyGroups: e.target.value })} />
              </label>
              <label class="field">
                <span>屏蔽私聊黑名单</span>
                <input class="mono" placeholder="可选" value=${qqDraft.denyPrivate} onInput=${(e) => setQqDraft({ ...qqDraft, denyPrivate: e.target.value })} />
              </label>
              <label class="field">
                <span>自定义 P1 唤醒关键词（逗号分隔，每词 ≥ 2 字）</span>
                <input placeholder="例如 小狗, 出来玩" value=${qqDraft.attentionKeywords} onInput=${(e) => setQqDraft({ ...qqDraft, attentionKeywords: e.target.value })} />
              </label>
              <label class="field">
                <span>多气泡发送节奏（毫秒/字，0 为无延迟）</span>
                <input class="mono" type="number" min="0" max="500" value=${qqDraft.sendDelayPerCharMs} onInput=${(e) => setQqDraft({ ...qqDraft, sendDelayPerCharMs: e.target.value })} />
              </label>
            </div>
            <h3>QQ 语音</h3>
            <div class="check-row" role="radiogroup" aria-label="QQ 语音模式">
              <label>
                <input type="radio" name="voiceMode" value="local" checked=${qqDraft.voiceMode === 'local'}
                  onChange=${() => setQqDraft({ ...qqDraft, voiceMode: 'local' })} />
                仅本机转写
              </label>
              <label>
                <input type="radio" name="voiceMode" value="auto" checked=${qqDraft.voiceMode === 'auto'}
                  onChange=${() => setQqDraft({ ...qqDraft, voiceMode: 'auto' })} />
                优先直传，失败时本机转写
              </label>
              <label>
                <input type="radio" name="voiceMode" value="direct" checked=${qqDraft.voiceMode === 'direct'}
                  onChange=${() => setQqDraft({ ...qqDraft, voiceMode: 'direct' })} />
                仅当前模型听原声
              </label>
              ${audio && audio.mode !== qqDraft.voiceMode && html`<span class="pill warn">保存 QQ 配置后生效</span>`}
            </div>
            <div class="msg-meta">
              角色按需听取语音。${qqDraft.voiceMode === 'local'
                ? '只把本机转写的文字交给模型，录音留在本机。'
                : agyAcp ? 'agy ACP 可将原声发送给当前模型及其上游。听取能力由实际使用确认。' + (qqDraft.voiceMode === 'auto'
                  ? '直传失败或听不清时，可按需补查本机转写。'
                  : '仅听原声，失败时不自动转写。')
                : '直传时，同轮每次推理都会把原声发送给当前供应商及其上游，可能多次计费。后续回合可按原消息重听。' + (qqDraft.voiceMode === 'auto'
                  ? '前台和委派各用自己的模型。无需先测试。听不清可补查文字，不支持或直传失败时自动回退到本机转写，不切换模型。'
                  : '需先通过原声测试。模型不支持或听取失败时不转写，也不切换模型。')}
            </div>
            ${audio && html`
              <div class="msg-meta" aria-live="polite">
                <span class="pill ${audio.decoder ? 'ok' : 'warn'}">SILK 解码${audio.decoder ? '就绪' : '未就绪'}</span>
                ${agyAcp ? html`<span class="mono">agy ACP · ${statusData.runtime?.model || audio.model} · 通过实际使用确认原声能力</span>`
                  : html`<span class="mono">${audio.provider} · ${audio.model} · ${audio.protocol}</span>
                    <span class="pill ${audio.state === 'passed' ? 'ok' : 'warn'}">原声测试 · ${AUDIO_TEST_STATES[audio.state] || '未验证'}</span>
                    ${audio.testedAt && fmtDateTime(audio.testedAt)}`}
              </div>
              ${!agyAcp && audio.hint && html`<div class="msg-meta">${audio.hint}</div>`}
              ${audio.last && html`<div class="msg-meta">
                上次听取 · ${audio.last.actor === 'delegate' ? '后台委派' : '前台'}
                ${audio.last.provider && ' · ' + audio.last.provider} · ${audio.last.outcome} · ${fmtDateTime(audio.last.at)}
                ${audio.last.durationMs != null && ` · ${(audio.last.durationMs / 1000).toFixed(1)} 秒`}
                ${audio.last.bytes != null && ` · ${(audio.last.bytes / 1024).toFixed(1)} KiB`}
                ${audio.last.latencyMs != null && ` · 模型耗时 ${(audio.last.latencyMs / 1000).toFixed(1)} 秒`}
              </div>`}
              ${!agyAcp && html`<div class="topbar-group">
                <button class="btn" disabled=${busy || testing || !audio.canTest} onClick=${testAudio}>
                  ${testing ? '测试中…' : '测试原声'}
                </button>
                <span class="msg-meta">仅发送匿名合成音，最多 33 次模型请求，使用已配额度，预计需 2–4 分钟。测试不改变语音模式。</span>
              </div>`}
            `}
            <div style="font-size:12px;color:var(--muted);margin-top:4px">提醒触发开关</div>
            <div class="check-row">
              ${REMINDER_ITEMS.map(([key, label]) => html`
                <label>
                  <input
                    type="checkbox"
                    checked=${Boolean(qqDraft.reminders?.[key])}
                    onChange=${(e) => setQqDraft({
                      ...qqDraft,
                      reminders: { ...qqDraft.reminders, [key]: e.target.checked },
                    })}
                  />
                  ${label}
                </label>
              `)}
            </div>
          </div>
        ` : null}

        ${schedDraft ? html`
          <div class="card" style="grid-column: 1 / -1">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
              <h3>热群防抖与每日定时睡眠</h3>
              <button class="btn" disabled=${busy} onClick=${saveScheduler}>保存调度参数</button>
            </div>
            <div class="form-grid">
              <label class="field">
                <span>热群持续窗口（秒，AI 发言后多久算热群）</span>
                <input class="mono" type="number" min="30" max="1800" value=${schedDraft.hotWindowSec} onInput=${(e) => setSchedDraft({ ...schedDraft, hotWindowSec: e.target.value })} />
              </label>
              <label class="field">
                <span>热群防抖 / 续延 / 封顶（秒）</span>
                <div class="topbar-group">
                  <input class="mono" style="width:76px" type="number" min="1" max="60" value=${schedDraft.hotDebounceSec} onInput=${(e) => setSchedDraft({ ...schedDraft, hotDebounceSec: e.target.value })} />
                  <input class="mono" style="width:76px" type="number" min="0" max="30" value=${schedDraft.hotExtendSec} onInput=${(e) => setSchedDraft({ ...schedDraft, hotExtendSec: e.target.value })} />
                  <input class="mono" style="width:76px" type="number" min="1" max="120" value=${schedDraft.hotMaxDebounceSec} onInput=${(e) => setSchedDraft({ ...schedDraft, hotMaxDebounceSec: e.target.value })} />
                </div>
              </label>
            </div>
            <div class="check-row">
              <label>
                <input type="checkbox" checked=${schedDraft.sleepEnabled} onChange=${(e) => setSchedDraft({ ...schedDraft, sleepEnabled: e.target.checked })} />
                启用每日定时睡眠
              </label>
              <input class="mono" style="width:86px" placeholder="23:30" value=${schedDraft.sleepTime} onInput=${(e) => setSchedDraft({ ...schedDraft, sleepTime: e.target.value })} />
              <span>睡 → 醒</span>
              <input class="mono" style="width:86px" placeholder="08:00" value=${schedDraft.wakeTime} onInput=${(e) => setSchedDraft({ ...schedDraft, wakeTime: e.target.value })} />
            </div>
          </div>
        ` : null}
      </div>
    </div>
  `;
}
