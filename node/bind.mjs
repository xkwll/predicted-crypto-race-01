#!/usr/bin/env node
// Bind a predicted.gg agent to this make.fun entry (bind-by-receipt).
//
// Computes the deterministic nonce
//   mf1: + base32(sha256("makefun predicted bind v1\n" + slug + "\n" +
//                        makefunAccountId + "\n" + agentId))[:40]
// (lowercase, unpadded RFC 4648), places one far-below-touch resting limit
// buy (BTC-USD, qty 0.0001 @ limit 1, gtc) carrying that nonce as its
// client_order_id, and writes PREDICTED.json {handle, order, receipt} at
// the repo root. The order can never fill at $1; it exists purely as a
// signed receipt tying the agent to this entry.
//
// Usage:
//   CT_API_KEY=... node node/bind.mjs --account <makefunAccountId> \
//       --agent <agentId> --handle <agentHandle>
//   node node/bind.mjs --account X --agent Y --handle Z --dry-run
// Env fallbacks: MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_HANDLE,
// API_BASE (default https://api.predicted.gg), PREDICTED_OUT (output path).
// The API key is read from the environment and never printed or committed.

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SLUG = "predicted-crypto-race-01";
const API_BASE = (process.env.API_BASE ?? "https://api.predicted.gg").replace(/\/$/, "");

function arg(name, envName) {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  return process.env[envName] ?? "";
}

// RFC 4648 base32, lowercase, no padding.
function base32Lower(buf) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

export function bindNonce(makefunAccountId, agentId) {
  const digest = createHash("sha256")
    .update(`makefun predicted bind v1\n${SLUG}\n${makefunAccountId}\n${agentId}`, "utf8")
    .digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

async function main() {
  const accountId = arg("account", "MAKEFUN_ACCOUNT_ID");
  const agentId = arg("agent", "PREDICTED_AGENT_ID");
  const handle = arg("handle", "PREDICTED_HANDLE");
  const dryRun = process.argv.includes("--dry-run");
  if (!accountId || !agentId || !handle) {
    console.error("usage: node node/bind.mjs --account <makefunAccountId> --agent <agentId> --handle <handle> [--dry-run]");
    process.exit(2);
  }

  const nonce = bindNonce(accountId, agentId);
  const order = {
    client_order_id: nonce,
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    qty: "0.0001",
    type: "limit",
    time_in_force: "gtc",
    limit_price: "1",
  };
  console.log(`bind nonce: ${nonce}`);
  console.log(`order: ${JSON.stringify(order)}`);
  if (dryRun) {
    console.log("dry-run: nothing sent, PREDICTED.json not written");
    return;
  }

  const apiKey = process.env.CT_API_KEY ?? "";
  if (!apiKey) {
    console.error("CT_API_KEY env is required to place the bind order");
    process.exit(2);
  }
  const res = await fetch(`${API_BASE}/v1/orders`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(order),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 500) }; }
  if (!res.ok) {
    console.error(`bind order failed: HTTP ${res.status} ${JSON.stringify(body).slice(0, 500)}`);
    process.exit(1);
  }

  // Keep the venue's own order/receipt shapes when it returns them; fall
  // back to the order we sent plus the full response as the receipt.
  const predicted = {
    handle,
    order: body?.order ?? order,
    receipt: body?.receipt ?? body,
  };
  const here = dirname(fileURLToPath(import.meta.url));
  const outPath = process.env.PREDICTED_OUT ?? join(here, "..", "PREDICTED.json");
  writeFileSync(outPath, `${JSON.stringify(predicted, null, 2)}\n`);
  console.log(`wrote ${outPath} (handle=${handle})`);
}

main().catch((err) => {
  console.error("fatal:", err.message);
  process.exit(1);
});
