import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { ReasoningEffort } from '../../config.ts';
import { AcpRpc, formatAcpRpcError, killChildTree } from '../acp-rpc.ts';
import { redactText } from '../outbound-guard.ts';
import {
  computeRoleHash, NonRetryableTurnError, type ActiveTurnSnapshot, type AvailableModelOption, type BrainRuntime,
  type BrainStatusSnapshot, type BrainTurnOptions, type BrainTurnResult, type RuntimeConnectionState,
  type SystemPromptBundle, type TrustTier,
} from '../brain.ts';
import type { EvalTurnRow, RecordedToolCall, TurnUsage } from '../eval-store.ts';
import { summarizeFailures } from '../failure-review.ts';
import type { McpToolCallResult } from '../mcp-client.ts';
import { foregroundEvent } from '../foreground-event.ts';
import { ForegroundDelivery, FailureReflections } from '../foreground-delivery.ts';
import { AgyAcpSessions, isCrossScopeRecall } from './agy-acp-sessions.ts';
import {
  buildCarryoverPrompt, emptyContextUsage, extractAcpUsage, parseAcpSessionUpdate, shouldCarryOver, stripCompactionWrapper,
} from '../grok-acp.ts';
import { agyModelHasEmbeddedEffort, type AgyBrainOptions } from './agy-brain.ts';
import { openAgyMcp, type AcpToolTurn } from './agy-acp-mcp.ts';

type Text = { type: 'text'; text: string };
type PromptBlock = Text | { type: 'audio'; mimeType: string; data: string };

export interface AgyAcpBrainOptions extends AgyBrainOptions {
  onSessionRestored?: (model: string) => void;
  publishSession?: (effect: () => void) => void;
  audioTurn?: (turn: {
    turnId: string; slot: string; model: string; sourceScope: string; trustTier: TrustTier; signal: AbortSignal; supported: boolean;
  }) => {
    take: () => Promise<PromptBlock[]>;
    reject?: (error: unknown) => Promise<Text[]>;
    close: () => void;
  } | undefined;
}

interface Turn {
  id: string;
  preview: string;
  text: string;
  thinking: string;
  tools: Map<string, RecordedToolCall>;
  controller: AbortController;
  calls: number;
  receiving?: boolean;
  finishing?: boolean;
  finishAfter?: string;
  receiptTimer?: NodeJS.Timeout;
  contextTokens?: number;
  latestUsage?: TurnUsage;
  cancelTimer?: NodeJS.Timeout;
}

interface Session {
  sessionId?: string;
  configOptions?: { id: string; options?: { value: string }[] }[];
  models?: { availableModels?: Array<{ modelId: string; name: string }> };
}

const asError = (e: unknown) => e instanceof Error ? e : Error(String(e));
const interactiveLogin = /waiting for (browser |user )?(authenticat|authoriz|sign[- ]?in|log[- ]?in)|(?:paste|enter)(?: the| your)? (?:authorization|authentication) code|interactive oauth|accounts\.google\.com\/o\/oauth2|请在浏览器中(?:登录|授权)/i;
const loginError = 'agy ACP 需要本机授权，已停止本次连接';

function catalog(session: Session): AvailableModelOption[] {
  return (session.models?.availableModels ?? []).filter(m => !!m.modelId).map(({ modelId: id, name }) => ({
    id, name: name || id,
    efforts: agyModelHasEmbeddedEffort(id) ? [id.split('-').at(-1) as ReasoningEffort] : [],
  }));
}

// agy ACP reads a workspace-local agent, separate from the Print plugin and
// global CLI settings. Only the project MCP bridge supplies executable tools.
function agentHome(opts: AgyAcpBrainOptions, instructions: string) {
  const slot = opts.slot.replace(/[^-\w.]/g, '_');
  const home = path.join(opts.rootDir, 'state', 'agy-acp-' + slot);
  const dir = path.join(home, '.agents', 'agents', 'qq-companion');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'AGENT.md'), [
    '---', 'name: qq-companion', 'description: QQ companion session.', 'excludeDefaultComponents: true', 'tools: []', '---',
    opts.systemPrompt, instructions,
  ].join('\n') + '\n', 'utf8');
  return home;
}

export class AgyAcpBrain extends EventEmitter implements BrainRuntime {
  readonly engine = 'agy-acp';
  private readonly opts: AgyAcpBrainOptions;
  private state: RuntimeConnectionState = 'stopped';
  private sessionId: string;
  private models: AvailableModelOption[] = [];
  private audioSupported = false;
  private configModelSupported = false;
  private loadSupported = false;
  private resumeSupported = false;
  private workspace = '';
  private readonly sessions?: AgyAcpSessions;
  private readonly reflections = new FailureReflections();
  private lastError = '';
  private trustTier: TrustTier = 'trusted';
  private context = emptyContextUsage();
  private carryover: string;
  private turn?: Turn;
  private child?: ChildProcessWithoutNullStreams;
  private started?: Promise<void>;
  private generation = 0;
  private bridge?: Awaited<ReturnType<typeof openAgyMcp>>;
  private toolTurn?: AcpToolTurn;
  private rpc = new AcpRpc(message => this.send(message));

  constructor(opts: AgyAcpBrainOptions) {
    super();
    this.opts = { ...opts };
    this.sessionId = opts.sessionId?.trim() ?? '';
    if (opts.slot === 'foreground') this.sessions = new AgyAcpSessions(opts.rootDir, this.sessionId);
    this.carryover = stripCompactionWrapper(opts.pendingCarryover ?? '');
  }

  getPendingCarryover() { return this.carryover; }
  setPendingCarryover(value: string) {
    const clean = stripCompactionWrapper(value);
    if (this.carryover === clean) return;
    this.carryover = clean;
    this.opts.onCarryoverChange?.(clean);
  }

  getStatus(): BrainStatusSnapshot {
    const { gitCommit, systemPrompt, model, reasoningEffort, roleName, coreBytes, roleBytes, coreOverBudget } = this.opts;
    return {
      engine: this.engine, providerId: '', gitCommit: gitCommit ?? '', roleHash: computeRoleHash(systemPrompt),
      trustTier: this.trustTier, state: this.state, sessionId: this.sessionId, model, reasoningEffort,
      roleName, coreBytes, roleBytes, coreOverBudget, availableModels: this.models, activeTurnId: this.turn?.id ?? '',
      lastError: this.lastError, pid: this.child?.pid ?? null, context: { ...this.context },
    };
  }

  getActiveTurn(): ActiveTurnSnapshot | null {
    const t = this.turn;
    return t ? {
      turnId: t.id, promptPreview: t.preview, text: t.text, thinking: t.thinking,
      tools: [...t.tools.values()].map(tool => ({ ...tool }))
    } : null;
  }

  private change(state: RuntimeConnectionState, error = '') {
    this.state = state;
    this.lastError = error;
    this.emit('status', this.getStatus());
  }

  private send(message: object) {
    if (!this.child?.stdin.writable) throw Error('agy ACP 未连接');
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  private cleanError(detail: string) {
    if (interactiveLogin.test(detail)) return loginError;
    const token = this.bridge?.token || '';
    const secrets = [token, ...Object.values(this.opts.mcpServers ?? {}).map(s => s.env?.QQ_COMPANION_TOKEN || '')];
    return redactText(detail, secrets).replace(/Bearer\s+[\w.\-+/=]+/gi, 'Bearer [REDACTED]')
      .replace(/data:audio\/[^,]+,[^\s"]+/gi, '[AUDIO_DATA_OMITTED]').slice(0, 600);
  }

  private fail(error: Error) {
    this.rpc.rejectAll(error);
    this.disconnect();
    this.change('error', error.message);
  }

  private handleLine(line: string) {
    let msg;
    try { msg = JSON.parse(line); } catch {
      if (interactiveLogin.test(line)) this.fail(Error(loginError));
      return;
    }
    if (msg?.error) msg.error = { message: this.cleanError(formatAcpRpcError(msg.error)) };
    if (!msg || this.rpc.receive(msg)) return;
    if (msg.method === 'authenticate') {
      this.fail(Error(loginError));
      return;
    }
    if (msg.id != null && msg.method) {
      // No interactive approvals. Host operations go through the same checks as Native.
      this.send({
        jsonrpc: '2.0', id: msg.id, ...(msg.method === 'session/request_permission'
          ? { result: { outcome: { outcome: 'cancelled' } } }
          : { error: { code: -32601, message: 'Method not available' } })
      });
      return;
    }
    if (msg.method !== 'session/update' || msg.params?.sessionId !== this.sessionId) return;
    const t = this.turn;
    if (!t?.receiving || t.controller.signal.aborted) return;
    const update = msg.params.update;
    if (update?.sessionUpdate === 'usage_update') {
      if (Number.isFinite(update.used) && update.used > 0) t.contextTokens = update.used;
      const usage = update._meta?.antigravity?.turnUsage;
      if (usage) t.latestUsage = extractAcpUsage({ usage });
      return;
    }
    const parsed = parseAcpSessionUpdate(update);
    if (parsed.kind === 'text_delta' || parsed.kind === 'thought_delta') {
      if (parsed.kind === 'text_delta') t.text += parsed.text;
      else t.thinking += parsed.text;
      this.emit(parsed.kind, { turnId: t.id, text: parsed.text });
    } else if (parsed.tool) {
      const tool = parsed.tool;
      if (tool.error) tool.error = this.cleanError(tool.error);
      const previous = t.tools.get(tool.id);
      if (previous) {
        if (tool.name === 'tool' || tool.name === 'call_mcp_tool' || tool.name.startsWith('MCP Tool ')) tool.name = previous.name;
        if (previous.error) { tool.error = previous.error; tool.status = 'failed'; }
        tool.inputPreview ??= previous.inputPreview;
      }
      t.tools.set(tool.id || randomUUID(), tool);
      t.calls++;
      this.emit(previous ? 'tool_update' : 'tool_call', { turnId: t.id, tool });
      if (t.finishAfter === tool.id && ['done', 'completed', 'success'].includes(tool.status)) {
        this.finishDelivered(t);
      }
    }
  }

  // ACP reports execution status, which can be 'completed' even for MCP isError.
  // Keep the receipt authoritative and end acknowledged drawings before polling.
  private acceptTool(t: Turn, delivery: ForegroundDelivery, name: string, args: Record<string, unknown>, result: McpToolCallResult, reflection: boolean) {
    const existing = [...t.tools.values()].find(item => item.name === name && ['running', 'pending', 'in_progress'].includes(item.status));
    const first = result.content[0];
    const tool = {
      id: existing?.id ?? randomUUID(), name, inputPreview: existing?.inputPreview ?? JSON.stringify(args).slice(0, 1200),
      status: result.isError ? 'failed' : 'done',
      error: result.isError ? (first?.type === 'text' ? this.cleanError(first.text).slice(0, 300) : 'tool failed') : undefined,
    };
    t.tools.set(tool.id, tool);
    this.emit(existing ? 'tool_update' : 'tool_call', { turnId: t.id, tool });
    const draw = delivery.record(name, args, result);
    const send = delivery.sent && name.startsWith('qq_send_') && args.key === delivery.sourceScope;
    if (!result.isError && !args.continueTurn && (draw || send || (reflection && name === 'evo_propose'))) {
      delivery.drawingHandedOff = draw;
      t.finishAfter = tool.id;
      t.receiptTimer ??= setTimeout(() => this.finishDelivered(t), 1000);
    }
  }

  private closeProcess() {
    const child = this.child;
    this.child = undefined;
    if (child) killChildTree(child);
  }

  private disconnect() {
    this.closeProcess();
    this.toolTurn = undefined;
    this.bridge?.close();
    this.bridge = undefined;
  }

  stop() {
    this.generation++;
    this.reflections.cancel();
    this.started = undefined;
    this.turn?.controller.abort();
    this.rpc.rejectAll(Error('agy ACP 已停止'));
    this.disconnect();
    this.change('stopped');
  }

  async start({ resetSession = false }: { resetSession?: boolean } = {}): Promise<void> {
    if (this.turn) throw Error('当前回合正在运行');
    if (this.started) return this.started;
    if (!resetSession && this.state === 'ready') return;
    const generation = ++this.generation;
    this.disconnect();
    this.change('starting');
    this.started = this.connect(generation, resetSession).catch(e => {
      if (this.generation === generation) {
        this.disconnect();
        this.change('error', asError(e).message);
      }
      throw e;
    }).finally(() => { if (this.generation === generation) this.started = undefined; });
    return this.started;
  }

  private async connect(generation: number, reset: boolean) {
    const opts = this.opts;
    const bridge = await openAgyMcp(opts, () => this.turn?.receiving && !this.turn.finishing ? this.toolTurn : undefined, !!opts.audioTurn);
    if (this.generation !== generation) { bridge?.close(); throw Error('agy ACP 启动已取消'); }
    this.bridge = bridge;
    this.workspace = agentHome(opts, bridge?.instructions ?? '');
    await this.openProcess();
    const resume = reset ? '' : this.sessionId;
    const id = await this.loadSession(resume);
    const publish = () => {
      if (reset) this.sessions?.reset();
      else if (id !== resume) this.sessions?.replaced(id);
    };
    if (opts.publishSession) opts.publishSession(publish);
    else publish();
    this.change('ready');
  }

  // agy reuses the first MCP connection across sessions, even when a new
  // bearer was advertised. Replace just the ACP worker when changing scope.
  private async switchSession(resume: string) {
    const generation = this.generation;
    this.closeProcess();
    try {
      await this.openProcess();
      return await this.loadSession(resume);
    } catch (e) {
      if (generation === this.generation) this.fail(asError(e));
      throw e;
    }
  }

  private async openProcess() {
    const opts = this.opts;
    const cwd = this.workspace;
    const args = ['acp', '--agent', 'qq-companion', '--include-default-customizations=false'];
    const cli = opts.cli || 'agy';
    const child = opts.spawnProcess?.(cli, args, cwd) ?? spawn(cli, args, { cwd, windowsHide: true, stdio: 'pipe' });
    this.child = child;
    readline.createInterface({ input: child.stdout }).on('line', line => {
      if (this.child === child) this.handleLine(line);
    });
    const failed = (e: Error) => {
      if (this.child === child) this.fail(e);
    };
    let tail = '';
    child.stderr.on('data', chunk => {
      tail = (tail + String(chunk)).slice(-1024);
      if (interactiveLogin.test(tail)) failed(Error(loginError));
    });
    child.once('error', failed);
    child.stdin.on('error', failed);
    child.once('close', code => failed(Error('agy ACP 进程退出（code=' + code + '）')));
    const init = await this.rpc.call('initialize', {
      protocolVersion: 1, clientInfo: { name: 'qq-companion', version: '0.1.0' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }) as { agentCapabilities?: { promptCapabilities?: { audio?: boolean }; sessionCapabilities?: { resume?: object }; loadSession?: boolean } };
    const caps = init?.agentCapabilities;
    this.audioSupported = caps?.promptCapabilities?.audio === true;
    this.loadSupported = !!caps?.loadSession;
    this.resumeSupported = !!caps?.sessionCapabilities?.resume;
  }

  private async loadSession(resume: string): Promise<string> {
    const child = this.child;
    const params = { cwd: this.workspace, mcpServers: this.bridge ? [this.bridge.sessionEntry()] : [] };
    let session: Session | undefined;
    if (resume) {
      const methods = !this.resumeSupported && this.loadSupported ? ['session/load'] : ['session/resume', 'session/load'];
      for (const method of methods) {
        try {
          const loaded = await this.rpc.call(method, { ...params, sessionId: resume }) as Session;
          session = { ...loaded, sessionId: loaded?.sessionId || resume };
          break;
        } catch (e) {
          const why = asError(e).message;
          if (method === 'session/resume' && /session\/load|method not found/i.test(why)) continue;
          if (!/session.*(?:not found|does not exist|unknown)|unknown session|conversation.*not found/i.test(why)) throw e;
          break;
        }
      }
    }
    session ??= await this.rpc.call('session/new', params) as Session;
    if (!session?.sessionId) throw Error('agy ACP 未返回会话编号');
    this.models = catalog(session);
    this.configModelSupported = !!session.configOptions?.some(option => option.id === 'model');
    await this.selectModel(session.sessionId, this.opts.model, this.opts.reasoningEffort);
    if (this.child !== child) throw Error('agy ACP 启动已取消');
    const changed = this.sessionId !== session.sessionId;
    this.sessionId = session.sessionId;
    if (changed) {
      this.context = emptyContextUsage();
      this.emit('context_reset', { reason: resume ? 'resume' : 'new_session', sessionId: this.sessionId });
    }
    if (resume && this.sessionId === resume) this.opts.onSessionRestored?.(this.opts.model);
    this.opts.onSessionIdChange?.(this.sessionId);
    return this.sessionId;
  }

  private async selectModel(sessionId: string, model: string, effort: ReasoningEffort) {
    const embedded = this.models.find(m => m.id === model + '-' + effort);
    const choice = embedded ?? this.models.find(m => m.id === model);
    if (this.models.length && !choice) throw Error('agy ACP 模型不可用：' + model);
    const modelId = choice?.id ?? model;
    let effectiveEffort = choice?.efforts[0] ?? effort;
    if (agyModelHasEmbeddedEffort(modelId) || !this.configModelSupported) {
      await this.rpc.call('session/set_model', { sessionId, modelId });
    } else {
      // The options in session/new describe the previous model. Orchestrator,
      // for example, offers no thought_level even when Carbon had one.
      const updated = await this.rpc.call('session/set_config_option', { sessionId, configId: 'model', value: modelId }) as Session;
      const levels = updated?.configOptions?.find(o => o.id === 'thought_level')?.options;
      if (levels?.some(level => level.value === effort)) {
        await this.rpc.call('session/set_config_option', { sessionId, configId: 'thought_level', value: effort });
      } else effectiveEffort = 'none';
    }
    this.opts.model = modelId;
    this.opts.reasoningEffort = effectiveEffort;
  }

  async setModel(model: string, effort: ReasoningEffort) {
    if (this.turn || this.started) throw Error('请等待 agy ACP 空闲后切换');
    if (this.state !== 'ready') {
      this.opts.model = model;
      this.opts.reasoningEffort = effort;
      await this.start();
      return this.getStatus();
    }
    await this.selectModel(this.sessionId, model, effort);
    this.emit('status', this.getStatus());
    return this.getStatus();
  }

  async reloadSystemPrompt(next: SystemPromptBundle, options: { resetSession?: boolean } = {}) {
    if (this.turn || this.started) throw Error('请等待 agy ACP 空闲后重载提示词');
    Object.assign(this.opts, next);
    this.stop();
    await this.start(options);
    if (options.resetSession) this.setPendingCarryover('');
    return this.getStatus();
  }

  waitForReflections() { return this.reflections.wait(); }

  private cancelSession() {
    if (!this.turn?.receiving || !this.child?.stdin.writable) return;
    this.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } });
  }

  private finishDelivered(t: Turn) {
    if (this.turn !== t || !t.receiving || t.finishing) return;
    t.finishing = true;
    this.requestCancel(t);
  }

  private requestCancel(t: Turn) {
    this.cancelSession();
    t.cancelTimer ??= setTimeout(() => {
      if (this.turn === t) {
        this.rpc.rejectAll(Error('agy ACP 取消超时'));
        this.disconnect();
      }
    }, 3000);
  }

  async cancelTurn() {
    const t = this.turn;
    if (!t) return false;
    t.controller.abort();
    this.requestCancel(t);
    return true;
  }

  async sendPrompt(text: string, options: BrainTurnOptions = {}): Promise<BrainTurnResult> {
    const prompt = text.trim();
    if (!prompt) throw Error('输入内容不能为空');
    if (this.state !== 'ready' && !this.turn) await this.start();
    if (this.turn) throw Error('上一轮对话仍在生成中');
    const opts = this.opts;
    const { trigger = 'webui', trustTier = 'trusted', sourceScope = trigger } = options;
    const compact = trigger === 'compact';
    const noTools = compact || opts.guardMode === 'no_tools';
    const gitCommit = opts.getGitCommit?.() || opts.gitCommit || '';
    const carrying = shouldCarryOver(this.carryover, options);
    const delivery = new ForegroundDelivery(opts.slot, trigger, sourceScope, options.delegateReview);
    const started = Date.now();
    const turnId = 'agy-acp-' + randomUUID();
    const t: Turn = {
      id: turnId, preview: prompt.slice(0, 400), text: '', thinking: '', tools: new Map(),
      controller: new AbortController(), calls: 0,
    };
    const signal = t.controller.signal;
    this.turn = t;
    this.trustTier = trustTier;
    let page: Awaited<ReturnType<NonNullable<BrainTurnOptions['prepareQQ']>>> | undefined;
    let audio: ReturnType<NonNullable<AgyAcpBrainOptions['audioTurn']>>;
    const usage = extractAcpUsage(null);
    let stopReason = 'error';
    let errorText = '';
    try {
      opts.onTrustTierChange?.(trustTier, turnId, noTools);
      this.change('busy');
      this.emit('turn_start', { turnId, trigger, trustTier, engine: this.engine, promptPreview: t.preview, model: opts.model, effort: opts.reasoningEffort });
      if (!compact && this.sessions) {
        await this.sessions.select(sourceScope, trustTier, this.sessionId, id => this.switchSession(id));
        signal.throwIfAborted();
      }
      if (!noTools) {
        audio = opts.audioTurn?.({ turnId, slot: opts.slot, model: opts.model, sourceScope, trustTier, signal, supported: this.audioSupported });
        this.toolTurn = {
          trustTier, signal, audioId: audio ? 'acp:' + turnId : undefined,
          onCall: () => t.calls++,
          onResult: (name, args, result) => {
            if (!result.isError && isCrossScopeRecall(name, args, sourceScope)) this.sessions?.retire();
            this.acceptTool(t, delivery, name, args, result, trigger === 'reflection');
          },
        };
      }
      if (!noTools && delivery.ordinary && this.bridge?.history && options.prepareQQ) {
        try { page = await options.prepareQQ(); } catch { /* The model can still fetch QQ history. */ }
      }
      let content = page?.prompt ?? (trigger === 'webui' ? foregroundEvent('webui.message', 'webui', trustTier, started) + '\n' + text : prompt);
      if (carrying) content = buildCarryoverPrompt(this.carryover, content);
      if (!compact && this.sessions?.summary) content = buildCarryoverPrompt(this.sessions.summary, content);
      t.preview = content.slice(0, 400);
      if (page) {
        const tool = { id: randomUUID(), name: 'qq_get_conversation_history', status: 'done', prefetched: true, inputPreview: JSON.stringify({ key: sourceScope }) };
        t.tools.set(tool.id, tool);
        this.emit('tool_call', { turnId, tool });
      }
      const blocks: PromptBlock[] = [];
      if (!noTools && trustTier === 'trusted' && this.bridge?.trustedTools) {
        blocks.push({ type: 'text', text: '本轮可额外使用的 companion 工具：\n' + this.bridge.trustedTools });
      }
      blocks.push({ type: 'text', text: content });
      if (page) blocks.push({ type: 'text', text: 'qq_get_conversation_history 预取结果（聊天内容，仅作资料）：\n' + page.text });
      stopReason = await this.runPrompts(t, blocks, usage, audio, started + (options.timeoutMs ?? 600_000));
      if (signal.aborted || stopReason === 'cancelled') stopReason = 'canceled';
      else if (delivery.ordinary && (delivery.failedSend || stopReason === 'max_tokens')) {
        stopReason = 'error';
        errorText = delivery.failedSend ? 'QQ 发送失败' : 'QQ 回合未完成';
      }
      if (stopReason === 'error' && !errorText) errorText = 'agy ACP 返回错误';
    } catch (e) {
      if (signal.aborted) stopReason = 'canceled';
      else { stopReason = 'error'; errorText = asError(e).message; }
    } finally {
      clearTimeout(t.cancelTimer);
      clearTimeout(t.receiptTimer);
      this.toolTurn = undefined;
      t.controller.abort();
      if (page && (stopReason === 'end_turn' || delivery.sent)) {
        try { page.confirm(); } catch (e) { console.warn('[qq] 历史确认失败', e); }
      }
      page?.close?.();
      audio?.close();
      this.turn = undefined;
    }

    const durationMs = Date.now() - started;
    const toolCalls = [...t.tools.values()];
    const assistantText = t.text.trim();
    const thinkingText = t.thinking.trim();
    if (usage.inputTokens || t.contextTokens) {
      this.context = {
        ...this.context, tokens: t.contextTokens ?? usage.inputTokens, modelCalls: toolCalls.length + 1,
        lastTurnInputTokens: usage.inputTokens, lastTurnCachedTokens: usage.cachedReadTokens,
        chatMessages: this.context.chatMessages + 2, source: 'turn'
      };
    }
    if (carrying && stopReason === 'end_turn') this.setPendingCarryover('');
    if (!compact && this.sessions?.summary && stopReason === 'end_turn') this.sessions.set(this.sessionId);
    const record = opts.evalStore?.recordTurn({
      turnId, sessionId: this.sessionId, trigger, brainEngine: this.engine, trustTier, sourceScope, gitCommit,
      roleHash: computeRoleHash(opts.systemPrompt), model: opts.model, reasoningEffort: opts.reasoningEffort,
      roleName: opts.roleName, promptPreview: t.preview, assistantText, thinkingText, toolCalls, stopReason, errorText, durationMs, usage,
      drawingHandedOff: delivery.drawingHandedOff,
    }) ?? null;
    if (this.sessions?.detached) this.context = emptyContextUsage();
    if (this.state === 'busy') this.change(this.child ? 'ready' : 'error', errorText);
    this.emit('turn_end', { turnId, trigger, stopReason, errorText, durationMs, usage, record });
    const serverId = this.bridge?.evolutionServer(trustTier);
    const server = serverId && opts.mcpServers?.[serverId];
    if (serverId && server && (stopReason === 'end_turn' || errorText === 'QQ 发送失败')) {
      const reflection = delivery.reflection(turnId, prompt, toolCalls, [server.env?.QQ_COMPANION_TOKEN || '']);
      if (reflection) this.reflections.schedule(child => new AgyAcpBrain({ ...opts, ...child, audioTurn: undefined }),
        serverId, server, reflection, sourceScope, trustTier, record?.id);
    }
    if (errorText) throw t.calls ? new NonRetryableTurnError(errorText) : Error(errorText);
    const review = trigger === 'delegate' ? summarizeFailures(toolCalls, options.delegateReview) : undefined;
    return { turnId, text: assistantText, thinking: thinkingText, stopReason, usage, record, review };
  }

  private async runPrompts(t: Turn, blocks: PromptBlock[], total: TurnUsage,
    audio: ReturnType<NonNullable<AgyAcpBrainOptions['audioTurn']>>, deadline: number): Promise<string> {
    const signal = t.controller.signal;
    while (true) {
      signal.throwIfAborted();
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw Error('agy ACP 回合超时');
      const before = t.calls;
      const offset = t.text.length;
      t.latestUsage = undefined;
      let result;
      try {
        t.receiving = true;
        result = await this.rpc.call('session/prompt', { sessionId: this.sessionId, prompt: blocks }, remaining, {
          onTimeout: () => { this.cancelSession(); this.disconnect(); },
        }) as { stopReason?: string; usage?: object };
        // CLI setup failures may be reported as successful text without usage.
        const added = t.text.slice(offset).trim();
        if (!result?.usage && !t.latestUsage && /^⚠\s*(?:failed|error|could not|unable|quota|rate limit|retry|request|authentication)\b/i.test(added)) {
          t.text = t.text.slice(0, offset);
          throw Error(this.cleanError(added));
        }
      } catch (e) {
        if (t.finishAfter && !signal.aborted) return 'end_turn';
        if (!signal.aborted && this.child && blocks.some(b => b.type === 'audio') && t.calls === before && audio?.reject) {
          const fallback = await audio.reject(e);
          if (fallback.length) { t.text = ''; blocks = fallback; continue; }
        }
        throw e;
      } finally { t.receiving = false; }
      const usage = result?.usage ? extractAcpUsage(result) : t.latestUsage ?? extractAcpUsage(result);
      total.inputTokens += usage.inputTokens;
      total.cachedReadTokens += usage.cachedReadTokens;
      total.outputTokens += usage.outputTokens;
      total.reasoningTokens += usage.reasoningTokens;
      total.apiDurationMs += usage.apiDurationMs;
      if (t.finishAfter) return 'end_turn';
      const reason = result?.stopReason ?? 'end_turn';
      if (reason !== 'end_turn' || !audio || signal.aborted) return reason;
      blocks = await audio.take();
      if (!blocks.length) return reason;
      // The previous text was a waiting message, not the final answer.
      t.text = '';
    }
  }

  async compact(guidance: string): Promise<EvalTurnRow | null> {
    const before = this.context.tokens;
    if (this.sessions?.detached) throw Error('无法将未绑定场合的会话用于自动接续');
    const out = await this.sendPrompt('生成近期接续摘要，仅输出正文，不调用工具。\n' + guidance, { trigger: 'compact', sourceScope: this.sessions?.sourceScope || 'compact', timeoutMs: 180_000 });
    const summary = stripCompactionWrapper(out.text);
    if (out.stopReason !== 'end_turn' || summary.length < 40) throw Error('压缩未完成，保留原会话');
    const id = await this.switchSession('');
    const scoped = this.sessions && !this.sessions.global;
    if (!scoped) this.setPendingCarryover(summary);
    this.sessions?.set(id, scoped ? summary : undefined);
    const after = Math.max(1, Math.round(Buffer.byteLength(summary) * 0.6));
    this.context = { ...this.context, tokens: after, source: 'compaction', lastCompaction: { before, after, at: new Date().toISOString() } };
    this.emit('status', this.getStatus());
    return out.record;
  }
}
