import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  CIXY_LLM_BENCH_MS,
  CIXY_LLM_DEFAULT_MODELS,
  CIXY_LLM_ENV_KEYS,
  CIXY_LLM_LONG_PROMPT,
  CIXY_LLM_ORDER,
  CIXY_LLM_ROUTE_MAX_SECONDS,
  CIXY_LLM_TIMEOUT_MS,
  CixyLlmError,
  cixyComplete,
  cixySystemsForCall,
  cixyTranscriptIsSensitive,
  parseModelJson,
  resetCixyLlmBench,
} from "../lib/ai/cixy-llm.ts";

const originalFetch = globalThis.fetch;
const originalNow = Date.now;
const originalInfo = console.info;
const USER_TEXT = "USER_MESSAGE_SHOULD_NOT_BE_LOGGED";
const SECRET_KEY = "test-provider-key";

function clearLlmEnv() {
  for (const key of CIXY_LLM_ENV_KEYS) delete process.env[key];
  resetCixyLlmBench();
}

function enable(ids) {
  if (ids.includes("gemini")) process.env.GEMINI_API_KEY = SECRET_KEY;
  if (ids.includes("groq")) process.env.GROQ_API_KEY = SECRET_KEY;
  if (ids.includes("openrouter")) process.env.OPENROUTER_API_KEY = SECRET_KEY;
  if (ids.includes("cloudflare")) {
    process.env.CLOUDFLARE_AI_ACCOUNT_ID = "a".repeat(32);
    process.env.CLOUDFLARE_AI_API_TOKEN = SECRET_KEY;
  }
  if (ids.includes("anthropic")) process.env.ANTHROPIC_API_KEY = SECRET_KEY;
}

function providerOf(url) {
  if (url.includes("generativelanguage.googleapis.com")) return "gemini";
  if (url.includes("api.groq.com")) return "groq";
  if (url.includes("openrouter.ai")) return "openrouter";
  if (url.includes("api.cloudflare.com")) return "cloudflare";
  if (url.includes("api.anthropic.com")) return "anthropic";
  return "unknown";
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function okFor(id, text) {
  if (id === "gemini") {
    return jsonResponse(200, {
      candidates: [{ content: { parts: [{ thought: true, text: "hidden" }, { text }] } }],
    });
  }
  if (id === "anthropic") {
    return jsonResponse(200, { content: [{ type: "text", text }] });
  }
  if (id === "cloudflare") {
    return jsonResponse(200, { success: true, result: { response: text } });
  }
  return jsonResponse(200, { choices: [{ message: { content: text } }] });
}

function scriptedFetch(steps) {
  const urls = [];
  const inits = [];
  const cursor = new Map();
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    urls.push(url);
    inits.push(init ?? {});
    const id = providerOf(url);
    if (id === "unknown") throw new Error("unexpected url");
    const list = steps[id] ?? [];
    const index = cursor.get(id) ?? 0;
    cursor.set(id, index + 1);
    const step = list[index] ?? list[list.length - 1];
    if (!step) throw new Error(`unscripted ${id}`);
    if (step === "throw") throw new TypeError("network down");
    if (step === "timeout") {
      const error = new Error("timed out");
      error.name = "TimeoutError";
      throw error;
    }
    if ("text" in step) return okFor(id, step.text);
    return jsonResponse(step.status, step.body ?? { error: "no" });
  };
  return { urls, inits };
}

const ask = {
  system: "You are Cixy.",
  messages: [{ role: "user", content: USER_TEXT }],
  maxTokens: 256,
};

const logs = [];

beforeEach(() => {
  clearLlmEnv();
  logs.length = 0;
  console.info = (...args) => {
    logs.push(args.map(String).join(" "));
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  Date.now = originalNow;
  console.info = originalInfo;
  clearLlmEnv();
});

describe("cixy text provider chain", () => {
  it("tries Cloudflare first, then Gemini, and stops at the first success", async () => {
    assert.deepEqual(CIXY_LLM_ORDER, ["cloudflare", "gemini", "openrouter", "groq", "anthropic"]);
    assert.equal(CIXY_LLM_TIMEOUT_MS.cloudflare, 15_000);
    assert.equal(CIXY_LLM_TIMEOUT_MS.gemini, 15_000);
    assert.equal(CIXY_LLM_DEFAULT_MODELS.gemini, "gemini-2.5-flash-lite");
    assert.equal(CIXY_LLM_DEFAULT_MODELS.anthropic, "claude-sonnet-4-5");
    assert.equal(CIXY_LLM_BENCH_MS, 60_000);
    const budget = CIXY_LLM_ORDER.reduce((sum, id) => sum + CIXY_LLM_TIMEOUT_MS[id], 0);
    assert.ok(budget <= CIXY_LLM_ROUTE_MAX_SECONDS * 1000);
    enable(CIXY_LLM_ORDER);
    const seen = scriptedFetch({
      cloudflare: [{ text: "from cloudflare" }],
      gemini: [{ text: "from gemini" }],
      openrouter: [{ text: "from openrouter" }],
      groq: [{ text: "from groq" }],
      anthropic: [{ text: "from anthropic" }],
    });

    const result = await cixyComplete(ask);
    assert.deepEqual(result, {
      text: "from cloudflare",
      provider: "cloudflare",
      model: CIXY_LLM_DEFAULT_MODELS.cloudflare,
    });
    assert.deepEqual(seen.urls.map(providerOf), ["cloudflare"]);
    assert.equal(seen.urls[0]?.includes(SECRET_KEY), false);
    const headers = new Headers(seen.inits[0]?.headers);
    assert.equal(headers.get("authorization"), `Bearer ${SECRET_KEY}`);
    assert.ok(seen.inits[0]?.signal instanceof AbortSignal);
    const body = JSON.parse(String(seen.inits[0]?.body));
    assert.equal(body.messages[0]?.content, "You are Cixy.");
    assert.equal(body.max_tokens, 256);
  });

  it("skips providers whose env vars are missing, including Groq", async () => {
    process.env.GEMINI_API_KEY = "   ";
    process.env.GROQ_API_KEY = "";
    enable(["openrouter", "anthropic"]);
    const seen = scriptedFetch({
      openrouter: [{ status: 500 }],
      anthropic: [{ text: "from anthropic" }],
    });

    const result = await cixyComplete(ask);
    assert.equal(result.provider, "anthropic");
    assert.equal(result.model, "claude-sonnet-4-5");
    assert.equal(result.text, "from anthropic");
    assert.deepEqual(seen.urls.map(providerOf), ["openrouter", "anthropic"]);
  });

  it("falls through a low credit balance and a 429, and benches both for 60 seconds", async () => {
    enable(["cloudflare", "gemini", "openrouter"]);
    let now = 1_000_000;
    Date.now = () => now;
    const seen = scriptedFetch({
      cloudflare: [{ status: 429, body: { error: "rate limit" } }, { text: "from cloudflare" }],
      gemini: [{ status: 400, body: { error: { message: "Your credit balance is too low to access the Anthropic API." } } }],
      openrouter: [{ text: "from openrouter" }],
    });

    const first = await cixyComplete(ask);
    assert.equal(first.provider, "openrouter");
    assert.equal(first.model, CIXY_LLM_DEFAULT_MODELS.openrouter);
    assert.deepEqual(seen.urls.map(providerOf), ["cloudflare", "gemini", "openrouter"]);

    seen.urls.length = 0;
    now = 1_000_000 + 30_000;
    const second = await cixyComplete(ask);
    assert.equal(second.provider, "openrouter");
    assert.deepEqual(seen.urls.map(providerOf), ["openrouter"]);

    seen.urls.length = 0;
    now = 1_000_000 + CIXY_LLM_BENCH_MS + 1;
    const third = await cixyComplete(ask);
    assert.equal(third.provider, "cloudflare");
    assert.equal(seen.urls.map(providerOf)[0], "cloudflare");
  });

  it("does not bench a timeout, and still tries when every provider is benched", async () => {
    enable(["cloudflare", "gemini"]);
    let now = 5_000;
    Date.now = () => now;
    const seen = scriptedFetch({
      cloudflare: ["timeout", { text: "from cloudflare" }],
      gemini: [{ text: "from gemini" }],
    });

    const first = await cixyComplete(ask);
    assert.equal(first.provider, "gemini");
    assert.equal(first.text, "from gemini");
    assert.deepEqual(seen.urls.map(providerOf), ["cloudflare", "gemini"]);

    seen.urls.length = 0;
    now = 5_000 + 1_000;
    const during = await cixyComplete(ask);
    assert.equal(during.provider, "cloudflare");
    assert.deepEqual(seen.urls.map(providerOf), ["cloudflare"]);

    clearLlmEnv();
    console.info = (...args) => {
      logs.push(args.map(String).join(" "));
    };
    enable(["cloudflare", "gemini", "anthropic"]);
    now = 9_000;
    Date.now = () => now;
    const blocked = scriptedFetch({
      cloudflare: [
        { status: 429, body: { error: "rate limit" } },
        { text: "from cloudflare" },
      ],
      gemini: [{ status: 429, body: { error: "too many requests" } }],
      anthropic: [{ status: 400, body: { error: { message: "Your credit balance is too low" } } }],
    });
    await assert.rejects(cixyComplete(ask), (error) => error instanceof CixyLlmError);
    blocked.urls.length = 0;
    now = 9_000 + 1_000;
    const forced = await cixyComplete(ask);
    assert.equal(forced.provider, "cloudflare");
    assert.equal(blocked.urls.map(providerOf)[0], "cloudflare");

    clearLlmEnv();
    console.info = (...args) => {
      logs.push(args.map(String).join(" "));
    };
    enable(["openrouter", "groq"]);
    const server = scriptedFetch({
      openrouter: [{ status: 500 }, { text: "from openrouter" }],
      groq: [{ text: "from groq" }],
    });
    const failed = await cixyComplete(ask);
    assert.equal(failed.provider, "groq");
    server.urls.length = 0;
    const retried = await cixyComplete(ask);
    assert.equal(retried.provider, "openrouter");
    assert.equal(server.urls.map(providerOf)[0], "openrouter");
  });

  it("sends wallet, bank, card, and trading details only to Anthropic", async () => {
    enable(["gemini", "cloudflare", "openrouter", "anthropic"]);
    const seen = scriptedFetch({
      gemini: [{ text: "should not be used" }],
      anthropic: [{ text: "from anthropic" }],
    });
    const samples = [
      "My wallet balance is 400 Ixis.",
      "The card number is 4242 4242 4242 4242.",
      "Bank account 00123456789 please.",
      "Trading account 883921 lost money.",
    ];
    for (const content of samples) {
      assert.equal(cixyTranscriptIsSensitive([{ content }]), true, content);
    }
    assert.equal(cixyTranscriptIsSensitive([{ content: "What does Receipts Personal cost?" }]), false);
    assert.equal(cixyTranscriptIsSensitive([{ content: "Card ending 1234" }]), false);
    assert.equal(cixyTranscriptIsSensitive([{ content: "Should I open a trading account?" }]), false);

    const result = await cixyComplete({
      ...ask,
      messages: [{ role: "user", content: samples[0] }],
      sensitive: true,
      anthropicModel: "claude-sonnet-4-5",
    });
    assert.equal(result.provider, "anthropic");
    assert.equal(result.model, "claude-sonnet-4-5");
    assert.deepEqual(seen.urls.map(providerOf), ["anthropic"]);
    const body = JSON.parse(String(seen.inits[0]?.body));
    assert.equal(body.model, "claude-sonnet-4-5");
    assert.equal(body.system, "You are Cixy.");
    assert.equal(seen.urls[0]?.includes(SECRET_KEY), false);
  });

  it("does not fall through to a free provider when a sensitive Anthropic call fails", async () => {
    enable(["gemini", "anthropic"]);
    const seen = scriptedFetch({
      gemini: [{ text: "from gemini" }],
      anthropic: [{ status: 400, body: { error: { message: "Your credit balance is too low" } } }],
    });
    await assert.rejects(
      cixyComplete({ ...ask, sensitive: true }),
      (error) => {
        assert.ok(error instanceof CixyLlmError);
        assert.equal(error.billing, true);
        assert.match(error.message, /credit balance/);
        return true;
      },
    );
    assert.deepEqual(seen.urls.map(providerOf), ["anthropic"]);
  });

  it("gives free models the short prompt only when the full prompt is very long", async () => {
    const short = cixySystemsForCall("full persona", "short persona");
    assert.deepEqual(short, { system: "full persona" });
    const longFull = "x".repeat(CIXY_LLM_LONG_PROMPT + 1);
    const long = cixySystemsForCall(longFull, "short persona");
    assert.equal(long.systemFree, "short persona");

    enable(["cloudflare", "anthropic"]);
    const seen = scriptedFetch({
      cloudflare: [{ status: 429, body: { error: "rate limit" } }],
      anthropic: [{ text: "from anthropic" }],
    });
    const result = await cixyComplete({
      ...ask,
      system: longFull,
      systemFree: "short persona",
      anthropicModel: "claude-sonnet-4-5",
    });
    assert.equal(result.provider, "anthropic");
    const cloudflareBody = JSON.parse(String(seen.inits[0]?.body));
    assert.equal(cloudflareBody.messages[0]?.content, "short persona");
    const anthropicBody = JSON.parse(String(seen.inits[1]?.body));
    assert.equal(anthropicBody.system, longFull);
    assert.equal(anthropicBody.model, "claude-sonnet-4-5");
  });

  it("logs the provider and omits keys and message text", async () => {
    enable(["cloudflare", "gemini"]);
    scriptedFetch({
      cloudflare: [{ status: 429, body: { error: USER_TEXT } }],
      gemini: [{ text: "from gemini" }],
    });
    await cixyComplete(ask);
    const joined = logs.join("\n");
    assert.match(joined, /cixy_llm_answered/);
    assert.match(joined, /"provider":"gemini"/);
    assert.match(joined, /"provider":"cloudflare"/);
    assert.equal(joined.includes(SECRET_KEY), false);
    assert.equal(joined.includes(USER_TEXT), false);
    assert.equal(joined.includes("x-goog-api-key"), false);
  });
});

describe("json fences and route wiring", () => {
  it("strips code fences and rejects anything that is not a JSON object", () => {
    const parsed = parseModelJson('```json\n{"merchant":"Cafe","total":"$4.00"}\n```');
    assert.equal(parsed.merchant, "Cafe");
    assert.equal(parsed.total, "$4.00");
    assert.throws(() => parseModelJson("```json\n[1,2]\n```"), SyntaxError);
    assert.throws(() => parseModelJson("not json"), SyntaxError);
  });

  it("keeps the Deduxis prompt on the chain and leaves receipt vision on Anthropic", () => {
    const chat = readFileSync(new URL("../app/api/chat/route.ts", import.meta.url), "utf8");
    const extract = readFileSync(new URL("../app/api/extract/route.ts", import.meta.url), "utf8");
    const role = readFileSync(new URL("../lib/deduxis-cixy.ts", import.meta.url), "utf8");
    const core = readFileSync(new URL("../lib/apixis-cixy.ts", import.meta.url), "utf8");
    const coreText = core.match(/export const CIXY_CORE = `([\s\S]*?)`;/)?.[1] ?? "";
    const roleText = role.match(/export const DEDUXIS_PRODUCT_ROLE = `([\s\S]*?)`;/)?.[1] ?? "";
    const full = `${coreText}\n\n${roleText.trim()}`;
    assert.ok(full.length > 1000);
    assert.ok(full.length <= CIXY_LLM_LONG_PROMPT);

    assert.match(chat, /export const maxDuration = 60/);
    assert.match(chat, /DEDUXIS_CIXY_SYSTEM/);
    assert.match(chat, /cixyComplete/);
    assert.match(chat, /cixyTranscriptIsSensitive/);
    assert.match(chat, /claude-sonnet-4-5/);
    assert.doesNotMatch(chat, /@anthropic-ai\/sdk/);

    assert.match(extract, /@anthropic-ai\/sdk/);
    assert.match(extract, /type: "image"/);
    assert.match(extract, /parseModelJson/);
    assert.match(extract, /export const maxDuration = 60/);
    assert.doesNotMatch(extract, /cixyComplete/);
    assert.ok(60 >= CIXY_LLM_ROUTE_MAX_SECONDS);
  });
});
