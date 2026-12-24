import type { ProviderWireApi, ReasoningEffort } from '../config.ts';

// The catalog and text endpoints are siblings, even when the saved URL includes an operation.
export function textApiBase(raw: string, wire: ProviderWireApi = 'openai-completions'): string {
  const clean = raw.trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (wire === 'anthropic-messages') {
    return clean.replace(/\/messages$/i, '').replace(/\/v1$/i, '') + '/v1';
  }
  if (wire === 'google-generative-ai') {
    const root = clean.replace(/\/models(?:\/[^/]+:(?:streamG|g)enerateContent)?$/i, '');
    return /^https?:\/\/[^/]+$/i.test(root) ? root + '/v1beta' : root;
  }
  return clean.replace(/\/(?:chat\/completions|responses)$/i, '');
}

export function wireHeaders(wire: ProviderWireApi, key: string): Record<string, string> {
  if (wire === 'anthropic-messages') return { 'anthropic-version': '2023-06-01', ...(key && { 'x-api-key': key }) };
  if (wire === 'google-generative-ai') return key ? { 'x-goog-api-key': key } : {};
  return key ? { authorization: 'Bearer ' + key } : {};
}

interface TextRequest {
  model: string;
  systemPrompt: string;
  userPrompt: string;
  limit: number;
  effort: ReasoningEffort | '';
  json: boolean;
  gate: boolean;
}

export function textRequest(wire: ProviderWireApi, base: string, opts: TextRequest) {
  const { model, systemPrompt, userPrompt, limit, effort, json, gate } = opts;
  if (wire === 'openai-responses') {
    return { url: base + '/responses', body: {
      model, instructions: systemPrompt, input: [{ role: 'user', content: [{ type: 'input_text', text: userPrompt }] }],
      store: false, stream: true, max_output_tokens: limit,
      ...(effort && { reasoning: { effort } }),
      ...(json && { text: { format: { type: 'json_object' } } }),
    } };
  }
  if (wire === 'anthropic-messages') {
    return { url: base + '/messages', body: {
      model, system: systemPrompt, messages: [{ role: 'user', content: userPrompt }], max_tokens: limit,
      ...(effort && effort !== 'none' && { output_config: { effort: effort === 'minimal' ? 'low' : effort } }),
    } };
  }
  if (wire === 'google-generative-ai') {
    const id = encodeURIComponent(model.replace(/^models\//, ''));
    const level = effort === 'max' || effort === 'xhigh' ? 'high' : effort;
    return { url: base + '/models/' + id + ':generateContent', body: {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig: {
        maxOutputTokens: limit,
        ...(json && { responseMimeType: 'application/json' }),
        ...(level && { thinkingConfig: level === 'none' ? { thinkingBudget: 0 } : { thinkingLevel: level.toUpperCase() } }),
      },
    } };
  }
  return { url: base + '/chat/completions', body: {
    model, temperature: gate ? 0 : 0.2, max_tokens: limit,
    ...(!gate && { stream: false }),
    ...(json && { response_format: { type: 'json_object' } }),
    ...(effort && { reasoning_effort: effort }),
    messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
  } };
}

type Row = Record<string, unknown>;
function row(value: unknown): Row {
  return value && typeof value === 'object' ? value as Row : {};
}
function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.map(row) : [];
}

// Some relays return one JSON object, others only accept a stream. Ignore partial
// deltas unless the stream has a terminal event. Prefer its authoritative output.
function responsesData(raw: string): Row {
  if (raw.trimStart().startsWith('{')) return row(JSON.parse(raw));
  let deltas = '';
  const done: Row[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const body = line.slice(5).trim();
    if (!body || body === '[DONE]') continue;
    const event = row(JSON.parse(body));
    if (event.type === 'response.output_text.delta') deltas += String(event.delta ?? '');
    if (event.type === 'response.output_item.done') done.push(row(event.item));
    if (event.type === 'response.failed' || event.type === 'error') {
      return { error: row(event.response).error ?? event.error ?? event };
    }
    if (event.type === 'response.completed' || event.type === 'response.incomplete') {
      const response = row(event.response);
      return {
        ...response, status: event.type === 'response.incomplete' ? 'incomplete' : response.status,
        output: rows(response.output).length ? response.output : done,
        output_text: response.output_text ?? deltas,
      };
    }
  }
  throw new Error('Responses 数据流未正常结束');
}

export function decodeTextReply(wire: ProviderWireApi, raw: string): { choice: Row; usage: Row; error?: string } {
  const data = wire === 'openai-responses' ? responsesData(raw) : row(JSON.parse(raw));
  const usage = row(data.usage);
  if (data.error) {
    const { code, type, message } = row(data.error);
    const detail = [code ?? type, message].filter(Boolean).join(' ');
    return { usage, choice: {}, error: detail || '供应商返回错误响应' };
  }
  if (wire === 'openai-responses') {
    const parts = rows(data.output).flatMap(item => item.type === 'message' ? rows(item.content) : []);
    const thinking = rows(data.output).flatMap(item => item.type === 'reasoning' ? rows(item.summary) : []);
    const content = parts.filter(p => p.type === 'output_text').map(p => p.text).join('') || data.output_text;
    const reason = row(data.incomplete_details).reason;
    const finish = reason === 'max_output_tokens' ? 'max_tokens' : data.status;
    return { usage, choice: { finish_reason: finish, message: { content, reasoning: thinking.map(p => p.text).join('\n') } } };
  }
  if (wire === 'anthropic-messages') {
    // Unlike OpenAI, Anthropic counts cache reads and writes separately from input_tokens.
    const input = Number(usage.input_tokens ?? 0) + Number(usage.cache_read_input_tokens ?? 0) + Number(usage.cache_creation_input_tokens ?? 0);
    return { usage: { ...usage, input_tokens: input }, choice: { finish_reason: data.stop_reason, message: { content: data.content } } };
  }
  if (wire === 'google-generative-ai') {
    const top = rows(data.candidates)[0];
    const parts = rows(row(top?.content).parts).map(p => ({ type: p.thought ? 'thinking' : 'text', text: p.text }));
    const meta = row(data.usageMetadata);
    return {
      choice: { finish_reason: top?.finishReason ?? row(data.promptFeedback).blockReason, message: { content: parts } },
      usage: {
        input_tokens: meta.promptTokenCount, cache_read_input_tokens: meta.cachedContentTokenCount,
        output_tokens: Number(meta.candidatesTokenCount ?? 0) + Number(meta.thoughtsTokenCount ?? 0),
        reasoning_tokens: meta.thoughtsTokenCount,
      },
    };
  }
  return { choice: rows(data.choices)[0] ?? {}, usage };
}
