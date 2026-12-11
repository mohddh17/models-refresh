# pi-models-refresh

A [Pi](https://pi.dev) extension that discovers the models **each provider actually
serves right now**, instead of trusting a hand-maintained list.

It calls `GET <baseUrl>/models` for a provider, merges the live answer with curated
metadata (cost, context window, compat, `api`), registers the result with pi, and —
when you name a provider configured in `models.json` — saves the refreshed list back
to that file so it survives a restart.

```
/models-refresh            # refresh every auto provider (no models list in models.json)
/models-refresh mygw       # refresh one provider and SAVE it to models.json
/models-refresh a, b, c    # several providers
```

## Install

```bash
# straight from git
pi install git:github.com/mohddh17/models-refresh

# or a local checkout
pi install ./models-refresh
```

Restart pi (or `/reload`) and run `/models-refresh <provider>`.

## What it does

| Provider source | Startup | `/models-refresh` (no args) | `/models-refresh <name>` |
|---|---|---|---|
| `models.json` entry, **no** `models` array | refreshed | refreshed | refreshed + saved |
| `models.json` entry **with** a `models` array | left alone | left alone | refreshed + saved |
| built-in catalog (`nvidia`, `openrouter`, …) | not touched | not touched | refreshed, in memory only |

Nothing is invented: a provider with no `baseUrl`, or a provider whose key is
missing, is reported as *skipped* / *failed* rather than guessed at.

### Endpoint discovery

`<baseUrl>/models`, then `<baseUrl>/v1/models` when the base URL has no version
suffix and the first path 404s. Pagination is followed for OpenAI
(`data`), Anthropic (`has_more` + `last_id`), and cursor-style payloads, bounded to
20 pages. Auth headers follow the provider's `api` family
(`Authorization: Bearer`, `x-api-key`, `x-goog-api-key`), and a gateway that names
its own header in a 401 body (e.g. Bifrost's `x-bf-vk`) is learned once and reused.

### Model metadata from the payload

Live metadata wins where the gateway reports it; curated catalog data fills the rest.

| Field | Payload keys read |
|---|---|
| `id` | `id`, `model`, `name` |
| `name` | `name`, `display_name` |
| `contextWindow` | `context_length`, `context_window`, `contextWindow`, `max_input_tokens`, `top_provider.context_length` |
| `maxTokens` | `max_output_tokens`, `max_completion_tokens`, `max_output_length`, `max_tokens`, `maxTokens`, `top_provider.*` |
| `input` | `input_modalities`, `architecture.input_modalities`, `vision` |
| `reasoning` | `thinkingLevelMap`, `thinking.*`, `reasoning.*`, `supported_parameters`, `reasoning` |

### Thinking levels

Thinking is **on by default** for discovered models, because most `/models`
payloads do not advertise the capability and pi only sends `reasoning_effort`
when a model reasons. Anything the gateway *does* advertise wins over that default:

- a pi-shaped `thinkingLevelMap` is taken as-is;
- `thinking: { levels: [...] }`, `reasoning: { effort_levels: [...] }` and
  `supported_efforts` become a `thinkingLevelMap` where a level the server does
  **not** list is written as `null`, so pi hides it instead of sending a value the
  gateway rejects;
- `supported_parameters: ["reasoning", ...]` or a plain `reasoning` flag only turn
  thinking on/off.

Set `AUTO_MODELS_REASONING=0` to restore the old `reasoning: false` default.

### Saving

`/models-refresh <name>` writes the refreshed `models` array into
`models.json` for providers declared there, copying the previous file to
`models.json.bak-<name>-<timestamp>` first. Built-in catalog providers are
code-owned and stay in memory only. Extra fields that belong to a catalog entry
(`provider`, `type`) are stripped before writing.

## models.json

```jsonc
{
  "providers": {
    // auto: refreshed at startup and by /models-refresh
    "mygw": { "baseUrl": "https://gateway.example/v1", "apiKey": "MYGW_API_KEY" },

    // curated: only refreshed when named; the list is then replaced by what the
    // server serves, keeping matching ids' metadata
    "lmstudio": {
      "baseUrl": "http://localhost:1234/v1",
      "apiKey": "lm-studio",
      "models": [{ "id": "qwen3-32b", "contextWindow": 262144 }]
    },

    // per-model fixes that survive a refresh
    "vllm": {
      "baseUrl": "http://localhost:8000/v1",
      "apiKey": "vllm",
      "modelOverrides": { "qwen3-32b": { "contextWindow": 262144 } }
    }
  }
}
```

`api` defaults to `openai-completions`. `apiKey`/`headers` follow pi's value rules
(`"ENV_VAR"`, `"!command"`, literal); `auth.json` and `<NAME>_API_KEY` are the
fallbacks.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `AUTO_MODELS` | on | `0` disables the extension entirely |
| `AUTO_MODELS_TIMEOUT` | `8000` | per-request timeout, ms |
| `AUTO_MODELS_STARTUP_TIMEOUT` | `2500` | how long startup may wait for refreshes |
| `AUTO_MODELS_INTERVAL` | `0` | periodic refresh, seconds (`0` = off) |
| `AUTO_MODELS_REASONING` | on | `0` makes undiscovered reasoning default to off |

Startup refreshes are bounded so an unreachable gateway cannot delay the UI, and
they never overwrite a curated list. `curl` is used as a fallback when a gateway
sends malformed HTTP headers that Node's `fetch` rejects.

## Test

```bash
npm test    # fake gateway + temp agent dir; asserts payload parsing, level maps,
            # persistence, backups, curated-list safety and auth failures
```

## Notes

- A refresh replaces the provider's model list with what the server serves;
  models the gateway stopped listing are dropped (the notification reports the
  count).
- The current session keeps the model it started with; new models appear in the
  picker immediately.
- `pi --list-models` sees auto providers because startup registration happens
  inside the extension factory.

MIT.
