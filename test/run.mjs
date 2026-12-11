/**
 * Integration test: run the extension against a fake gateway and a temp
 * PI_CODING_AGENT_DIR, then assert what /models-refresh writes to models.json.
 *
 *   node --experimental-strip-types test/run.mjs
 */
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PAYLOAD = {
  data: [
    {
      id: "alpha-chat",
      name: "Alpha Chat",
      context_length: 200_000,
      max_output_tokens: 32_000,
      thinking: { enabled: true, levels: ["low", "high"] },
    },
    {
      id: "beta-vision",
      display_name: "Beta Vision",
      context_window: 128_000,
      reasoning: { effort_levels: ["minimal", "low", "medium", "high"] },
      architecture: { input_modalities: ["text", "image"] },
    },
    { id: "gamma-plain" },
  ],
};

const KEY = "test-key";

const server = createServer((req, res) => {
  if (!/\/models$/.test(req.url ?? "")) {
    res.writeHead(404).end("nope");
    return;
  }
  if (req.headers.authorization !== `Bearer ${KEY}`) {
    res.writeHead(401, { "content-type": "application/json" }).end('{"error":{"message":"bad key"}}');
    return;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(PAYLOAD));
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

const dir = mkdtempSync(join(tmpdir(), "models-refresh-"));
process.env.PI_CODING_AGENT_DIR = dir;
process.env.AUTO_MODELS_TIMEOUT = "3000";

const modelsFile = join(dir, "models.json");
writeFileSync(
  modelsFile,
  JSON.stringify(
    {
      providers: {
        // No "models" array -> auto provider, refreshed at startup and by name.
        fake: { baseUrl: `http://127.0.0.1:${port}`, apiKey: KEY },
        // Hand-written list -> skipped at startup, refreshed only when named.
        curated: { baseUrl: `http://127.0.0.1:${port}`, apiKey: KEY, models: [{ id: "old", name: "Old" }] },
      },
    },
    null,
    2,
  ),
);

const registered = { commands: new Map(), providers: new Map() };
const notices = [];
const pi = {
  registerCommand(name, def) {
    registered.commands.set(name, def);
  },
  registerProvider(name, def) {
    registered.providers.set(name, def);
  },
  on() {},
};
const ctx = { ui: { notify: (message, level) => notices.push({ message, level }) } };

const failures = [];
const check = (label, cond, detail) => {
  if (!cond) failures.push(`${label}${detail ? ` — ${detail}` : ""}`);
};

try {
  const mod = await import("../extensions/models-refresh.ts");
  await mod.default(pi);

  check("startup registers auto provider", registered.providers.has("fake"));
  check("startup does not touch curated list", !registered.providers.has("curated"));

  const refresh = registered.commands.get("models-refresh");
  check("command registered", typeof refresh?.handler === "function");

  notices.length = 0;
  await refresh.handler("fake", ctx);

  const note = notices.at(-1);
  check("notifies info", note?.level === "info", JSON.stringify(note));
  check("reports saved provider", /saved fake to models\.json/.test(note?.message ?? ""), note?.message);

  const cfg = JSON.parse(readFileSync(modelsFile, "utf8"));
  const models = cfg.providers.fake.models ?? [];
  const byId = Object.fromEntries(models.map((m) => [m.id, m]));

  check("models persisted", models.length === 3, `got ${models.length}`);
  check("id/name from payload", byId["alpha-chat"]?.name === "Alpha Chat");
  check("display_name used as name", byId["beta-vision"]?.name === "Beta Vision");
  check("context_length read", byId["alpha-chat"]?.contextWindow === 200_000);
  check("context_window read", byId["beta-vision"]?.contextWindow === 128_000);
  check("max_output_tokens read", byId["alpha-chat"]?.maxTokens === 32_000);
  check("defaults for silent model", byId["gamma-plain"]?.contextWindow === 128_000);
  check("vision detected", JSON.stringify(byId["beta-vision"]?.input) === '["text","image"]');
  check("text-only model", JSON.stringify(byId["gamma-plain"]?.input) === '["text"]');
  check("reasoning from thinking.levels", byId["alpha-chat"]?.reasoning === true);

  const alphaMap = byId["alpha-chat"]?.thinkingLevelMap ?? {};
  check("unlisted level hidden", alphaMap.medium === null, JSON.stringify(alphaMap));
  check("listed level mapped", alphaMap.low === "low" && alphaMap.high === "high");
  check("xhigh not advertised", !("xhigh" in alphaMap));

  const betaMap = byId["beta-vision"]?.thinkingLevelMap ?? {};
  check("effort_levels map", betaMap.minimal === "minimal" && betaMap.high === "high", JSON.stringify(betaMap));

  check("reasoning default on", byId["gamma-plain"]?.reasoning === true);

  const backups = readdirSync(dir).filter((f) => f.startsWith("models.json.bak-fake-"));
  check("backup written", backups.length === 1, backups.join(","));

  // Curated provider keeps its hand-written list until explicitly refreshed.
  check("curated list untouched", cfg.providers.curated.models[0].id === "old");

  // Naming it refreshes and saves it too.
  notices.length = 0;
  await refresh.handler("curated", ctx);
  const after = JSON.parse(readFileSync(modelsFile, "utf8"));
  check("curated refreshed on demand", after.providers.curated.models.length === 3);

  // Bad key surfaces as a failure, not a silent success.
  writeFileSync(modelsFile, JSON.stringify({ providers: { fake: { baseUrl: `http://127.0.0.1:${port}`, apiKey: "wrong" } } }));
  notices.length = 0;
  await refresh.handler("fake", ctx);
  const failNote = notices.at(-1);
  check("auth failure reported", /failed: fake/.test(failNote?.message ?? "") && failNote?.level === "warning", JSON.stringify(failNote));
} finally {
  server.close();
  rmSync(dir, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`FAIL (${failures.length})`);
  for (const f of failures) console.error(` - ${f}`);
  process.exit(1);
}
console.log("ok — all models-refresh checks passed");
