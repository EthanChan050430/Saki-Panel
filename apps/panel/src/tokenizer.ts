import { encoding_for_model, type TiktokenModel } from "tiktoken";

let encoder: ReturnType<typeof encoding_for_model> | null = null;
let currentModelName: string | null = null;

const modelFamilyMap: Record<string, TiktokenModel> = {
  "gpt-4": "gpt-4",
  "gpt-4o": "gpt-4o",
  "gpt-4-turbo": "gpt-4-turbo",
  "gpt-3.5-turbo": "gpt-3.5-turbo",
  "o1": "o1",
  "o1-mini": "o1-mini",
  "o3-mini": "o3-mini",
  "claude": "gpt-4",
  "deepseek": "gpt-4",
  "qwen": "gpt-4",
  "gemini": "gpt-4",
};

function resolveTiktokenModel(modelId: string): TiktokenModel {
  const lower = modelId.toLowerCase();
  for (const [key, model] of Object.entries(modelFamilyMap)) {
    if (lower.startsWith(key)) return model;
  }
  return "gpt-4";
}

function getEncoder(modelId: string): ReturnType<typeof encoding_for_model> {
  const tiktokenModel = resolveTiktokenModel(modelId);
  if (encoder && currentModelName === tiktokenModel) return encoder;
  if (encoder) encoder.free();
  encoder = encoding_for_model(tiktokenModel);
  currentModelName = tiktokenModel;
  return encoder;
}

export function countTokens(text: string, modelId: string = "gpt-4"): number {
  try {
    const enc = getEncoder(modelId);
    return enc.encode(text).length;
  } catch {
    return Math.ceil(text.length / 4);
  }
}

export interface ModelUsage {
  promptTokens: number;
  completionTokens: number;
  /** Subset of promptTokens, never added to the total again. Undefined means
   * the provider did not report cache usage; zero is a measured cache miss. */
  cachedPromptTokens?: number;
}

function usageNumber(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Read prompt/completion tokens from OpenAI, Anthropic, or Ollama payloads. */
export function extractProviderUsage(payload: unknown): ModelUsage | null {
  const root = asRecord(payload);
  if (!root) return null;
  // Anthropic's message_start carries usage inside message, while subsequent
  // message_delta events carry it at the top level.
  const usage = asRecord(root.usage) ?? asRecord(asRecord(root.message)?.usage);
  if (usage) {
    const cacheTokens = usageNumber(usage.cache_creation_input_tokens) + usageNumber(usage.cache_read_input_tokens);
    const cachedValue = usage.prompt_cache_hit_tokens ?? asRecord(usage.prompt_tokens_details)?.cached_tokens ?? usage.cache_read_input_tokens;
    const cachedPromptTokens = typeof cachedValue === "number" && Number.isFinite(cachedValue) && cachedValue >= 0
      ? Math.round(cachedValue) : undefined;
    const promptTokens =
      usageNumber(usage.prompt_tokens) ||
      (usageNumber(usage.input_tokens) + cacheTokens) ||
      usageNumber(usage.inputTokens) ||
      usageNumber(usage.prompt_eval_count) ||
      (usageNumber(usage.prompt_cache_hit_tokens) + usageNumber(usage.prompt_cache_miss_tokens));
    let completionTokens =
      usageNumber(usage.completion_tokens) ||
      usageNumber(usage.output_tokens) ||
      usageNumber(usage.outputTokens) ||
      usageNumber(usage.eval_count);
    const details = asRecord(usage.completion_tokens_details);
    const reasoning = usageNumber(details?.reasoning_tokens) || usageNumber(usage.reasoning_tokens);
    if (reasoning && completionTokens > 0 && reasoning > completionTokens) {
      completionTokens = reasoning;
    } else if (reasoning && completionTokens === 0) {
      completionTokens = reasoning;
    }
    const total = usageNumber(usage.total_tokens);
    if (total > 0 && promptTokens + completionTokens === 0) {
      return { promptTokens: total, completionTokens: 0 };
    }
    if (promptTokens + completionTokens > 0) {
      return { promptTokens, completionTokens, ...(cachedPromptTokens !== undefined ? { cachedPromptTokens: Math.min(cachedPromptTokens, promptTokens) } : {}) };
    }
  }
  const ollamaPrompt = usageNumber(root.prompt_eval_count);
  const ollamaCompletion = usageNumber(root.eval_count);
  if (ollamaPrompt + ollamaCompletion > 0) {
    return { promptTokens: ollamaPrompt, completionTokens: ollamaCompletion };
  }
  return null;
}

export function mergeModelUsage(current: ModelUsage | null, incoming: ModelUsage | null): ModelUsage | null {
  if (!current) return incoming;
  if (!incoming) return current;
  return {
    promptTokens: Math.max(current.promptTokens, incoming.promptTokens),
    completionTokens: Math.max(current.completionTokens, incoming.completionTokens),
    ...(current.cachedPromptTokens !== undefined || incoming.cachedPromptTokens !== undefined
      ? { cachedPromptTokens: Math.max(current.cachedPromptTokens ?? 0, incoming.cachedPromptTokens ?? 0) } : {})
  };
}

export function modelUsageTotal(usage: ModelUsage | null | undefined): number {
  if (!usage) return 0;
  return Math.max(0, usage.promptTokens + usage.completionTokens);
}

export function estimateModelCallTokens(
  prompt: string,
  completion = "",
  toolCalls?: unknown,
  modelId = "gpt-4",
  extraJson?: string
): number {
  let total = countTokens(prompt || "", modelId) + countTokens(completion || "", modelId);
  if (toolCalls && !(Array.isArray(toolCalls) && toolCalls.length === 0)) {
    try {
      total += countTokens(JSON.stringify(toolCalls), modelId);
    } catch {
      // ignore serialization failures
    }
  }
  if (extraJson) total += countTokens(extraJson, modelId);
  return total;
}

export function countMessageTokens(messages: Array<{ role: string; content: string }>, modelId: string = "gpt-4"): number {
  let total = 0;
  for (const message of messages) {
    total += 4;
    total += countTokens(message.role, modelId);
    total += countTokens(message.content, modelId);
  }
  total += 2;
  return total;
}

export interface TokenBudget {
  total: number;
  systemPrompt: number;
  history: number;
  scratchpad: number;
  tools: number;
  available: number;
}

const defaultContextWindowRules: ReadonlyArray<readonly [RegExp, number]> = [
  [/\bgemini-(?:2|3|1\.5)\b/i, 1_000_000],
  [/\bgpt-5(?:\.\d+)?(?:[-.]|$)/i, 200_000],
  [/\b(?:o3|o4)(?:[-.]|$)/i, 200_000],
  [/\bo1-mini\b/i, 128_000],
  [/\bo1(?:[-.]|$)/i, 200_000],
  [/\bclaude-(?:4|3\.[57]|3-[57]|sonnet-4|opus-4|haiku-4|3-opus|3-sonnet|3-haiku)/i, 200_000],
  [/\bgpt-4(?:\.[15]|o|-turbo)/i, 128_000],
  [/\bgpt-4-32k\b/i, 32_768],
  [/\bgpt-4(?:-\d{4})?$/i, 8_192],
  [/\bgpt-3\.5/i, 16_385],
  [/\bdeepseek-(?:chat|reasoner|v3|r1)/i, 128_000],
  [/\bdeepseek-v2/i, 65_536],
  [/\bglm-(?:5|4\.[5-9])/i, 128_000],
  [/\bqwen(?:3|2\.5|-plus|-turbo|-coder)/i, 128_000],
  [/\bqwen-max\b/i, 32_768],
  [/\b(?:kimi|moonshot|doubao-seed|doubao-1\.5)/i, 128_000],
  [/\bgemini-pro\b/i, 32_768],
];

export function getContextWindowSize(modelId: string): number {
  const normalized = (modelId ?? "").trim();
  if (!normalized) return 128_000;
  for (const [pattern, size] of defaultContextWindowRules) {
    if (pattern.test(normalized)) return size;
  }
  return 128_000;
}

export function calculateTokenBudget(
  modelId: string,
  systemPromptTokens: number,
  historyTokens: number,
  scratchpadTokens: number,
  toolsTokens: number
): TokenBudget {
  const total = getContextWindowSize(modelId);
  const reserved = 4096;
  const available = Math.max(0, total - systemPromptTokens - historyTokens - scratchpadTokens - toolsTokens - reserved);
  return {
    total,
    systemPrompt: systemPromptTokens,
    history: historyTokens,
    scratchpad: scratchpadTokens,
    tools: toolsTokens,
    available
  };
}

export function truncateToTokenLimit(text: string, maxTokens: number, modelId: string = "gpt-4"): string {
  const tokens = countTokens(text, modelId);
  if (tokens <= maxTokens) return text;
  const ratio = maxTokens / tokens;
  const charLimit = Math.floor(text.length * ratio * 0.95);
  return text.slice(0, charLimit);
}
