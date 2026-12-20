import { Hono } from "hono";
import { paymentMiddleware } from "@x402/hono";
import { x402ResourceServer, HTTPFacilitatorClient } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { declareDiscoveryExtension, bazaarResourceServerExtension } from "@x402/extensions";
import { createFacilitatorConfig } from "@coinbase/x402";
import { keccak_256 } from "@noble/hashes/sha3.js";

const DEFAULT_PAY_TO = "0x3AA4Fe1DA5Df8EECeb15a345f34C84C4b75B4F62";
const DEFAULT_FACILITATOR = "https://facilitator.payai.network";
const NETWORK = "eip155:8453"; // Base mainnet

const RPC = {
  base: "https://mainnet.base.org",
  ethereum: "https://eth.llamarpc.com",
};

function facilitatorClient(env) {
  if (env.CDP_API_KEY_ID && env.CDP_API_KEY_SECRET) {
    // CDP facilitator: required for Coinbase Bazaar indexing.
    return new HTTPFacilitatorClient(
      createFacilitatorConfig(env.CDP_API_KEY_ID, env.CDP_API_KEY_SECRET),
    );
  }
  // PayAI facilitator: no account needed; lists in the PayAI Bazaar.
  return new HTTPFacilitatorClient({ url: env.FACILITATOR_URL || DEFAULT_FACILITATOR });
}

// ---------- EVM address risk check ----------

function toChecksumAddress(addr) {
  const lower = addr.slice(2).toLowerCase();
  const hash = [...keccak_256(new TextEncoder().encode(lower))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  let out = "0x";
  for (let i = 0; i < 40; i++) {
    out += parseInt(hash[i], 16) >= 8 ? lower[i].toUpperCase() : lower[i];
  }
  return out;
}

async function ethGetCode(chain, address) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const res = await fetch(RPC[chain], {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [address, "latest"] }),
      signal: ctrl.signal,
    });
    const json = await res.json();
    if (typeof json.result === "string") return json.result !== "0x";
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function addressRisk(address, chain) {
  const flags = [];
  let score = 0;
  if (typeof address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    return { valid: false, address: address ?? null, chain, riskScore: 100, flags: ["invalid_format"], note: "Not a valid 20-byte EVM address." };
  }
  const checksummed = toChecksumAddress(address);
  const checksumValid = address === checksummed;
  const checksumAbsent = address === address.toLowerCase() || address === "0x" + address.slice(2).toUpperCase();
  if (!checksumValid && !checksumAbsent) { flags.push("checksum_mismatch"); score += 40; }
  if (checksumAbsent) { flags.push("checksum_absent"); score += 10; }
  const lower = address.toLowerCase();
  if (lower === "0x0000000000000000000000000000000000000000") { flags.push("zero_address"); score += 50; }
  if (lower.endsWith("dead")) { flags.push("burn_address_pattern"); score += 30; }
  const isContract = await ethGetCode(chain, address);
  if (isContract === true) { flags.push("contract"); score += 10; }
  if (isContract === null) flags.push("contract_check_unavailable");
  score = Math.min(100, score);
  return {
    valid: true,
    address,
    checksummed,
    checksumValid,
    chain,
    isContract,
    riskScore: score,
    riskLevel: score >= 50 ? "high" : score >= 20 ? "medium" : "low",
    flags,
    note: "Heuristic format/checksum/contract check only; not a sanctions or fraud screening.",
  };
}

// ---------- Extractive text summary ----------

const STOP = new Set("the a an and or of to in is are was were for on with as by at from this that it be has have had not but".split(" "));

function summarize(text, maxSentences = 3) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  const sentences = (clean.match(/[^.!?。！？]+[.!?。！？]+|[^.!?。！？]+$/g) || [])
    .map((s) => s.trim()).filter((s) => s.length > 1);
  const words = clean.toLowerCase().match(/[a-z0-9]+|[\u4e00-\u9fff]/g) || [];
  const freq = new Map();
  for (const w of words) if (!STOP.has(w)) freq.set(w, (freq.get(w) || 0) + 1);
  const scored = sentences.map((s, i) => {
    const sw = s.toLowerCase().match(/[a-z0-9]+|[\u4e00-\u9fff]/g) || [];
    const score = sw.reduce((a, w) => a + (freq.get(w) || 0), 0) / Math.max(1, Math.sqrt(sw.length));
    return { s, i, score };
  });
  const n = Math.max(1, Math.min(10, Number(maxSentences) || 3));
  const picked = [...scored].sort((a, b) => b.score - a.score).slice(0, n).sort((a, b) => a.i - b.i);
  const keywords = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([w]) => w);
  return {
    summary: picked.map((p) => p.s).join(" "),
    keywords,
    stats: {
      chars: clean.length,
      words: words.length,
      sentences: sentences.length,
      readingMinutes: Math.max(1, Math.round(words.length / 200)),
    },
  };
}

// ---------- App ----------

function buildApp(env = {}) {
  const payTo = env.PAY_TO || DEFAULT_PAY_TO;
  const app = new Hono();

  const resourceServer = new x402ResourceServer(facilitatorClient(env))
    .register(NETWORK, new ExactEvmScheme())
    .registerExtension(bazaarResourceServerExtension);

  const routes = {
    "GET /v1/address-risk": {
      accepts: [{ scheme: "exact", price: "$0.01", network: NETWORK, payTo }],
      description: "EVM address risk check: EIP-55 checksum validation, zero/burn address flags, and contract detection via public RPC. Returns a 0-100 heuristic risk score as JSON.",
      mimeType: "application/json",
      extensions: declareDiscoveryExtension({
        method: "GET",
        input: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", chain: "base" },
        inputSchema: {
          properties: {
            address: { type: "string", description: "EVM address to check (0x + 40 hex chars)" },
            chain: { type: "string", enum: ["base", "ethereum"], description: "Chain for the contract check" },
          },
          required: ["address"],
        },
        output: {
          example: { valid: true, address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", checksumValid: true, chain: "base", isContract: true, riskScore: 10, riskLevel: "low", flags: ["contract"] },
        },
      }),
    },
    "POST /v1/text-summary": {
      accepts: [{ scheme: "exact", price: "$0.02", network: NETWORK, payTo }],
      description: "Extractive text summary: returns the most representative sentences, top keywords, and reading stats for English or Chinese text. JSON body with text and optional maxSentences (1-10).",
      mimeType: "application/json",
      extensions: declareDiscoveryExtension({
        method: "POST",
        bodyType: "json",
        input: { text: "Base is an Ethereum layer two network. It settles transactions on Ethereum mainnet. Fees on Base are low.", maxSentences: 2 },
        inputSchema: {
          properties: {
            text: { type: "string", description: "Text to summarize (max 20000 chars)" },
            maxSentences: { type: "number", description: "Summary length in sentences, 1-10" },
          },
          required: ["text"],
        },
        output: {
          example: { summary: "Base is an Ethereum layer two network. Fees on Base are low.", keywords: ["base", "ethereum"], stats: { chars: 120, words: 22, sentences: 3, readingMinutes: 1 } },
        },
      }),
    },
    "GET /v1/text-summary": {
      accepts: [{ scheme: "exact", price: "$0.02", network: NETWORK, payTo }],
      description: "Extractive text summary via query parameter: returns representative sentences, keywords, and reading stats for short English or Chinese text.",
      mimeType: "application/json",
      extensions: declareDiscoveryExtension({
        method: "GET",
        input: { text: "Base is an Ethereum layer two network with low fees.", maxSentences: 1 },
        inputSchema: {
          properties: {
            text: { type: "string", description: "Short text to summarize (URL-encoded)" },
            maxSentences: { type: "number", description: "Summary length in sentences, 1-10" },
          },
          required: ["text"],
        },
        output: {
          example: { summary: "Base is an Ethereum layer two network with low fees.", keywords: ["base", "ethereum"], stats: { chars: 51, words: 9, sentences: 1, readingMinutes: 1 } },
        },
      }),
    },
  };

  const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const acceptsFor = (amount) => [{ scheme: "exact", network: NETWORK, asset: USDC_BASE, amount, payTo, maxTimeoutSeconds: 300 }];
  const payInfo = (amountUsd) => ({
    price: { mode: "fixed", currency: "USD", amount: amountUsd },
    protocols: [{ x402: { scheme: "exact", network: NETWORK, asset: USDC_BASE, payTo } }],
  });

  app.get("/openapi.json", (c) => {
    const origin = new URL(c.req.url).origin;
    return c.json({
      openapi: "3.1.0",
      info: {
        title: "Steady x402 API",
        version: "1.0.0",
        description: "Pay-per-call EVM address risk checks and text summaries for AI agents, paid in USDC on Base via x402.",
        contact: { email: "1031837372@qq.com" },
      },
      servers: [{ url: origin }],
      paths: {
        "/v1/address-risk": {
          get: {
            operationId: "addressRisk",
            summary: "EVM address risk check",
            description: routes["GET /v1/address-risk"].description,
            "x-payment-info": payInfo("0.01"),
            parameters: [
              { name: "address", in: "query", required: true, schema: { type: "string" }, description: "EVM address to check (0x + 40 hex chars)" },
              { name: "chain", in: "query", required: false, schema: { type: "string", enum: ["base", "ethereum"], default: "base" } },
            ],
            responses: {
              200: { description: "Risk verdict JSON", content: { "application/json": { schema: { type: "object" } } } },
              402: { description: "Payment required (x402)" },
            },
          },
        },
        "/v1/text-summary": {
          get: {
            operationId: "textSummaryGet",
            summary: "Extractive text summary (query)",
            description: routes["GET /v1/text-summary"].description,
            "x-payment-info": payInfo("0.02"),
            parameters: [
              { name: "text", in: "query", required: true, schema: { type: "string" } },
              { name: "maxSentences", in: "query", required: false, schema: { type: "number", minimum: 1, maximum: 10 } },
            ],
            responses: {
              200: { description: "Summary JSON", content: { "application/json": { schema: { type: "object" } } } },
              402: { description: "Payment required (x402)" },
            },
          },
          post: {
            operationId: "textSummaryPost",
            summary: "Extractive text summary (JSON body)",
            description: routes["POST /v1/text-summary"].description,
            "x-payment-info": payInfo("0.02"),
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      text: { type: "string", description: "Text to summarize (max 20000 chars)" },
                      maxSentences: { type: "number", minimum: 1, maximum: 10 },
                    },
                    required: ["text"],
                  },
                },
              },
            },
            responses: {
              200: { description: "Summary JSON", content: { "application/json": { schema: { type: "object" } } } },
              402: { description: "Payment required (x402)" },
            },
          },
        },
      },
    });
  });

  app.get("/.well-known/x402", (c) => {
    const origin = new URL(c.req.url).origin;
    return c.json({
      x402Version: 2,
      name: "Steady x402 API",
      baseUrl: origin,
      contact: { email: "1031837372@qq.com" },
      tools: [
        { name: "address-risk", method: "GET", path: "/v1/address-risk", description: routes["GET /v1/address-risk"].description, price: "0.01", priceUsd: 0.01, paid: true, x402: true, payTo, amount: "10000", network: NETWORK, asset: USDC_BASE, accepts: acceptsFor("10000") },
        { name: "text-summary", method: "POST", path: "/v1/text-summary", description: routes["POST /v1/text-summary"].description, price: "0.02", priceUsd: 0.02, paid: true, x402: true, payTo, amount: "20000", network: NETWORK, asset: USDC_BASE, accepts: acceptsFor("20000") },
        { name: "text-summary-get", method: "GET", path: "/v1/text-summary", description: routes["GET /v1/text-summary"].description, price: "0.02", priceUsd: 0.02, paid: true, x402: true, payTo, amount: "20000", network: NETWORK, asset: USDC_BASE, accepts: acceptsFor("20000") },
      ],
      resources: [
        { resource: `${origin}/v1/address-risk`, route: "/v1/address-risk", method: "GET", description: routes["GET /v1/address-risk"].description, accepts: acceptsFor("10000") },
        { resource: `${origin}/v1/text-summary`, route: "/v1/text-summary", method: "POST", description: routes["POST /v1/text-summary"].description, accepts: acceptsFor("20000") },
        { resource: `${origin}/v1/text-summary`, route: "/v1/text-summary", method: "GET", description: routes["GET /v1/text-summary"].description, accepts: acceptsFor("20000") },
      ],
    });
  });

  // Dual-mirror 402 terms + fail-closed fallback: paid routes always answer
  // 402 with accepts[] in the JSON body (mirroring PAYMENT-REQUIRED), even if
  // the payment middleware throws on a cold isolate.
  const PAID = { "GET /v1/address-risk": "10000", "GET /v1/text-summary": "20000", "POST /v1/text-summary": "20000" };
  const static402 = (c, amount) => {
    const payload = {
      x402Version: 2,
      error: "Payment required",
      resource: { url: c.req.url, mimeType: "application/json" },
      accepts: acceptsFor(amount).map((a) => ({ ...a, maxAmountRequired: a.amount })),
      requirements: acceptsFor(amount).map((a) => ({ ...a, maxAmountRequired: a.amount })),
    };
    return new Response(JSON.stringify(payload), {
      status: 402,
      headers: { "content-type": "application/json", "PAYMENT-REQUIRED": btoa(JSON.stringify(payload)) },
    });
  };
  app.use("*", async (c, next) => {
    const amount = PAID[`${c.req.method} ${new URL(c.req.url).pathname}`];
    try {
      await next();
    } catch {
      if (amount) { c.res = static402(c, amount); return; }
      throw new Error("upstream error");
    }
    if (!amount) return;
    if (c.res.status >= 500) { c.res = static402(c, amount); return; }
    if (c.res.status !== 402) return;
    const hdr = c.res.headers.get("payment-required");
    let decoded = null;
    try { if (hdr) decoded = JSON.parse(atob(hdr)); } catch { /* static fallback below */ }
    const body = await c.res.clone().json().catch(() => ({}));
    if (body.accepts) return;
    const accepts = (decoded?.accepts || acceptsFor(amount)).map((a) => ({ ...a, maxAmountRequired: a.amount }));
    const merged = {
      x402Version: 2,
      error: "Payment required",
      resource: decoded?.resource || { url: c.req.url, mimeType: "application/json" },
      accepts,
      requirements: accepts,
      ...(decoded?.extensions ? { extensions: decoded.extensions } : {}),
    };
    const headers = new Headers(c.res.headers);
    headers.set("content-type", "application/json");
    headers.set("PAYMENT-REQUIRED", btoa(JSON.stringify(merged)));
    c.res = new Response(JSON.stringify(merged), { status: 402, headers });
  });

  app.use(paymentMiddleware(routes, resourceServer));

  app.get("/", (c) => c.json({
    service: "steady-x402-api",
    protocol: "x402 v2 (exact, USDC on Base eip155:8453)",
    payTo,
    endpoints: [
      { method: "GET", path: "/v1/address-risk?address=0x...&chain=base", price: "$0.01" },
      { method: "POST", path: "/v1/text-summary", price: "$0.02", body: { text: "string", maxSentences: 3 } },
      { method: "GET", path: "/v1/text-summary?text=...", price: "$0.02" },
    ],
    unpaid: "Paid routes return HTTP 402 with a PAYMENT-REQUIRED header and Bazaar discovery metadata.",
  }));

  app.get("/health", (c) => c.json({ ok: true }));

  app.get("/v1/address-risk", async (c) => {
    const address = c.req.query("address");
    const chain = c.req.query("chain") === "ethereum" ? "ethereum" : "base";
    if (!address) return c.json({ error: "missing_query_param:address" }, 400);
    return c.json(await addressRisk(address, chain));
  });

  app.post("/v1/text-summary", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.text !== "string" || !body.text.trim()) {
      return c.json({ error: "missing_field:text" }, 400);
    }
    if (body.text.length > 20000) return c.json({ error: "text_too_long:max_20000_chars" }, 400);
    return c.json(summarize(body.text, body.maxSentences));
  });

  app.get("/v1/text-summary", (c) => {
    const text = c.req.query("text");
    if (!text) return c.json({ error: "missing_query_param:text" }, 400);
    return c.json(summarize(text, c.req.query("maxSentences")));
  });

  return app;
}

let cachedApp = null;
let cachedKey = "";
function appForEnv(env) {
  const key = `${env.PAY_TO || ""}|${env.FACILITATOR_URL || ""}|${env.CDP_API_KEY_ID ? "cdp" : "payai"}`;
  if (!cachedApp || key !== cachedKey) {
    cachedApp = buildApp(env);
    cachedKey = key;
  }
  return cachedApp;
}

export default {
  fetch(req, env, ctx) {
    return appForEnv(env || {}).fetch(req, env, ctx);
  },
};

export { buildApp, addressRisk, summarize };
