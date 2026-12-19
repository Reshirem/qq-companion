import { h } from 'preact';
import htm from 'htm';
import { fmtDateTime } from '../api.js';
import { Timeline } from './personal-life.js';

const html = htm.bind(h);
const stamp = value => fmtDateTime(value, { compact: true }).slice(0, -3) || '待安排';

export function StatusRows({ data }) {
  const { life, evolution, memory, qq, scheduler, runtime } = data;
  const rows = [
    ['chat', '前台', runtime?.state === 'busy' ? '回复中' : scheduler?.sleeping ? '睡眠中' :
      ({ ready: '就绪', starting: '启动中', error: '异常' })[runtime?.state] || runtime?.state, runtime?.model],
    ['settings/qq', 'QQ 通道', qq?.connected ? '已连接' : qq?.enabled ? '等待连接' : qq && '关闭',
      qq?.readerError || (qq?.connected ? (qq.conversations ?? 0) + ' 个会话' : qq?.hint)],
    ['life', '自由独处', life?.runner?.routineKind === 'free_solo' ? '独处中' : life?.freeSolo?.enabled ? '自动' : life && '已暂停',
      life?.runner?.solo?.lastError || (life?.freeSolo?.enabled && '下次 ' + stamp(life.runner?.solo?.nextAt))],
    ['evolution', '自主成长', evolution?.running ? '演进中' : evolution?.paused ? '已暂停' : evolution?.enabled ? '自动' : evolution && '手动',
      evolution?.lastError || evolution?.quotaPausedReason || (evolution?.running && evolution.currentReason) ||
      (evolution?.counts?.observingRuns ? evolution.counts.observingRuns + ' 次观测中' : '')],
    ['memory/routine', '记忆整理', life?.runner?.routineKind === 'memory_consolidate' ? '整理中' :
      life?.memoryRoutine?.enabled ? '每天 ' + life.memoryRoutine.time : life && '手动',
      life?.memoryRoutine?.state?.lastError || (memory?.enabled ? (memory.docCount ?? 0) + ' 篇记忆' : memory && '记忆工具已关闭')],
  ];
  return rows.map(([path, name, value, sub]) => html`
    <a key=${path} class="status-row" href=${'#/' + path}>
      <strong>${name}</strong><span>${value || '未知'}　›</span>
      ${sub && html`<small class="excerpt" title=${sub}>${sub}</small>`}
    </a>`);
}

export function Overview({ statusData: data, openEval }) {
  const { life, runtime } = data;
  const counts = life?.counts;
  const recent = life?.state;
  return html`<div class="runtime-wrap">
    <div class="overview">
      <div class="column">
        <section class="intro">
          <div class="msg-meta">${new Date().toLocaleDateString('zh-CN', {month:'long',day:'numeric',weekday:'long'})}</div>
          <h2>${runtime?.roleName || '未选择角色'}</h2>
          <div>${recent?.statusText || '还没有记录近况'}</div>
          ${recent?.focus && html`<p>最近关注　${recent.focus}</p>`}
          <div class="topbar-group">
            <a class="btn primary" href="#/chat">打开对话</a>
            <a class="btn" href="#/life/desk">私人书桌</a>
          </div>
        </section>

        <section class="card">
          <div class="spread"><h3>最近生活</h3><a href="#/life">全部经历 ›</a></div>
          <${Timeline} life=${life} limit=${4} openEval=${openEval}/>
        </section>
      </div>
      <div class="column">
        <aside class="card status-board">
          <h3>运行状态</h3>
          <${StatusRows} data=${data}/>
          <a class="status-row" href="#/eval">回合记录<span>${data.stats?.totalTurns ?? 0} 条　›</span></a>
        </aside>
        <section class="card">
          <h3>日常安排</h3>
          ${[['plans','待办预约',counts?.pendingIntents],['thoughts','待分享念头',counts?.readyThoughts],['delegates','进行中的委派',counts?.runningDelegates]].map(([path,label,n]) =>
            html`<a class="status-row" href=${'#/life/' + path}>${label}<span>${n ?? '—'}　›</span></a>`)}
        </section>
      </div>
    </div>
  </div>`;
}
