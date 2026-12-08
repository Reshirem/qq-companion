import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';
export type LlmProviderPreset = 'opencode-go' | 'opencode-console' | 'custom';

export interface GrokConfig {
  cli: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  readOnlyGuard: boolean;
  compactPrompt: string;
}

export interface QQRemindersConfig {
  private: boolean;
  atMention: boolean;
  reply: boolean;
  roleCardName: boolean;
  keyword: boolean;
  poke: boolean;
  groupFollowup: boolean;
  groupActivity: boolean;
}

export interface QQConfig {
  enabled: boolean;
  ntqqStateDir: string;
  ownerQQ: string;
  allow: { private: string[]; groups: string[] };
  deny: { private: string[]; groups: string[] };
  allowAllWhenEmpty: boolean;
  attentionKeywords: string[];
  sendDelayPerCharMs: number;
  reminders: QQRemindersConfig;
}

export interface SleepScheduleConfig {
  enabled: boolean;
  sleepTime: string;
  wakeTime: string;
}

export interface SchedulerConfig {
  hotWindowMs: number;
  hotDebounceMs: number;
  hotExtendMs: number;
  hotMaxDebounceMs: number;
  coldAggregateMs: number;
  coldCooldownMs: number;
  sleepSchedule: SleepScheduleConfig;
}

export interface LlmProviderConfig {
  id: string;
  name: string;
  preset: LlmProviderPreset;
  baseUrl: string;
  systemOneUrl: string;
  apiKey: string;
  apiKeyEnv: string;
}

export interface DecisionGateConfig {
  enabled: boolean;
  dryRun: boolean;
  providerId: string;
  model: string;
  fallbackModel: string;
  ignoreConfidence: number;
  contextMessages: number;
  timeoutMs: number;
  includeImages: boolean;
  ignoreIdleLoneSticker: boolean;
  roleProfileEnabled: boolean;
  roleProfileProviderId: string;
  roleProfileModel: string;
  roleWakeHint: string;
}

export interface MemoryConfig {
  enabled: boolean;
  baseUrl: string;
  namespace: string;
  apiKey: string;
  apiKeyEnv: string;
  timeoutMs: number;
}

export type WebSearchPriority = 'tavily-first' | 'deepseek-first';

export interface WebSearchConfig {
  enabled: boolean;
  priority: WebSearchPriority;
  tavilyApiKey: string;
  tavilyApiKeyEnv: string;
  deepseekApiKey: string;
  deepseekApiKeyEnv: string;
  deepseekBaseUrl: string;
  deepseekModel: string;
  bingFallback: boolean;
  maxResults: number;
  maxFetchChars: number;
  timeoutMs: number;
}

export interface AutonomyConfig {
  enabled: boolean;
  minIntervalMin: number;
  maxIntervalMin: number;
  model: string;
  reasoningEffort: ReasoningEffort | '';
  readOnlyGuard: boolean;
  timeoutMs: number;
  proactiveAllowPrivate: boolean;
  proactiveAllowGroups: string[];
  proactiveCooldownMin: number;
  maxDailyProactivePerKey: number;
  requireReplyBeforeFollowup: boolean;
  defaultThoughtTtlHours: number;
}

export type AgyPermissionMode = 'auto' | 'accept-edits' | 'plan' | 'bypass';

export interface DevConfig {
  enabled: boolean;
  cli: string;
  model: string;
  permissionMode: AgyPermissionMode;
  sandbox: boolean;
  defaultProjectsDir: string;
  maxConcurrent: number;
  timeoutMin: number;
  min5hPct: number;
  minWeeklyPct: number;
  usageCacheSec: number;
}

export interface CompanionConfig {
  port: number;
  consoleToken: string;
  rolesDir: string;
  activeRole: string;
  grok: GrokConfig;
  eval: { enabled: boolean };
  qq: QQConfig;
  scheduler: SchedulerConfig;
  autonomy: AutonomyConfig;
  dev: DevConfig;
  llmProviders: { providers: LlmProviderConfig[] };
  decisionGate: DecisionGateConfig;
  memory: MemoryConfig;
  webSearch: WebSearchConfig;
}

export interface RuntimeState {
  sessionId: string;
  sleeping: boolean;
  updatedAt: string;
}

export interface RoleCardInfo {
  name: string;
  fileName: string;
  bytes: number;
}

export const CORE_PROMPT_MAX_BYTES = 5 * 1024;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const HHMM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const VALID_EFFORTS = new Set<ReasoningEffort>(['low', 'medium', 'high', 'xhigh']);
const VALID_PRESETS = new Set<LlmProviderPreset>(['opencode-go', 'opencode-console', 'custom']);
const VALID_AGY_MODES = new Set<AgyPermissionMode>(['auto', 'accept-edits', 'plan', 'bypass']);

export function normalizeAgyPermissionMode(
  val: unknown,
  fallback: AgyPermissionMode = 'auto',
): AgyPermissionMode {
  const s = String(val ?? '').trim().toLowerCase() as AgyPermissionMode;
  return VALID_AGY_MODES.has(s) ? s : fallback;
}

const DEFAULT_PROVIDERS: LlmProviderConfig[] = [
  {
    id: 'opencode-go',
    name: 'OpenCode Go',
    preset: 'opencode-go',
    baseUrl: '',
    systemOneUrl: '',
    apiKey: '',
    apiKeyEnv: 'OPENCODE_API_KEY',
  },
];

const DEFAULT_CONFIG: CompanionConfig = {
  port: 3200,
  consoleToken: '',
  rolesDir: './roles',
  activeRole: '',
  grok: {
    cli: 'grok',
    model: 'grok-4.7',
    reasoningEffort: 'low',
    readOnlyGuard: true,
    compactPrompt:
      '请用轻松自然的生活与聊天回忆视角总结近期对话、人物互动和未完话题，保留关键事实与气氛，不要写成软件工程任务报告。',
  },
  eval: { enabled: true },
  qq: {
    enabled: false,
    ntqqStateDir: './state',
    ownerQQ: '',
    allow: { private: [], groups: [] },
    deny: { private: [], groups: [] },
    allowAllWhenEmpty: false,
    attentionKeywords: [],
    sendDelayPerCharMs: 20,
    reminders: {
      private: true,
      atMention: true,
      reply: true,
      roleCardName: true,
      keyword: true,
      poke: true,
      groupFollowup: true,
      groupActivity: false,
    },
  },
  scheduler: {
    hotWindowMs: 240_000,
    hotDebounceMs: 5_000,
    hotExtendMs: 3_000,
    hotMaxDebounceMs: 10_000,
    coldAggregateMs: 60_000,
    coldCooldownMs: 1_200_000,
    sleepSchedule: { enabled: false, sleepTime: '', wakeTime: '' },
  },
  llmProviders: { providers: DEFAULT_PROVIDERS },
  decisionGate: {
    enabled: false,
    dryRun: true,
    providerId: 'opencode-go',
    model: 'gemini-decision-1',
    fallbackModel: 'jev-1.14',
    ignoreConfidence: 0.78,
    contextMessages: 10,
    timeoutMs: 5000,
    includeImages: true,
    ignoreIdleLoneSticker: true,
    roleProfileEnabled: true,
    roleProfileProviderId: '',
    roleProfileModel: 'gemini-4-argon',
    roleWakeHint: '',
  },
  memory: {
    enabled: false,
    baseUrl: 'http://127.0.0.1:8080',
    namespace: 'qq-companion',
    apiKey: '',
    apiKeyEnv: 'AMEMORIX_API_KEY',
    timeoutMs: 45_000,
  },
  webSearch: {
    enabled: true,
    priority: 'tavily-first',
    tavilyApiKey: '',
    tavilyApiKeyEnv: 'TAVILY_API_KEY',
    deepseekApiKey: '',
    deepseekApiKeyEnv: 'DEEPSEEK_API_KEY',
    deepseekBaseUrl: 'https://api.deepseek.com/anthropic/v1',
    deepseekModel: 'deepseek-v4-flash',
    bingFallback: true,
    maxResults: 5,
    maxFetchChars: 5_000,
    timeoutMs: 25_000,
  },
  autonomy: {
    enabled: false,
    minIntervalMin: 180,
    maxIntervalMin: 360,
    model: '',
    reasoningEffort: '',
    readOnlyGuard: true,
    timeoutMs: 300_000,
    proactiveAllowPrivate: true,
    proactiveAllowGroups: [],
    proactiveCooldownMin: 180,
    maxDailyProactivePerKey: 2,
    requireReplyBeforeFollowup: true,
    defaultThoughtTtlHours: 12,
  },
  dev: {
    enabled: false,
    cli: 'agy',
    model: 'gemini-4-neon-xhigh',
    permissionMode: 'auto',
    sandbox: false,
    defaultProjectsDir: 'state/grok-workspace/projects',
    maxConcurrent: 1,
    timeoutMin: 20,
    min5hPct: 20,
    minWeeklyPct: 15,
    usageCacheSec: 60,
  },
};

export function atomicWriteJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readJsonFile(filePath: string): Record<string, unknown> | null {
  try {
    let raw = fs.readFileSync(filePath, 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}

function clampFloat(val: unknown, fallback: number, min: number, max: number): number {
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

function str(val: unknown, fallback = ''): string {
  const s = typeof val === 'string' ? val.trim() : '';
  return s || fallback;
}

function idList(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  const out: string[] = [];
  for (const item of val) {
    const s = String(item ?? '').trim();
    if (/^[1-9]\d{4,19}$/.test(s) && !out.includes(s)) out.push(s);
  }
  return out;
}

function wordList(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  const out: string[] = [];
  for (const item of val) {
    const w = String(item ?? '').trim().normalize('NFKC');
    if (w.length >= 2 && w.length <= 64 && !out.includes(w)) out.push(w);
    if (out.length >= 50) break;
  }
  return out;
}

function normalizeProviders(raw: unknown): LlmProviderConfig[] {
  if (!Array.isArray(raw)) return DEFAULT_PROVIDERS.map((p) => ({ ...p }));
  const out: LlmProviderConfig[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const o = asObj(item);
    const id = str(o.id).toLowerCase();
    if (!id || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id) || seen.has(id)) continue;
    const presetRaw = str(o.preset, 'custom') as LlmProviderPreset;
    const preset: LlmProviderPreset = VALID_PRESETS.has(presetRaw) ? presetRaw : 'custom';
    seen.add(id);
    out.push({
      id,
      name: str(o.name, id),
      preset,
      baseUrl: preset === 'custom' ? str(o.baseUrl) : '',
      systemOneUrl: preset === 'custom' ? str(o.systemOneUrl) : '',
      apiKey: str(o.apiKey),
      apiKeyEnv: str(o.apiKeyEnv, preset === 'custom' ? '' : 'OPENCODE_API_KEY'),
    });
  }
  return out.length ? out : DEFAULT_PROVIDERS.map((p) => ({ ...p }));
}

function groupIdList(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  const out: string[] = [];
  for (const item of val) {
    const s = String(item ?? '').trim().replace(/^group:/i, '');
    if (/^[1-9]\d{4,19}$/.test(s) && !out.includes(s)) out.push(s);
  }
  return out;
}

export function normalizeOptionalEffort(value: unknown): ReasoningEffort | '' {
  const s = String(value ?? '').trim().toLowerCase() as ReasoningEffort;
  return VALID_EFFORTS.has(s) ? s : '';
}

export function normalizeEffort(value: unknown, fallback: ReasoningEffort = 'low'): ReasoningEffort {
  const s = String(value ?? '').trim().toLowerCase() as ReasoningEffort;
  return VALID_EFFORTS.has(s) ? s : fallback;
}

export function loadConfig(rootDir: string): CompanionConfig {
  const raw = readJsonFile(path.join(rootDir, 'config.json')) ?? {};
  const rawGrok = asObj(raw.grok);
  const rawEval = asObj(raw.eval);
  const rawQQ = asObj(raw.qq);
  const rawAllow = asObj(rawQQ.allow);
  const rawDeny = asObj(rawQQ.deny);
  const rawRem = asObj(rawQQ.reminders);
  const rawSched = asObj(raw.scheduler);
  const rawSleep = asObj(rawSched.sleepSchedule);
  const rawLlm = asObj(raw.llmProviders);
  const rawGate = asObj(raw.decisionGate);
  const rawMem = asObj(raw.memory);
  const rawWeb = asObj(raw.webSearch);
  const rawAuto = asObj(raw.autonomy);
  const rawDev = asObj(raw.dev);
  const autoMinMin = clampInt(rawAuto.minIntervalMin, DEFAULT_CONFIG.autonomy.minIntervalMin, 15, 1_440);
  const port = Number(raw.port);
  const sleepTime = HHMM_RE.test(str(rawSleep.sleepTime)) ? str(rawSleep.sleepTime) : '';
  const wakeTime = HHMM_RE.test(str(rawSleep.wakeTime)) ? str(rawSleep.wakeTime) : '';
  const hotDebounceMs = clampInt(rawSched.hotDebounceMs, DEFAULT_CONFIG.scheduler.hotDebounceMs, 1_000, 60_000);
  const ownerRaw = String(rawQQ.ownerQQ ?? '').trim();

  return {
    port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_CONFIG.port,
    consoleToken: str(raw.consoleToken),
    rolesDir: str(raw.rolesDir, DEFAULT_CONFIG.rolesDir),
    activeRole: str(raw.activeRole),
    grok: {
      cli: str(rawGrok.cli, DEFAULT_CONFIG.grok.cli),
      model: str(rawGrok.model, DEFAULT_CONFIG.grok.model),
      reasoningEffort: normalizeEffort(rawGrok.reasoningEffort, DEFAULT_CONFIG.grok.reasoningEffort),
      readOnlyGuard: rawGrok.readOnlyGuard !== false,
      compactPrompt: str(rawGrok.compactPrompt, DEFAULT_CONFIG.grok.compactPrompt),
    },
    eval: { enabled: rawEval.enabled !== false },
    qq: {
      enabled: rawQQ.enabled === true,
      ntqqStateDir: str(rawQQ.ntqqStateDir, DEFAULT_CONFIG.qq.ntqqStateDir),
      ownerQQ: /^[1-9]\d{4,19}$/.test(ownerRaw) ? ownerRaw : '',
      allow: { private: idList(rawAllow.private), groups: idList(rawAllow.groups) },
      deny: { private: idList(rawDeny.private), groups: idList(rawDeny.groups) },
      allowAllWhenEmpty: rawQQ.allowAllWhenEmpty === true,
      attentionKeywords: wordList(rawQQ.attentionKeywords),
      sendDelayPerCharMs: clampInt(rawQQ.sendDelayPerCharMs, DEFAULT_CONFIG.qq.sendDelayPerCharMs, 0, 500),
      reminders: {
        private: rawRem.private !== false,
        atMention: rawRem.atMention !== false,
        reply: rawRem.reply !== false,
        roleCardName: rawRem.roleCardName !== false,
        keyword: rawRem.keyword !== false,
        poke: rawRem.poke !== false,
        groupFollowup: rawRem.groupFollowup !== false,
        groupActivity: rawRem.groupActivity === true,
      },
    },
    scheduler: {
      hotWindowMs: clampInt(rawSched.hotWindowMs, DEFAULT_CONFIG.scheduler.hotWindowMs, 30_000, 1_800_000),
      hotDebounceMs,
      hotExtendMs: clampInt(rawSched.hotExtendMs, DEFAULT_CONFIG.scheduler.hotExtendMs, 0, 30_000),
      hotMaxDebounceMs: clampInt(rawSched.hotMaxDebounceMs, DEFAULT_CONFIG.scheduler.hotMaxDebounceMs, hotDebounceMs, 120_000),
      coldAggregateMs: clampInt(rawSched.coldAggregateMs, DEFAULT_CONFIG.scheduler.coldAggregateMs, 5_000, 600_000),
      coldCooldownMs: clampInt(rawSched.coldCooldownMs, DEFAULT_CONFIG.scheduler.coldCooldownMs, 60_000, 14_400_000),
      sleepSchedule: {
        enabled: rawSleep.enabled === true && Boolean(sleepTime && wakeTime && sleepTime !== wakeTime),
        sleepTime,
        wakeTime,
      },
    },
    autonomy: {
      enabled: rawAuto.enabled === true,
      minIntervalMin: autoMinMin,
      maxIntervalMin: clampInt(rawAuto.maxIntervalMin, Math.max(autoMinMin, DEFAULT_CONFIG.autonomy.maxIntervalMin), autoMinMin, 1_440),
      model: str(rawAuto.model),
      reasoningEffort: normalizeOptionalEffort(rawAuto.reasoningEffort),
      readOnlyGuard: rawAuto.readOnlyGuard !== false,
      timeoutMs: clampInt(rawAuto.timeoutMs, DEFAULT_CONFIG.autonomy.timeoutMs, 30_000, 900_000),
      proactiveAllowPrivate: rawAuto.proactiveAllowPrivate !== false,
      proactiveAllowGroups: groupIdList(rawAuto.proactiveAllowGroups),
      proactiveCooldownMin: clampInt(rawAuto.proactiveCooldownMin, DEFAULT_CONFIG.autonomy.proactiveCooldownMin, 5, 1_440),
      maxDailyProactivePerKey: clampInt(rawAuto.maxDailyProactivePerKey, DEFAULT_CONFIG.autonomy.maxDailyProactivePerKey, 1, 20),
      requireReplyBeforeFollowup: rawAuto.requireReplyBeforeFollowup !== false,
      defaultThoughtTtlHours: clampInt(rawAuto.defaultThoughtTtlHours, DEFAULT_CONFIG.autonomy.defaultThoughtTtlHours, 1, 168),
    },
    dev: {
      enabled: rawDev.enabled === true,
      cli: str(rawDev.cli, DEFAULT_CONFIG.dev.cli),
      model: str(rawDev.model, DEFAULT_CONFIG.dev.model),
      permissionMode: normalizeAgyPermissionMode(rawDev.permissionMode, DEFAULT_CONFIG.dev.permissionMode),
      sandbox: rawDev.sandbox === true,
      defaultProjectsDir: str(rawDev.defaultProjectsDir, DEFAULT_CONFIG.dev.defaultProjectsDir),
      maxConcurrent: clampInt(rawDev.maxConcurrent, DEFAULT_CONFIG.dev.maxConcurrent, 1, 4),
      timeoutMin: clampInt(rawDev.timeoutMin, DEFAULT_CONFIG.dev.timeoutMin, 0, 180),
      min5hPct: clampInt(rawDev.min5hPct, DEFAULT_CONFIG.dev.min5hPct, 0, 100),
      minWeeklyPct: clampInt(rawDev.minWeeklyPct, DEFAULT_CONFIG.dev.minWeeklyPct, 0, 100),
      usageCacheSec: clampInt(rawDev.usageCacheSec, DEFAULT_CONFIG.dev.usageCacheSec, 5, 600),
    },
    llmProviders: { providers: normalizeProviders(rawLlm.providers) },
    decisionGate: {
      enabled: rawGate.enabled === true,
      dryRun: rawGate.dryRun !== false,
      providerId: str(rawGate.providerId, DEFAULT_CONFIG.decisionGate.providerId).toLowerCase(),
      model: str(rawGate.model, DEFAULT_CONFIG.decisionGate.model),
      fallbackModel: typeof rawGate.fallbackModel === 'string'
        ? rawGate.fallbackModel.trim()
        : DEFAULT_CONFIG.decisionGate.fallbackModel,
      ignoreConfidence: clampFloat(rawGate.ignoreConfidence, DEFAULT_CONFIG.decisionGate.ignoreConfidence, 0.4, 0.99),
      contextMessages: clampInt(rawGate.contextMessages, DEFAULT_CONFIG.decisionGate.contextMessages, 3, 30),
      timeoutMs: clampInt(rawGate.timeoutMs, DEFAULT_CONFIG.decisionGate.timeoutMs, 1_000, 30_000),
      includeImages: rawGate.includeImages !== false,
      ignoreIdleLoneSticker: rawGate.ignoreIdleLoneSticker !== false,
      roleProfileEnabled: rawGate.roleProfileEnabled !== false,
      roleProfileProviderId: str(rawGate.roleProfileProviderId).toLowerCase(),
      roleProfileModel: str(rawGate.roleProfileModel, DEFAULT_CONFIG.decisionGate.roleProfileModel),
      roleWakeHint: str(rawGate.roleWakeHint).slice(0, 600),
    },
    memory: {
      enabled: rawMem.enabled === true,
      baseUrl: str(rawMem.baseUrl, DEFAULT_CONFIG.memory.baseUrl),
      namespace: str(rawMem.namespace, DEFAULT_CONFIG.memory.namespace),
      apiKey: str(rawMem.apiKey),
      apiKeyEnv: str(rawMem.apiKeyEnv, DEFAULT_CONFIG.memory.apiKeyEnv),
      timeoutMs: clampInt(rawMem.timeoutMs, DEFAULT_CONFIG.memory.timeoutMs, 1_000, 120_000),
    },
    webSearch: {
      enabled: rawWeb.enabled !== false,
      priority: str(rawWeb.priority) === 'deepseek-first' ? 'deepseek-first' : 'tavily-first',
      tavilyApiKey: str(rawWeb.tavilyApiKey),
      tavilyApiKeyEnv: str(rawWeb.tavilyApiKeyEnv, DEFAULT_CONFIG.webSearch.tavilyApiKeyEnv),
      deepseekApiKey: str(rawWeb.deepseekApiKey),
      deepseekApiKeyEnv: str(rawWeb.deepseekApiKeyEnv, DEFAULT_CONFIG.webSearch.deepseekApiKeyEnv),
      deepseekBaseUrl: str(rawWeb.deepseekBaseUrl, DEFAULT_CONFIG.webSearch.deepseekBaseUrl).replace(/\/+$/, ''),
      deepseekModel: str(rawWeb.deepseekModel, DEFAULT_CONFIG.webSearch.deepseekModel),
      bingFallback: rawWeb.bingFallback !== false,
      maxResults: clampInt(rawWeb.maxResults, DEFAULT_CONFIG.webSearch.maxResults, 1, 10),
      maxFetchChars: clampInt(rawWeb.maxFetchChars, DEFAULT_CONFIG.webSearch.maxFetchChars, 1_000, 12_000),
      timeoutMs: clampInt(rawWeb.timeoutMs, DEFAULT_CONFIG.webSearch.timeoutMs, 3_000, 60_000),
    },
  };
}

export function resolveSecretField(
  configKey: string | undefined,
  envName: string | undefined,
): { key: string; source: 'config' | 'env' | 'none'; matchedEnv: string } {
  const fromConfig = String(configKey ?? '').trim();
  if (fromConfig) return { key: fromConfig, source: 'config', matchedEnv: '' };
  const env = String(envName ?? '').trim();
  if (env) {
    const val = String(process.env[env] ?? '').trim();
    if (val) return { key: val, source: 'env', matchedEnv: env };
  }
  return { key: '', source: 'none', matchedEnv: '' };
}

export function resolveMemoryApiKey(mem: MemoryConfig): { key: string; source: 'config' | 'env' | 'none'; matchedEnv: string } {
  return resolveSecretField(mem.apiKey, mem.apiKeyEnv);
}

export function resolveWebSearchKeys(ws: WebSearchConfig): {
  tavily: { key: string; source: 'config' | 'env' | 'none'; matchedEnv: string };
  deepseek: { key: string; source: 'config' | 'env' | 'none'; matchedEnv: string };
} {
  return {
    tavily: resolveSecretField(ws.tavilyApiKey, ws.tavilyApiKeyEnv),
    deepseek: resolveSecretField(ws.deepseekApiKey, ws.deepseekApiKeyEnv),
  };
}

export function saveConfig(rootDir: string, cfg: CompanionConfig): void {
  atomicWriteJson(path.join(rootDir, 'config.json'), cfg);
}

export function collectConfigSecrets(cfg: CompanionConfig, consoleToken: string): string[] {
  const out = [consoleToken, cfg.consoleToken];
  for (const p of cfg.llmProviders.providers) {
    if (p.apiKey) out.push(p.apiKey);
  }
  const memKey = resolveMemoryApiKey(cfg.memory).key;
  if (memKey) out.push(memKey);
  const wsKeys = resolveWebSearchKeys(cfg.webSearch);
  if (wsKeys.tavily.key) out.push(wsKeys.tavily.key);
  if (wsKeys.deepseek.key) out.push(wsKeys.deepseek.key);
  return out;
}

export function ensureConsoleToken(rootDir: string, cfg: CompanionConfig): string {
  if (TOKEN_RE.test(cfg.consoleToken)) return cfg.consoleToken;
  const tokenPath = path.join(rootDir, 'state', 'console-token');
  try {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (TOKEN_RE.test(existing)) return existing;
  } catch {}
  const generated = crypto.randomBytes(24).toString('base64url');
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  fs.writeFileSync(tokenPath, generated + '\n', { encoding: 'utf8', mode: 0o600 });
  return generated;
}

export function loadRuntimeState(rootDir: string): RuntimeState {
  const raw = readJsonFile(path.join(rootDir, 'state', 'runtime.json'));
  return {
    sessionId: typeof raw?.sessionId === 'string' ? raw.sessionId.trim() : '',
    sleeping: raw?.sleeping === true,
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : '',
  };
}

export function saveRuntimeState(rootDir: string, patch: Partial<RuntimeState>): RuntimeState {
  const prev = loadRuntimeState(rootDir);
  const next: RuntimeState = {
    sessionId: patch.sessionId !== undefined ? patch.sessionId : prev.sessionId,
    sleeping: patch.sleeping !== undefined ? patch.sleeping : prev.sleeping,
    updatedAt: patch.updatedAt || new Date().toISOString(),
  };
  atomicWriteJson(path.join(rootDir, 'state', 'runtime.json'), next);
  return next;
}

export function resolveRolesDir(rootDir: string, cfg: CompanionConfig): string {
  const primary = path.resolve(rootDir, cfg.rolesDir);
  if (fs.existsSync(primary)) return primary;
  const local = path.join(rootDir, 'roles');
  return fs.existsSync(local) ? local : primary;
}

export function listRoleCards(rootDir: string, cfg: CompanionConfig): RoleCardInfo[] {
  const dir = resolveRolesDir(rootDir, cfg);
  if (!fs.existsSync(dir)) return [];
  const items: RoleCardInfo[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
    if (entry.name.toLowerCase() === 'readme.md') continue;
    try {
      const stat = fs.statSync(path.join(dir, entry.name));
      items.push({ name: entry.name.slice(0, -3), fileName: entry.name, bytes: stat.size });
    } catch {}
  }
  return items.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

export function readRoleCard(rootDir: string, cfg: CompanionConfig, roleName: string): string {
  const clean = roleName.trim();
  if (!clean || /[\\/]|\.\./.test(clean)) return '';
  try {
    let raw = fs.readFileSync(path.join(resolveRolesDir(rootDir, cfg), `${clean}.md`), 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    return raw.trim();
  } catch {
    return '';
  }
}

export function buildSystemPrompt(rootDir: string, cfg: CompanionConfig): {
  prompt: string;
  coreBytes: number;
  roleBytes: number;
  roleName: string;
  coreOverBudget: boolean;
} {
  let core = '';
  try {
    core = fs.readFileSync(path.join(rootDir, 'prompts', 'core.md'), 'utf8').trim();
  } catch {
    core = '你是下方角色卡所描述的角色，不是编程助手或客服界面。';
  }
  const coreBytes = Buffer.byteLength(core, 'utf8');
  const roleName = cfg.activeRole.trim();
  const roleContent = roleName ? readRoleCard(rootDir, cfg, roleName) : '';
  const roleBytes = Buffer.byteLength(roleContent, 'utf8');
  return {
    prompt: roleContent ? `${core}\n\n---\n\n【当前角色卡：${roleName}】\n\n${roleContent}` : core,
    coreBytes,
    roleBytes,
    roleName: roleContent ? roleName : '',
    coreOverBudget: coreBytes > CORE_PROMPT_MAX_BYTES,
  };
}
