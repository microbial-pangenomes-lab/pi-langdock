# Pi Langdock Extension

A [Pi](https://github.com/earendil-works/pi/tree/main/packages/coding-agent) extension that gives Pi access to every chat model in your [Langdock](https://langdock.com) workspace through the **Langdock Model Gateway** (`https://gateway.langdock.com`), and shows what you are spending.

Requires Pi ≥ 1.8.

## Installation

```bash
pi install https://github.com/microbial-pangenomes-lab/pi-langdock
```

Or from a local clone. Pi loads the TypeScript sources directly, so there is no build step:

```bash
git clone https://github.com/microbial-pangenomes-lab/pi-langdock.git
pi install ./pi-langdock
```

### Development

`npm install` pulls in TypeScript, `@types/node` and the Pi packages as dev dependencies for type-checking (`npm run typecheck`). Pi doesn't install them, because it provides its own packages at runtime.

## Configuration

Enter your Langdock API key in Pi:

```
/login langdock
```

Pi stores it in `~/.pi/agent/auth.json`. Alternatively set `LANGDOCK_API_KEY` in the environment.

All models live under the single `langdock` provider, so one key covers everything.

## Models

The model list is **discovered live** from the gateway's `GET /v1/models` when Pi starts, when `/model` opens, and after `/login`. The gateway reports each model's context window, output cap, vision and tool support, and accepted reasoning efforts, so new workspace models appear without changing this extension. Image-generation and embedding models are skipped. If discovery fails (offline, no key yet), a built-in snapshot of the catalog is used.

At the time of writing that is ~30 chat models: Claude (Opus/Sonnet/Haiku 4.5–5.5), GPT-5.2 through GPT-6.2, Gemini 3.5/3.8/4, Mistral Large and DeepSeek V4.1. Select them as `langdock/<id>`, for example `pi --model langdock/claude-opus-5-5:high`.

Wire format per model:

| Models | Pi API | Endpoint |
|---|---|---|
| Claude | `anthropic-messages` | `POST https://gateway.langdock.com/v1/messages` |
| everything else | `openai-completions` | `POST https://gateway.langdock.com/v1/chat/completions` |

Claude uses the native Messages format for adaptive thinking and prompt caching. Every other model goes through Chat Completions, which the gateway translates to each backend.

**Thinking levels** are mapped onto the efforts each model accepts (from `allowed_reasoning_efforts`). Levels a model doesn't support are hidden, and Pi falls back to the nearest supported one. For example `off` sends `reasoning_effort: "none"` where allowed; on models without `none` (GPT-6.1/6.2) Pi uses the lowest effort they accept. `xhigh`/`max` are offered only where supported.

## Spend & usage status line

`langdock-usage` adds a line to Pi's footer whenever a Langdock model is active:

```
langdock · $0.042 session · $12.30 of $100 this month ($87.70 left) · req 3/3000/min
```

- **Cost** comes from the gateway itself: every response carries its billed cost (`usage.cost`, USD, list-price estimate). The extension adds it to a session total and a month-to-date ledger (`~/.pi/agent/langdock-usage.json`, shared by all Pi sessions on the machine). It also writes it into each message's `usage.cost`, so Pi's own cost statistics show real numbers.
- **Monthly allowance:** Langdock has **no API** that reports a key's spend limit or its month-to-date spend. The Usage Export API needs a workspace key with the `USAGE_EXPORT_API` scope, which personal keys can't have. So you tell the extension your allowance once, and it counts down locally:

  | Command | Effect |
  |---|---|
  | `/langdock-usage` | Show session/month totals, allowance left, per-model breakdown |
  | `/langdock-usage budget 100` | Set the monthly allowance to $100 (or `export LANGDOCK_MONTHLY_BUDGET=100`) |
  | `/langdock-usage spent 12.30` | Sync the month total with Langdock's "Spend this month" (Settings → Account → API keys) |
  | `/langdock-usage budget off` / `reset` | Clear the allowance / zero this month's total |

  The ledger only sees Pi traffic from this machine. Use `spent` occasionally if the key is also used elsewhere. It rolls over at the start of each calendar month. If the gateway rejects a request because the spend limit is reached (`insufficient_quota`), the line turns red and Pi shows a notification.
- **Rate limit:** requests used out of the per-minute limit, from the gateway's `x-ratelimit-limit` / `x-ratelimit-remaining` headers.

## Using with Claude Code

`scripts/claude-langdock.sh` launches [Claude Code](https://claude.com/claude-code) against the gateway's Anthropic endpoint. It only sets environment variables for the process it spawns, so your normal `claude` is unaffected.

```bash
export LANGDOCK_API_KEY="your-api-key"
scripts/claude-langdock.sh                       # interactive, Opus 5.5
scripts/claude-langdock.sh -m sonnet -p "hi"     # one-shot, Sonnet 5.5
scripts/claude-langdock.sh --list-models         # Claude models on the gateway
scripts/claude-langdock.sh -- -c --verbose       # args after -- go to claude
```

| Flag | Description | Default |
|------|-------------|---------|
| `-m`, `--model <id\|alias>` | Main model | `claude-opus-5-5` |
| `-s`, `--small-model <id\|alias>` | Background/fast model | `claude-haiku-5-5` |
| `-k`, `--key <key>` | API key literal | — |
| `-f`, `--key-file <path>` | Read the API key from a file | — |
| `-r`, `--region <eu\|us\|global>` | Gateway region | `eu` |
| `-l`, `--list-models` | List Claude models and exit | — |

Aliases: `opus`/`sonnet`/`haiku` → the 5.5 models; `opus5`, `sonnet5`, `opus48`, `opus46`, `sonnet46`, `haiku45` → older ones. Key resolution: `--key` > `--key-file` > `$LANGDOCK_API_KEY` > `$LANGDOCK_KEY_FILE`.

## Implementation notes

Verified against the live gateway (December 2026):

- **One host, all formats.** `gateway.langdock.com` serves `/v1/chat/completions`, `/v1/responses`, `/v1/messages` and `/v1/models` for every chat model, authenticated with `Authorization: Bearer <key>` (`x-api-key` also works on `/v1/messages`). The Anthropic SDK appends `/v1/messages` itself, so Claude models use base URL `https://gateway.langdock.com` without `/v1`.
- **The old `api.langdock.com/{openai,anthropic}/eu` quirks are gone on the gateway.** Tools and `reasoning_effort` now work together on every model, including GPT-5.6 and GPT-6.x, which previously needed `reasoning_effort` pinned to `"none"` or were unusable. `stream_options.include_usage` is accepted, which is what delivers the final usage chunk with `cost`.
- **Model IDs changed.** The gateway uses plain IDs (`claude-opus-4-8`, not `claude-opus-4-8-default`).
- **Context window = `max_input_tokens`.** The gateway's `context_window` includes an output reserve. Pi's compaction is driven by the smaller `max_input_tokens`, so requests never exceed what the gateway accepts. Output is capped at 32k per turn. Langdock bills actual tokens, not the cap.
- **Gemini thought signatures** arrive as OpenRouter-style `reasoning_details` and are replayed by Pi's `openai-completions` implementation, so multi-turn tool use works.
- **Rate limits:** the gateway reports a per-minute request limit (`x-ratelimit-limit: 3000, 3000;w=60`) and the remaining count. Token buckets are no longer exposed in headers.

## License

MIT
