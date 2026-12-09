import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";

// =============================================================================
// Langdock Model Gateway provider extension
//
// Langdock's Model Gateway (https://gateway.langdock.com) serves every
// workspace model (OpenAI, Anthropic, Google, Mistral, DeepSeek, ...) behind
// one key and one host, in three wire formats:
//   - OpenAI Chat Completions  POST /v1/chat/completions  (all chat models)
//   - OpenAI Responses         POST /v1/responses
//   - Anthropic Messages       POST /v1/messages          (all chat models)
//
// We register ONE provider, `langdock`, so a single `/login langdock` covers
// every model. Each model picks its wire format via a per-model `api`/`baseUrl`
// override, delegating to pi's built-in implementations:
//   - Claude                         anthropic-messages  (native adaptive
//                                    thinking + prompt caching)
//   - GPT, Gemini, Mistral, DeepSeek openai-completions
//
// The model list is discovered live from GET /v1/models at startup, which on
// the gateway reports context window, output cap, vision/tool support and the
// accepted reasoning efforts per model. If discovery fails (offline, no key)
// a built-in snapshot is used instead.
//
// Authentication: enter the key with `/login langdock` (stored by pi in
// ~/.pi/agent/auth.json), or set $LANGDOCK_API_KEY.
// =============================================================================

const GATEWAY = "https://gateway.langdock.com";
const PROVIDER = "langdock";
const OPENAI_BASE_URL = `${GATEWAY}/v1`;
// The Anthropic SDK appends `/v1/messages` itself, so no `/v1` here.
const ANTHROPIC_BASE_URL = GATEWAY;
const DISCOVERY_TIMEOUT_MS = 5000;

// pi requests up to `maxTokens` output tokens per turn. The gateway advertises
// caps of up to 128k, but Langdock charges actual usage (not the request cap),
// so a moderate default is plenty for a coding agent and avoids exceeding the
// context window when the prompt is large.
const MAX_OUTPUT_TOKENS_CAP = 32000;

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** One entry of the gateway's GET /v1/models response (only the fields we use). */
interface GatewayModel {
  id: string;
  owned_by?: string;
  context_window?: number;
  max_input_tokens?: number;
  max_output_tokens?: number;
  supports_vision?: boolean;
  supports_tools?: boolean;
  supports_reasoning?: boolean;
  allowed_reasoning_efforts?: string[] | null;
  operations?: string[];
}

// Snapshot of the gateway catalog (chat models only), taken 2026-12-09.
// Used only when live discovery fails. Format: [id, owner, contextWindow,
// maxInput, maxOutput, vision, efforts|null].
const FALLBACK: Array<[string, string, number, number, number, boolean, string[] | null]> = [
  ["claude-opus-5-5", "anthropic", 300000, 224000, 128000, true, ["none", "low", "medium", "high", "xhigh", "max"]],
  ["claude-sonnet-5-5", "anthropic", 300000, 224000, 128000, true, ["none", "low", "medium", "high", "xhigh"]],
  ["claude-haiku-5-5", "anthropic", 270000, 200000, 128000, true, ["none", "low", "medium", "high", "xhigh", "max"]],
  ["claude-opus-5", "anthropic", 300000, 224000, 128000, true, ["none", "low", "medium", "high", "xhigh", "max"]],
  ["claude-sonnet-5", "anthropic", 300000, 224000, 128000, true, ["none", "low", "medium", "high", "xhigh", "max"]],
  ["claude-opus-4-8", "anthropic", 300000, 224000, 128000, true, ["none", "low", "medium", "high", "xhigh", "max"]],
  ["claude-opus-4-6", "anthropic", 300000, 224000, 128000, true, ["none", "low", "medium", "high", "max"]],
  ["claude-sonnet-4-6", "anthropic", 300000, 224000, 128000, true, ["none", "low", "medium", "high", "max"]],
  ["claude-haiku-4-5", "anthropic", 200000, 200000, 64000, true, null],
  ["gpt-6.2-astra", "openai", 270000, 200000, 128000, true, ["low", "medium", "high", "xhigh", "max"]],
  ["gpt-6.2-sol", "openai", 270000, 200000, 128000, true, ["low", "medium", "high", "xhigh", "max"]],
  ["gpt-6.1-sol", "openai", 270000, 200000, 128000, true, ["low", "medium", "high", "xhigh", "max"]],
  ["gpt-6.1-terra", "openai", 270000, 200000, 128000, true, ["low", "medium", "high", "xhigh", "max"]],
  ["gpt-6-astra", "openai", 270000, 200000, 128000, true, ["none", "low", "medium", "high", "xhigh", "max"]],
  ["gpt-6-sol", "openai", 270000, 200000, 128000, true, ["none", "low", "medium", "high", "xhigh", "max"]],
  ["gpt-6-luna", "openai", 270000, 200000, 128000, true, ["none", "low", "medium", "high", "xhigh", "max"]],
  ["gpt-5.6-sol", "openai", 270000, 200000, 128000, true, ["none", "low", "medium", "high", "xhigh", "max"]],
  ["gpt-5.6-terra", "openai", 270000, 200000, 128000, true, ["none", "low", "medium", "high", "xhigh", "max"]],
  ["gpt-5.6-luna", "openai", 270000, 200000, 128000, true, ["none", "low", "medium", "high", "xhigh", "max"]],
  ["gpt-5.5", "openai", 270000, 200000, 128000, true, ["none", "low", "medium", "high", "xhigh"]],
  ["gpt-5.4", "openai", 270000, 200000, 128000, true, ["none", "low", "medium", "high", "xhigh"]],
  ["gpt-5.4-mini", "openai", 270000, 200000, 128000, true, ["none", "low", "medium", "high", "xhigh"]],
  ["gpt-5.2", "openai", 270000, 200000, 128000, true, ["none", "low", "medium", "high", "xhigh"]],
  ["gemini-4-argon", "google", 200000, 200000, 65536, true, ["low", "medium", "high"]],
  ["gemini-4-hydrogen", "google", 200000, 200000, 65536, true, ["low", "medium", "high"]],
  ["gemini-3.8-flash", "google", 200000, 200000, 65536, true, ["low", "medium", "high"]],
  ["gemini-3.5-flash", "google", 200000, 200000, 65536, true, null],
  ["mistral-large-4-0", "mistral", 270000, 270000, 16000, true, ["low", "high"]],
  ["mistral-large-2512", "mistral", 200000, 200000, 16000, true, null],
  ["deepseek-v4-1-flash-1017", "openai", 1000000, 1000000, 128000, true, ["none", "low", "high", "xhigh", "max"]],
];

function fallbackCatalog(): GatewayModel[] {
  return FALLBACK.map(([id, owned_by, context_window, max_input_tokens, max_output_tokens, vision, efforts]) => ({
    id,
    owned_by,
    context_window,
    max_input_tokens,
    max_output_tokens,
    supports_vision: vision,
    supports_tools: true,
    supports_reasoning: !!efforts && efforts.length > 0,
    allowed_reasoning_efforts: efforts,
    operations: ["responses", "messages"],
  }));
}

/** A literal key, or undefined for unresolved `$ENV` / `!command` references. */
function usableKey(key: unknown): string | undefined {
  if (typeof key !== "string") return undefined;
  const k = key.trim();
  return k && !k.startsWith("$") && !k.startsWith("!") ? k : undefined;
}

/**
 * Key for startup discovery: the one stored by `/login langdock` in pi's
 * auth.json, else $LANGDOCK_API_KEY. Only used to list models; requests
 * themselves authenticate through pi's normal credential resolution.
 */
function resolveApiKey(): string | undefined {
  try {
    const auth = JSON.parse(readFileSync(join(getAgentDir(), "auth.json"), "utf8"));
    const key = usableKey(auth?.[PROVIDER]?.key);
    if (key) return key;
  } catch {
    // no auth.json — fall through
  }
  return usableKey(process.env.LANGDOCK_API_KEY);
}

async function discoverModels(key: string | undefined, signal?: AbortSignal): Promise<GatewayModel[] | undefined> {
  if (!key) return undefined;
  try {
    const timeout = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
    const res = await fetch(`${GATEWAY}/v1/models`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { data?: GatewayModel[] };
    return Array.isArray(body.data) && body.data.length > 0 ? body.data : undefined;
  } catch {
    return undefined;
  }
}

/** Chat models usable by a tool-driven agent (drops image/embedding models). */
function isAgentChatModel(m: GatewayModel): boolean {
  const ops = m.operations ?? [];
  return (
    m.supports_tools === true &&
    (m.max_output_tokens ?? 0) > 0 &&
    (ops.includes("messages") || ops.includes("responses"))
  );
}

const PI_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * Map pi thinking levels onto the efforts the gateway accepts for this model.
 * A level the model doesn't support maps to `null`, so pi hides it and clamps
 * to the nearest supported level. "minimal" maps to "low" when the model has
 * no "minimal" effort. "off" sends "none" where allowed; otherwise "off" is
 * unsupported and pi picks the lowest available effort.
 */
function thinkingLevelMapFor(efforts: string[]): Record<string, string | null> {
  const map: Record<string, string | null> = { off: efforts.includes("none") ? "none" : null };
  for (const level of PI_LEVELS) {
    if (efforts.includes(level)) map[level] = level;
    else if (level === "minimal" && efforts.includes("low")) map[level] = "low";
    else map[level] = null;
  }
  return map;
}

const UPPER = new Set(["gpt"]);
const BRAND: Record<string, string> = { deepseek: "DeepSeek" };

/** "claude-opus-5-5" → "Claude Opus 5.5", "gpt-6.2-astra" → "GPT-6.2 Astra". */
function displayName(id: string): string {
  if (id.startsWith("gpt-")) {
    const [, version, ...rest] = id.split("-");
    return [`GPT-${version}`, ...rest.map(cap)].join(" ");
  }
  const parts = id.split("-");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    // join "5-5" / "v4-1" / "4-0" version pairs as "5.5" / "V4.1" / "4.0"
    if (/^v?\d+$/.test(p) && i + 1 < parts.length && /^\d{1,2}$/.test(parts[i + 1])) {
      out.push(`${cap(p)}.${parts[++i]}`);
    } else {
      out.push(cap(p));
    }
  }
  return out.join(" ");
}

function cap(s: string): string {
  if (UPPER.has(s)) return s.toUpperCase();
  if (BRAND[s]) return BRAND[s];
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function buildModels(catalog: GatewayModel[]): any[] {
  return catalog.filter(isAgentChatModel).map(toPiModel);
}

function toPiModel(m: GatewayModel) {
  const efforts = m.allowed_reasoning_efforts ?? [];
  const reasoning = m.supports_reasoning === true && efforts.length > 0;
  const isClaude = m.owned_by === "anthropic" || m.id.startsWith("claude-");
  const contextWindow = m.max_input_tokens ?? m.context_window ?? 200000;
  const maxTokens = Math.min(m.max_output_tokens ?? 16384, MAX_OUTPUT_TOKENS_CAP);

  const base = {
    id: m.id,
    name: displayName(m.id),
    reasoning,
    input: (m.supports_vision ? ["text", "image"] : ["text"]) as ("text" | "image")[],
    cost: zeroCost,
    contextWindow,
    maxTokens,
    ...(reasoning ? { thinkingLevelMap: thinkingLevelMapFor(efforts) } : {}),
  };

  if (isClaude) {
    // Current Claude models on the gateway take adaptive thinking
    // (thinking.type "adaptive" + output_config.effort) rather than classic
    // budget-based thinking.
    return {
      ...base,
      api: "anthropic-messages" as const,
      baseUrl: ANTHROPIC_BASE_URL,
      compat: reasoning ? { forceAdaptiveThinking: true } : {},
    };
  }
  return {
    ...base,
    api: "openai-completions" as const,
    baseUrl: OPENAI_BASE_URL,
    compat: {
      // The gateway streams the final usage chunk (incl. billed `cost`) only
      // when asked via stream_options.include_usage.
      supportsUsageInStreaming: true,
      maxTokensField: "max_completion_tokens" as const,
      thinkingFormat: "openai" as const,
      supportsReasoningEffort: reasoning,
      supportsStore: false,
    },
  };
}

export default async function (pi: ExtensionAPI) {
  const discovered = await discoverModels(resolveApiKey());

  pi.registerProvider(PROVIDER, {
    name: "Langdock",
    baseUrl: OPENAI_BASE_URL,
    apiKey: "$LANGDOCK_API_KEY",
    api: "openai-completions",
    models: buildModels(discovered ?? fallbackCatalog()),
    // Called by pi at interactive startup, when /model opens, after
    // `/login langdock`, and on `pi update --models`, with the credential pi
    // resolved for this provider.
    async refreshModels(context: RefreshModelsContext) {
      if (!context.allowNetwork) return buildModels(discovered ?? fallbackCatalog());
      const cred = context.credential;
      const key = cred?.type === "api_key" ? usableKey(cred.key) : undefined;
      const fresh = await discoverModels(key ?? resolveApiKey(), context.signal);
      return buildModels(fresh ?? discovered ?? fallbackCatalog());
    },
  });
}
