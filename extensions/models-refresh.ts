/**
 * auto-models — one generic extension, every provider.
 *
 * Discovery covers every provider pi knows about, with no per-provider code:
 *   - models.json providers with a `baseUrl` and no `models` array    → auto at startup
 *   - models.json providers WITH a `models` array                      → merged on /models-refresh <name>
 *   - built-in catalog providers (models-store.json: nvidia, openrouter…) → on /models-refresh <name>
 *
 * A live `GET <baseUrl>/models` (also `/v1/models`, auth by API family) is merged
 * with curated metadata (cost, context window, compat, thinkingLevelMap, api)
 * matched by model id, so a refresh adds what the gateway actually serves without
 * discarding what the catalog knows. Pagination cursors are followed.
 *
 * Resolution order for a name: models.json provider → cached catalog
 * (models-store.json) → pi's bundled catalog (`@earendil-works/pi-ai/providers/all`).
 * New providers added to any of those work with no code change.
 *
 * models.json:
 *   {
 *     "providers": {
 *       "bifrost-local": { "baseUrl": "http://localhost:8080/v1", "apiKey": "BIFROST_API_KEY" },
 *       "lmstudio":      { "baseUrl": "http://localhost:1234/v1", "apiKey": "lm-studio" },
 *       "vllm":          { "baseUrl": "http://localhost:8000/v1", "apiKey": "vllm",
 *                          "modelOverrides": { "qwen3-32b": { "contextWindow": 262144 } } }
 *     }
 *   }
 *
 * `api` defaults to "openai-completions", `modelOverrides` is applied per model id.
 * apiKey/headers use pi's own value rules (env var name, "!command", literal);
 * auth.json and `<NAME>_API_KEY` are the fallbacks.
 *
 * Auto-discovered models default to thinking ON (reasoning: true), because most
 * /models payloads do not advertise the capability. Anything the gateway does
 * advertise wins over this default: a pi-shaped `thinkingLevelMap`, a
 * `thinking: { enabled, levels }` block, `reasoning: { effort_levels }`,
 * `supported_parameters: ["reasoning", ...]`, or a plain `reasoning` flag.
 * `thinking.levels` also narrows pi's picker: a level the server does not list
 * is written as `null` in `thinkingLevelMap`, so pi never sends it.
 * Set AUTO_MODELS_REASONING=0 to restore the old reasoning: false default.
 *
 * Model limits are read from the payload's own vocabulary too:
 * `context_length` / `context_window` / `top_provider.context_length` and
 * `max_output_tokens` / `max_completion_tokens` / `max_tokens`.
 *
 * Commands: /models-refresh [provider, ...]   (no arg = all auto providers)
 *           Naming a provider configured in models.json also saves the
 *           refreshed list back to that file (timestamped backup first), so
 *           the models you just loaded survive a restart. Built-in catalog
 *           providers stay code-owned and are only registered in memory.
 * Env:      AUTO_MODELS=0 | AUTO_MODELS_INTERVAL=300 | AUTO_MODELS_TIMEOUT=8000
 *           AUTO_MODELS_STARTUP_TIMEOUT=2500 | AUTO_MODELS_REASONING=0
 */

import { execFile, execSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

type ThinkingHints = {
  reasoning?: boolean;
  enabled?: boolean;
  levels?: unknown;
  budget?: unknown;
};

type RawReasoning = {
  effort_levels?: unknown;
  supported_efforts?: unknown;
  levels?: unknown;
  mandatory?: boolean;
};

type RawModel = {
  id?: string;
  model?: string;
  name?: string;
  display_name?: string;
  context_window?: number;
  context_length?: number;
  contextWindow?: number;
  max_input_tokens?: number;
  max_output_tokens?: number;
  max_completion_tokens?: number;
  max_output_length?: number;
  max_tokens?: number;
  maxTokens?: number;
  top_provider?: { context_length?: number; max_completion_tokens?: number; max_output_tokens?: number };
  reasoning?: boolean | RawReasoning;
  thinking?: ThinkingHints;
  thinkingLevelMap?: Record<string, string | null>;
  supported_parameters?: string[];
  input_modalities?: string[];
  architecture?: { input_modalities?: string[] };
  vision?: boolean;
};

type ProviderEntry = {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  headers?: Record<string, string>;
  authHeader?: boolean;
  compat?: Record<string, unknown>;
  models?: unknown[];
  modelOverrides?: Record<string, Record<string, unknown>>;
};

const TIMEOUT_MS = Number(process.env.AUTO_MODELS_TIMEOUT ?? 8_000);
const INTERVAL_S = Number(process.env.AUTO_MODELS_INTERVAL ?? 0);
const DEFAULTS = { contextWindow: 128_000, maxTokens: 16_384 };
// Thinking is on by default for auto-discovered models; the /models reply seldom
// says whether a model reasons, and pi only sends reasoning_effort when it does.
const DEFAULT_REASONING = process.env.AUTO_MODELS_REASONING !== "0";
const PI_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function agentDir(): string {
  const dir = process.env.PI_CODING_AGENT_DIR;
  if (!dir) return join(homedir(), ".pi", "agent");
  return dir.startsWith("~") ? join(homedir(), dir.slice(1)) : dir;
}

/** pi tolerates `//` comments and trailing commas in models.json; mirror that. */
function parseJsonc(text: string): any {
  const noComments = text
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (m) => (m[0] === '"' ? m : ""))
    .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (m, tail) => tail ?? (m[0] === '"' ? m : ""));
  return JSON.parse(noComments);
}

function readProviders(): Record<string, ProviderEntry> {
  try {
    const cfg = parseJsonc(readFileSync(join(agentDir(), "models.json"), "utf8"));
    return cfg?.providers ?? {};
  } catch {
    return {};
  }
}

/**
 * Built-in catalog providers (nvidia, openrouter, ...) live in models-store.json,
 * not models.json: { "nvidia": { "models": [ {id, api, baseUrl, ...} ] } }.
 */
function readCatalog(): Record<string, any[]> {
  for (const file of ["models-store.json", "models.json"]) {
    try {
      const cfg = parseJsonc(readFileSync(join(agentDir(), file), "utf8"));
      const out: Record<string, any[]> = {};
      for (const [name, entry] of Object.entries<any>(cfg ?? {})) {
        if (Array.isArray(entry?.models) && entry.models.length > 0) out[name] = entry.models;
      }
      if (Object.keys(out).length > 0) return out;
    } catch {
      /* try next file */
    }
  }
  return {};
}

/** Synthesize a models.json-shaped provider entry from a catalog provider. */
function catalogProvider(name: string, models: any[]): ProviderEntry {
  const first = models.find((m) => m?.baseUrl) ?? {};
  const envGuessed = `${name.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
  return {
    baseUrl: first.baseUrl,
    api: first.api ?? "openai-completions",
    headers: first.headers,
    apiKey: process.env[envGuessed] ? envGuessed : undefined,
  };
}

/** Same value rules pi uses for models.json: "!cmd", env var name, or literal. */
function resolveValue(value?: string): string | undefined {
  if (!value) return undefined;
  if (value.startsWith("!")) {
    try {
      return execSync(value.slice(1), { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
    } catch {
      return undefined;
    }
  }
  return process.env[value] ?? value;
}

/** auth.json entry for a provider: { type: "api_key", key: "..." }. */
function authJsonKey(provider: string): string | undefined {
  for (const id of [provider, provider.replace(/-local$/, "")]) {
    try {
      const auth = JSON.parse(readFileSync(join(agentDir(), "auth.json"), "utf8"));
      const cred = auth?.[id];
      if (cred?.type === "api_key") {
        const key = resolveValue(cred.key);
        if (key) return key;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Key lookup: models.json apiKey (env name / "!cmd" / literal) → auth.json entry.
 * An env-var-shaped apiKey that is unset falls back to auth.json instead of failing.
 */
function findApiKey(name: string, provider: ProviderEntry): string | undefined {
  const raw = provider.apiKey?.trim();
  if (raw) {
    if (raw.startsWith("!")) {
      const out = resolveValue(raw);
      if (out) return out;
    } else if (process.env[raw]) {
      return process.env[raw];
    } else if (!/^[A-Z][A-Z0-9_]{2,}$/.test(raw)) {
      return raw;
    }
  }
  return authJsonKey(name);
}

/** curl fallback: some gateways send malformed headers (e.g. duplicate Content-Length) that Node's fetch rejects. */
async function curlGet(url: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  const args = [
    "-sS",
    "--max-time",
    String(Math.max(1, Math.ceil(TIMEOUT_MS / 1000))),
    "--noproxy",
    new URL(url).hostname,
    "-w",
    "\n%{http_code}",
  ];
  for (const [k, v] of Object.entries(headers)) {
    if (/[\r\n]/.test(v) || /[\r\n]/.test(k)) continue;
    args.push("-H", `${k}: ${v}`);
  }
  args.push(url);

  let stdout: string;
  try {
    ({ stdout } = await run("curl", args, { maxBuffer: 16 * 1024 * 1024, timeout: TIMEOUT_MS + 3_000 }));
  } catch (err: any) {
    if (err?.code === "ENOENT") throw new Error(`cannot reach ${url} — malformed HTTP headers and no curl available`);
    const out = typeof err?.stdout === "string" ? err.stdout : "";
    if (!out) throw new Error(`cannot reach ${url} — ${String(err?.message ?? err).split("\n")[0]}`);
    stdout = out;
  }
  const nl = stdout.lastIndexOf("\n");
  const status = Number(stdout.slice(nl + 1).trim());
  return { status: Number.isFinite(status) ? status : 0, body: stdout.slice(0, nl) };
}

async function httpGet(url: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { status: res.status, body: await res.text() };
  } catch (err: any) {
    const code = String(err?.cause?.code ?? err?.cause?.message ?? err?.code ?? "");
    const proxy =
      process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy;
    const proxyTrouble = proxy && /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|CONNECT_TIMEOUT/.test(code);
    if (/HPE_|UND_ERR_RES_CONTENT_LENGTH_MISMATCH|UND_ERR_INVALID_ARG/.test(code) || proxyTrouble) {
      return curlGet(url, headers);
    }
    throw err;
  }
}

function asNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    const n = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
    if (typeof n === "number" && Number.isFinite(n) && n > 0) return Math.trunc(n);
  }
  return undefined;
}

/** Normalize an advertised effort list to pi level names (plus "none" = off). */
function levelList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((v) => String(v).trim().toLowerCase())
    .filter((v) => v === "none" || (PI_LEVELS as readonly string[]).includes(v));
}

type DetectedThinking = { reasoning?: boolean; thinkingLevelMap?: Record<string, string | null> };

/**
 * Read the gateway's thinking capability instead of assuming it.
 *
 * `reasoning` means "thinking can be enabled" — a server advertising effort
 * levels supports pi thinking even when it never returns reasoning blocks.
 * Levels the server does not list are mapped to null so pi hides them; that is
 * what stops pi from sending reasoning_effort values the gateway rejects.
 */
function detectThinking(raw: RawModel): DetectedThinking {
  const explicit = raw.thinkingLevelMap;
  if (explicit && typeof explicit === "object") {
    // A gateway that already speaks pi's vocabulary wins over any inference.
    const map: Record<string, string | null> = {};
    let offersThinking = false;
    for (const level of PI_LEVELS) {
      const value = explicit[level];
      if (typeof value === "string" && value.trim()) {
        map[level] = value;
        if (level !== "off") offersThinking = true;
      } else if (value === null) {
        map[level] = null;
      }
    }
    if (offersThinking) return { reasoning: raw.reasoning !== false, thinkingLevelMap: map };
  }

  const thinking: ThinkingHints = raw.thinking && typeof raw.thinking === "object" ? raw.thinking : {};
  const reasoning: RawReasoning = typeof raw.reasoning === "object" && raw.reasoning ? raw.reasoning : {};
  const levels = [
    ...new Set([
      ...levelList(thinking.levels),
      ...levelList(reasoning.effort_levels),
      ...levelList(reasoning.supported_efforts),
      ...levelList(reasoning.levels),
    ]),
  ];

  if (thinking.enabled === false) return { reasoning: false };

  if (levels.length > 0) {
    const map: Record<string, string | null> = {};
    for (const level of ["minimal", "low", "medium", "high"] as const) {
      map[level] = levels.includes(level) ? level : null;
    }
    // xhigh/max are hidden by default; only advertise them when supported.
    for (const level of ["xhigh", "max"] as const) {
      if (levels.includes(level)) map[level] = level;
    }
    if (levels.includes("none")) map.off = "none";
    else if (reasoning.mandatory === true) map.off = null;
    return { reasoning: true, thinkingLevelMap: map };
  }

  const params = Array.isArray(raw.supported_parameters) ? raw.supported_parameters.map(String) : [];
  const advertises =
    thinking.reasoning === true ||
    raw.reasoning === true ||
    raw.reasoning === false ||
    params.some((p) => /^(reasoning|reasoning_effort|include_reasoning|thinking)$/i.test(p));

  if (advertises) return { reasoning: raw.reasoning !== false };
  return {};
}

type LiveModel = DetectedThinking & {
  name?: string;
  input?: Array<"text" | "image">;
  contextWindow?: number;
  maxTokens?: number;
};

/** Model facts as the live /models payload states them (undefined = not stated). */
function detectModel(raw: RawModel): LiveModel {
  const name = [raw.name, raw.display_name].find((v) => typeof v === "string" && v.trim());
  const modalities = [
    ...(Array.isArray(raw.input_modalities) ? raw.input_modalities : []),
    ...(Array.isArray(raw.architecture?.input_modalities) ? raw.architecture.input_modalities : []),
  ].map((v) => String(v).toLowerCase());
  const image = raw.vision === true || modalities.some((m) => /image|vision/.test(m));

  const contextWindow = asNumber(
    raw.context_length,
    raw.context_window,
    raw.contextWindow,
    raw.max_input_tokens,
    raw.top_provider?.context_length,
  );
  const maxTokens = asNumber(
    raw.max_output_tokens,
    raw.max_completion_tokens,
    raw.max_output_length,
    raw.top_provider?.max_completion_tokens,
    raw.top_provider?.max_output_tokens,
    raw.max_tokens,
    raw.maxTokens,
  );

  return {
    ...detectThinking(raw),
    name: typeof name === "string" ? name : undefined,
    input: image ? ["text", "image"] : undefined,
    contextWindow,
    maxTokens,
  };
}

function toModel(raw: RawModel, provider: ProviderEntry, catalogById?: Map<string, any>) {
  const id = String(raw.id ?? raw.model ?? "");
  const known = catalogById?.get(id) ?? {};
  const override = provider.modelOverrides?.[id] ?? {};
  const live = detectModel(raw);
  const reasoning = live.reasoning ?? known.reasoning ?? DEFAULT_REASONING;

  // The server is authoritative for the facts it reports (limits, thinking
  // levels); curated catalog metadata fills the gaps it does not report.
  const model: Record<string, any> = {
    ...known,
    id,
    name: live.name ?? known.name ?? id,
    reasoning,
    input: live.input ?? known.input ?? (["text"] as Array<"text" | "image">),
    cost: known.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: live.contextWindow ?? known.contextWindow ?? DEFAULTS.contextWindow,
    maxTokens: live.maxTokens ?? known.maxTokens ?? DEFAULTS.maxTokens,
  };
  if (live.thinkingLevelMap) model.thinkingLevelMap = live.thinkingLevelMap;
  else if (!reasoning) delete model.thinkingLevelMap;
  return { ...model, ...override } as { id: string } & Record<string, any>;
}

/**
 * Save a refreshed list back to models.json so it survives a restart.
 * Only providers configured there (baseUrl present) are written; built-in
 * catalog providers stay code-owned. The previous file is copied aside first.
 */
function persistModels(name: string, models: any[]): string | undefined {
  const file = join(agentDir(), "models.json");
  let cfg: any;
  try {
    cfg = parseJsonc(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  const entry = cfg?.providers?.[name];
  if (!entry || typeof entry !== "object" || !entry.baseUrl) return undefined;

  entry.models = models.map(({ provider: _provider, type: _type, ...model }) => model);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  try {
    copyFileSync(file, `${file}.bak-${name}-${stamp}`);
    writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`);
  } catch {
    return undefined;
  }
  return file;
}

/** A provider to discover, plus where its curated model metadata came from. */
type Target = {
  name: string;
  provider: ProviderEntry;
  metadata?: Map<string, any>;
  source: "models.json" | "catalog";
};

function catalogIndex(models: any[]): Map<string, any> {
  return new Map(models.filter((m) => m?.id).map((m) => [String(m.id), m]));
}

/** Bundled catalog: every provider pi ships with (loaded lazily so startup stays cheap). */
let builtinModule: Promise<any> | undefined;
function loadBuiltin(): Promise<any> {
  builtinModule ??= import("@earendil-works/pi-ai/providers/all").catch(() => undefined);
  return builtinModule;
}

async function builtinCatalog(name: string): Promise<any[] | undefined> {
  const mod = await loadBuiltin();
  try {
    const models = mod?.getBuiltinModels?.(name);
    return Array.isArray(models) && models.length > 0 ? models : undefined;
  } catch {
    return undefined;
  }
}

async function builtinNames(): Promise<string[]> {
  const mod = await loadBuiltin();
  try {
    const names = mod?.getBuiltinProviders?.();
    return Array.isArray(names) ? names : [];
  } catch {
    return [];
  }
}

/** Every provider name we can refresh: models.json → cached catalog → bundled catalog. */
async function knownNames(): Promise<string[]> {
  return [...new Set([...Object.keys(readProviders()), ...Object.keys(readCatalog()), ...(await builtinNames())])];
}

/**
 * Resolve one provider name from any source pi has:
 *   models.json entry (endpoint + optional hand-written models) → catalog metadata
 *   (cached models-store.json, then pi's bundled catalog).
 * Curated models become merge metadata, so refreshing never loses known limits/costs/api.
 */
async function resolveOne(name: string): Promise<Target | undefined> {
  const custom = readProviders()[name];
  if (custom && typeof custom === "object" && custom.baseUrl) {
    const hand = Array.isArray(custom.models) ? (custom.models as any[]) : [];
    return {
      name,
      provider: custom,
      metadata: hand.length ? catalogIndex(hand) : undefined,
      source: "models.json",
    };
  }
  const cat = readCatalog()[name] ?? (await builtinCatalog(name));
  if (cat?.length) {
    return { name, provider: catalogProvider(name, cat), metadata: catalogIndex(cat), source: "catalog" };
  }
  return undefined;
}

/**
 * No names given: auto providers only (models.json, baseUrl, no models array) —
 * startup must never overwrite curated lists. Names given: resolve each from
 * any source and refresh it.
 */
async function scanProviders(only?: string[]): Promise<{
  targets: Target[];
  skipped: Array<[string, string]>;
}> {
  const targets: Target[] = [];
  const skipped: Array<[string, string]> = [];

  if (only?.length) {
    const seen = new Set<string>();
    for (const name of only) {
      if (seen.has(name)) continue;
      seen.add(name);
      const t = await resolveOne(name);
      if (t) targets.push(t);
      else skipped.push([name, "no endpoint (add it under providers in models.json)"]);
    }
    return { targets, skipped };
  }

  for (const [name, p] of Object.entries(readProviders())) {
    if (!p || typeof p !== "object") continue;
    if (!p.baseUrl) {
      skipped.push([name, `no "baseUrl"`]);
      continue;
    }
    if (Array.isArray(p.models) && p.models.length > 0) {
      skipped.push([name, `hand-written "models" list (${p.models.length}) — /models-refresh ${name} merges live models into it`]);
      continue;
    }
    targets.push({ name, provider: p, source: "models.json" });
  }
  return { targets, skipped };
}

export default async function (pi: any) {
  if (process.env.AUTO_MODELS === "0") return;

  type Stats = { count: number; added: number; dropped: number };

  /** One GET /models call, with connectivity hints when it never reaches the gateway. */
  async function requestJson(url: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
    try {
      return await httpGet(url, headers);
    } catch (err: any) {
      const cause = err?.cause?.code ?? err?.cause?.message ?? err?.code ?? err?.name;
      const proxy =
        process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy;
      const hints: string[] = [];
      if (cause) hints.push(String(cause));
      if (proxy && !/all_proxy|no_proxy/i.test(proxy)) hints.push(`proxy ${proxy} is set — add this host to NO_PROXY`);
      if (cause === "ENOTFOUND" || cause === "ECONNREFUSED") hints.push(`is the gateway reachable from this shell? try: curl -v ${url}`);
      if (err?.name === "TimeoutError" || err?.name === "AbortError") hints.push(`no answer in ${TIMEOUT_MS}ms`);
      throw new Error(`cannot reach ${url}${hints.length ? ` — ${hints.join("; ")}` : ""}`);
    }
  }

  function httpFailure(url: string, name: string, res: { status: number; body: string }, apiKey?: string): Error {
    let detail = (res.body ?? "").replace(/\s+/g, " ").slice(0, 220).trim();
    try {
      const parsed = JSON.parse(res.body);
      const msg = parsed?.error?.message ?? parsed?.message ?? parsed?.error;
      if (typeof msg === "string") detail = msg;
    } catch {
      /* keep raw snippet */
    }
    const hint =
      res.status === 401 || res.status === 403
        ? apiKey
          ? " (key rejected — check apiKey / auth headers)"
          : ` (no key found — set "apiKey" in models.json or add "${name}" to auth.json)`
        : "";
    return new Error(`HTTP ${res.status} from ${url}${hint}${detail ? ` — ${detail}` : ""}`);
  }

  /**
   * Gateways page /models differently (OpenAI `data`, Anthropic `has_more`+`last_id`,
   * plain arrays). Follow whatever cursor the payload offers, bounded.
   */
  function nextPageUrl(url: string, payload: any): string | undefined {
    const direct = payload?.next ?? payload?.next_page ?? payload?.nextPage ?? payload?.links?.next;
    if (typeof direct === "string" && /^https?:\/\//.test(direct)) return direct;
    if (payload?.has_more !== true) return undefined;
    const cursor = payload?.last_id ?? payload?.cursor ?? payload?.paging?.next ?? payload?.after;
    if (cursor === undefined || cursor === null) return undefined;
    const u = new URL(url);
    if (!u.searchParams.has("limit")) u.searchParams.set("limit", "1000");
    u.searchParams.set("after_id", String(cursor));
    return u.toString();
  }

  /** Base URLs differ: some already end in /v1, some need it (Anthropic, Google). */
  function candidateUrls(baseUrl: string): string[] {
    const urls = [`${baseUrl}/models`];
    if (!/\/v\d+[a-z0-9]*$/i.test(baseUrl)) urls.push(`${baseUrl}/v1/models`);
    return urls;
  }

  async function fetchModels(
    baseUrl: string,
    headers: Record<string, string>,
    apiKey: string | undefined,
    name: string,
  ): Promise<{ list: RawModel[]; learnedHeader?: string }> {
    let lastError: Error | undefined;
    for (const start of candidateUrls(baseUrl)) {
      try {
        return await fetchPages(start, headers, apiKey, name);
      } catch (err) {
        lastError = err as Error;
        // Only a missing path is worth retrying; auth or network failures are final.
        if (!/\bHTTP 404\b/.test(String(lastError.message))) throw lastError;
      }
    }
    throw lastError ?? new Error(`no /models endpoint under ${baseUrl}`);
  }

  /** Auth header family follows the provider's API, not a per-provider table. */
  function authHeaders(api: string, apiKey: string): Record<string, string> {
    if (/^anthropic/i.test(api)) return { "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
    if (/^(google|gemini)/i.test(api)) return { "x-goog-api-key": apiKey };
    return { Authorization: `Bearer ${apiKey}` };
  }

  async function fetchPages(
    start: string,
    initialHeaders: Record<string, string>,
    apiKey: string | undefined,
    name: string,
  ): Promise<{ list: RawModel[]; learnedHeader?: string }> {
    let headers = initialHeaders;
    const list: RawModel[] = [];
    const seen = new Set<string>();
    let learnedHeader: string | undefined;
    let url: string | undefined = start;

    for (let attempt = 0; url && attempt < 20; attempt += 1) {
      let res = await requestJson(url, headers);

      // Gateways that want their key in a custom header say so in the 401 body
      // (e.g. Bifrost: "Provide a virtual key via the x-bf-vk header").
      // Learn the header name once, then reuse the configured key for it.
      if ((res.status === 401 || res.status === 403) && !learnedHeader) {
        const named = res.body.match(/via the ([a-z0-9-]+) header/i)?.[1];
        if (named && apiKey && !headers[named]) {
          learnedHeader = named;
          headers = { ...headers, [named]: apiKey };
          res = await requestJson(start, headers);
        }
      }

      if (res.status < 200 || res.status >= 300) throw httpFailure(url, name, res, apiKey);

      let payload: any;
      try {
        payload = JSON.parse(res.body);
      } catch {
        throw new Error(`invalid JSON from ${url} — ${(res.body ?? "").slice(0, 120).trim()}`);
      }
      const items: RawModel[] = Array.isArray(payload) ? payload : (payload.data ?? payload.models ?? []);

      let fresh = 0;
      for (const m of items) {
        const id = String(m?.id ?? m?.model ?? m?.name ?? "");
        if (!id || seen.has(id)) continue;
        seen.add(id);
        list.push(m);
        fresh += 1;
      }

      const next = nextPageUrl(url, payload);
      if (fresh === 0) break;
      url = next;
    }
    return { list, learnedHeader };
  }

  async function discover(
    name: string,
    provider: ProviderEntry,
    metadata?: Map<string, any>,
    save = false,
  ): Promise<Stats & { saved?: string }> {
    const baseUrl = String(provider.baseUrl).replace(/\/+$/, "");
    const apiKey = findApiKey(name, provider);

    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(provider.headers ?? {})) {
      headers[k] = resolveValue(String(v)) ?? String(v);
    }
    const alreadyAuthed = Object.keys(headers).some((h) => /^(authorization|x-api-key|x-goog-api-key)$/i.test(h));
    const api = provider.api ?? "openai-completions";
    if (!alreadyAuthed && apiKey && provider.authHeader !== false) {
      Object.assign(headers, authHeaders(api, apiKey));
    }

    const { list, learnedHeader } = await fetchModels(baseUrl, headers, apiKey, name);
    const models = list.map((m) => toModel(m, provider, metadata)).filter((m) => m.id.length > 0);
    if (models.length === 0) throw new Error(`empty model list at ${baseUrl}/models`);

    pi.registerProvider(name, {
      name: provider.name ?? name,
      baseUrl: provider.baseUrl,
      api,
      apiKey: provider.apiKey ?? "no-key",
      headers: learnedHeader ? { ...provider.headers, [learnedHeader]: apiKey } : provider.headers,
      authHeader: provider.authHeader,
      compat: provider.compat,
      models,
    });

    const liveIds = new Set(models.map((m) => m.id));
    return {
      count: models.length,
      added: metadata ? models.filter((m) => !metadata.has(m.id)).length : 0,
      dropped: metadata ? [...metadata.keys()].filter((id) => !liveIds.has(id)).length : 0,
      saved: save ? persistModels(name, models) : undefined,
    };
  }

  async function refreshAll(
    only?: string[],
    save = false,
  ): Promise<{
    total: number;
    ok: number;
    added: number;
    dropped: number;
    failures: Array<[string, string]>;
    skipped: Array<[string, string]>;
    saved: string[];
    notSaved: string[];
    failedToSave: string[];
  }> {
    const { targets, skipped } = await scanProviders(only);
    const results = await Promise.allSettled(
      targets.map(async ({ name, provider, metadata, source }) => {
        try {
          return {
            name,
            source,
            stats: await discover(name, provider, metadata, save && source === "models.json"),
          };
        } catch (err) {
          return {
            name,
            source,
            stats: { count: 0, added: 0, dropped: 0 },
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );
    let total = 0;
    let ok = 0;
    let added = 0;
    let dropped = 0;
    const failures: Array<[string, string]> = [];
    const saved: string[] = [];
    const notSaved: string[] = [];
    const failedToSave: string[] = [];
    for (const r of results) {
      if (r.status !== "fulfilled") continue;
      total += r.value.stats.count;
      added += r.value.stats.added;
      dropped += r.value.stats.dropped;
      if (r.value.stats.count > 0) ok += 1;
      if (r.value.error) failures.push([r.value.name, r.value.error]);
      else if (!save) continue;
      else if (r.value.stats.saved) saved.push(r.value.name);
      else if (r.value.source === "catalog") notSaved.push(r.value.name);
      else failedToSave.push(r.value.name);
    }
    return { total, ok, added, dropped, failures, skipped, saved, notSaved, failedToSave };
  }

  pi.registerCommand("models-refresh", {
    description:
      "Re-discover models: any provider name (models.json or built-in catalog), comma-separated, or all auto providers. Named models.json providers are saved back to models.json",
    handler: async (args: string, ctx: any) => {
      const only = args
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const unknown: string[] = [];
      for (const name of only) {
        if (!(await resolveOne(name))) unknown.push(name);
      }
      if (unknown.length > 0) {
        const names = await knownNames();
        const shown = names.slice(0, 24).join(", ") + (names.length > 24 ? ", ..." : "");
        const cred = unknown.filter((n) => authJsonKey(n));
        const hint = cred.length
          ? ` — ${cred.join(", ")} has credentials but no endpoint: add { "providers": { "${cred[0]}": { "baseUrl": "https://..." } } } to models.json`
          : "";
        ctx.ui.notify(`auto-models: unknown provider ${unknown.map((n) => `"${n}"`).join(", ")} — known: ${shown}${hint}`, "error");
        return;
      }
      const { total, ok, added, dropped, failures, skipped, saved, notSaved, failedToSave } = await refreshAll(
        only.length ? only : undefined,
        only.length > 0,
      );
      const failed = failures.map(([n, e]) => `${n}: ${e}`).join("; ");
      const why = skipped.map(([n, e]) => `${n}: ${e}`).join("; ");
      const scope = only.length ? only.join(", ") : `${ok} provider(s)`;
      const parts = [`auto-models: ${total} model(s) from ${scope}`];
      if (added) parts.push(`+${added} new`);
      if (dropped) parts.push(`-${dropped} no longer served`);
      if (saved.length) parts.push(`saved ${saved.join(", ")} to models.json`);
      if (notSaved.length) parts.push(`in-memory only (built-in catalog): ${notSaved.join(", ")}`);
      if (failedToSave.length) parts.push(`NOT saved (models.json not writable): ${failedToSave.join(", ")}`);
      if (failed) parts.push(`failed: ${failed}`);
      if (why) parts.push(`skipped: ${why}`);
      ctx.ui.notify(parts.join(" — "), failed || (only.length && why) ? "warning" : "info");
    },
  });

  // Startup: inside the factory so `pi --list-models` sees the models, but
  // bounded — an offline gateway must not delay the UI by TIMEOUT_MS each.
  const startupMs = Number(process.env.AUTO_MODELS_STARTUP_TIMEOUT ?? 2_500);
  await Promise.race([
    refreshAll(),
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, startupMs);
      (t as any).unref?.();
    }),
  ]);

  pi.on("session_start", () => {
    void refreshAll();
  });

  if (INTERVAL_S > 0) {
    const timer = setInterval(() => void refreshAll(), INTERVAL_S * 1_000);
    (timer as any).unref?.();
  }
}
