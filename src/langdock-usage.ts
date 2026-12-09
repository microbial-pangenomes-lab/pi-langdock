/**
 * Langdock usage & spend extension
 *
 * Shows a Langdock status line in pi's footer whenever a Langdock model is
 * active:
 *
 *   langdock $0.042 session · $12.30 of $100 this month ($87.70 left) · req 3/3000
 *
 * Where the numbers come from:
 * - Cost: every gateway response reports its billed cost in the final usage
 *   object (`usage.cost`, USD, list-price estimate). We read it from the raw
 *   stream (`provider_stream_event`), add it to a session total and to a
 *   month-to-date ledger shared by all pi sessions on this machine
 *   (~/.pi/agent/langdock-usage.json), and write it into the assistant
 *   message's `usage.cost` so pi's own cost stats show real numbers.
 * - Monthly allowance: Langdock exposes NO API for a key's spend limit or its
 *   month-to-date spend (the Usage Export API needs a workspace key with the
 *   USAGE_EXPORT_API scope, which personal keys can't have). So the limit is
 *   configured locally (`/langdock-usage budget <usd>` or
 *   $LANGDOCK_MONTHLY_BUDGET), and the ledger only sees pi traffic from this
 *   machine. Use `/langdock-usage spent <usd>` to sync it to the "Spend this
 *   month" figure in Langdock (Settings > Account > API keys).
 * - Rate limit: the gateway's `x-ratelimit-limit` / `x-ratelimit-remaining`
 *   headers (requests per minute).
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";

const PROVIDER = "langdock";
const STATUS_KEY = "langdock";
const ledgerPath = () => join(getAgentDir(), "langdock-usage.json");

interface Ledger {
  /** Calendar month the totals belong to, "YYYY-MM" (local time). */
  month: string;
  spentUsd: number;
  requests: number;
  byModel: Record<string, { usd: number; requests: number }>;
  /** Monthly allowance in USD, set with `/langdock-usage budget`. */
  budgetUsd?: number;
}

function currentMonth(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function emptyLedger(budgetUsd?: number): Ledger {
  return { month: currentMonth(), spentUsd: 0, requests: 0, byModel: {}, ...(budgetUsd !== undefined ? { budgetUsd } : {}) };
}

/** Read the ledger, rolling it over (keeping the budget) when the month changed. */
function loadLedger(): Ledger {
  try {
    const l = JSON.parse(readFileSync(ledgerPath(), "utf8")) as Ledger;
    if (l.month !== currentMonth()) return emptyLedger(l.budgetUsd);
    return { ...emptyLedger(), ...l, byModel: l.byModel ?? {} };
  } catch {
    return emptyLedger();
  }
}

function saveLedger(l: Ledger): void {
  try {
    const path = ledgerPath();
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(l, null, 2));
    renameSync(tmp, path);
  } catch {
    // Spend tracking is best-effort; never break a turn over it.
  }
}

function envBudget(): number | undefined {
  const v = Number(process.env.LANGDOCK_MONTHLY_BUDGET);
  return Number.isFinite(v) && v > 0 ? v : undefined;
}

function budgetOf(l: Ledger): number | undefined {
  return l.budgetUsd ?? envBudget();
}

function usd(n: number): string {
  if (n === 0) return "$0";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  if (n < 1) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}

/** Extract the billed cost from a raw gateway stream event, if it carries one. */
function reportedCost(data: any): number | undefined {
  // Chat Completions: final chunk `{ usage: { cost } }`.
  // Anthropic Messages: `message_delta` event `{ usage: { cost } }`.
  const cost = data?.usage?.cost;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

/** First integer in a header like "3000, 3000;w=60". */
function headerInt(v: string | undefined): number | null {
  if (v === undefined) return null;
  const m = /\d+/.exec(v);
  return m ? parseInt(m[0], 10) : null;
}

export default function (pi: ExtensionAPI) {
  let sessionUsd = 0;
  let sessionRequests = 0;
  /** Cost reported for the assistant message currently streaming. */
  let pendingCost: number | undefined;
  let rate: { limit: number | null; remaining: number | null } = { limit: null, remaining: null };
  let quotaExhausted = false;
  let lastCtx: ExtensionContext | undefined;

  const isLangdock = (ctx: ExtensionContext | undefined) => ctx?.model?.provider === PROVIDER;

  function render(ctx: ExtensionContext | undefined = lastCtx) {
    if (!ctx?.hasUI) return;
    lastCtx = ctx;
    if (!isLangdock(ctx)) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const theme = ctx.ui.theme;
    const ledger = loadLedger();
    const budget = budgetOf(ledger);
    const parts: string[] = [theme.fg("accent", "langdock"), theme.fg("dim", `${usd(sessionUsd)} session`)];

    if (budget !== undefined) {
      const left = budget - ledger.spentUsd;
      const pct = (ledger.spentUsd / budget) * 100;
      const color = quotaExhausted || pct >= 90 ? "error" : pct >= 75 ? "warning" : "dim";
      parts.push(
        theme.fg(color, `${usd(ledger.spentUsd)} of ${usd(budget)} this month (${usd(Math.max(0, left))} left)`),
      );
    } else {
      parts.push(theme.fg("dim", `${usd(ledger.spentUsd)} this month`));
    }
    if (quotaExhausted) parts.push(theme.fg("error", "SPEND LIMIT REACHED"));

    if (rate.limit && rate.remaining !== null) {
      const used = rate.limit - rate.remaining;
      const pct = (used / rate.limit) * 100;
      const color = pct > 80 ? "error" : pct > 50 ? "warning" : "dim";
      parts.push(theme.fg(color, `req ${used}/${rate.limit}/min`));
    }
    ctx.ui.setStatus(STATUS_KEY, parts.join(theme.fg("dim", " · ")));
  }

  function record(model: string, cost: number) {
    sessionUsd += cost;
    sessionRequests += 1;
    const ledger = loadLedger();
    ledger.spentUsd += cost;
    ledger.requests += 1;
    const m = (ledger.byModel[model] ??= { usd: 0, requests: 0 });
    m.usd += cost;
    m.requests += 1;
    saveLedger(ledger);
  }

  pi.on("provider_stream_event", async (event, ctx) => {
    if (event.provider !== PROVIDER) return;
    const cost = reportedCost(event.data);
    if (cost === undefined) return;
    pendingCost = (pendingCost ?? 0) + cost;
    record(event.model, cost);
    quotaExhausted = false;
    render(ctx);
  });

  pi.on("after_provider_response", async (event, ctx) => {
    if (!isLangdock(ctx)) return;
    const h = event.headers ?? {};
    const limit = headerInt(h["x-ratelimit-limit"] ?? h["x-ratelimit-limit-requests"]);
    const remaining = headerInt(h["x-ratelimit-remaining"] ?? h["x-ratelimit-remaining-requests"]);
    if (limit !== null) rate.limit = limit;
    if (remaining !== null) rate.remaining = remaining;
    render(ctx);
  });

  pi.on("message_start", async (event) => {
    if ((event.message as any)?.role === "assistant") pendingCost = undefined;
  });

  // Put the billed cost into the message so pi's own cost stats are real
  // (the models are registered with zero catalog prices).
  pi.on("message_end", async (event, ctx) => {
    const msg = event.message as any;
    if (msg?.role !== "assistant" || msg.provider !== PROVIDER) return;

    if (msg.stopReason === "error" && /insufficient_quota|spend limit|budget/i.test(msg.errorMessage ?? "")) {
      quotaExhausted = true;
      if (ctx.hasUI) ctx.ui.notify(`Langdock spend limit reached: ${msg.errorMessage}`, "error");
      render(ctx);
      return;
    }

    const cost = pendingCost;
    pendingCost = undefined;
    if (cost === undefined || !msg.usage?.cost) return;
    return {
      message: {
        ...msg,
        usage: { ...msg.usage, cost: { ...msg.usage.cost, total: cost, totalFromProvider: true } },
      },
    };
  });

  pi.on("session_start", async (_event, ctx) => {
    sessionUsd = 0;
    sessionRequests = 0;
    render(ctx);
  });
  pi.on("model_select", async (_event, ctx) => render(ctx));

  pi.registerCommand("langdock-usage", {
    description: "Langdock spend: show, `budget <usd|off>`, `spent <usd>` (sync with Langdock), `reset`",
    getArgumentCompletions: (prefix) =>
      ["budget", "spent", "reset"]
        .filter((c) => c.startsWith(prefix))
        .map((c) => ({ value: c, label: c })),
    handler: async (args, ctx) => {
      const [sub, value] = args.trim().split(/\s+/);
      const ledger = loadLedger();
      const amount = Number(value);

      if (sub === "budget") {
        if (value === "off") delete ledger.budgetUsd;
        else if (Number.isFinite(amount) && amount > 0) ledger.budgetUsd = amount;
        else return ctx.ui.notify("Usage: /langdock-usage budget <usd> | off", "warning");
        saveLedger(ledger);
      } else if (sub === "spent") {
        if (!Number.isFinite(amount) || amount < 0) {
          return ctx.ui.notify("Usage: /langdock-usage spent <usd>  (from Langdock's 'Spend this month')", "warning");
        }
        ledger.spentUsd = amount;
        ledger.byModel = {};
        saveLedger(ledger);
      } else if (sub === "reset") {
        saveLedger(emptyLedger(ledger.budgetUsd));
      } else if (sub) {
        return ctx.ui.notify(`Unknown subcommand "${sub}". Try: budget, spent, reset`, "warning");
      }

      const l = loadLedger();
      const budget = budgetOf(l);
      const lines = [
        `Langdock spend — ${l.month} (pi on this machine, billed list-price estimates)`,
        `  This session: ${usd(sessionUsd)} over ${sessionRequests} requests`,
        `  This month:   ${usd(l.spentUsd)} over ${l.requests} requests`,
        budget !== undefined
          ? `  Allowance:    ${usd(budget)} → ${usd(Math.max(0, budget - l.spentUsd))} left (${((l.spentUsd / budget) * 100).toFixed(1)}% used)`
          : "  Allowance:    not set — /langdock-usage budget <usd> or $LANGDOCK_MONTHLY_BUDGET",
        ...Object.entries(l.byModel)
          .sort((a, b) => b[1].usd - a[1].usd)
          .map(([id, m]) => `    ${id.padEnd(28)} ${usd(m.usd).padStart(9)}  (${m.requests} req)`),
      ];
      ctx.ui.notify(lines.join("\n"), "info");
      render(ctx);
    },
  });
}
