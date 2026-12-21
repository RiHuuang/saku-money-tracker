import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs/promises";
import { build } from "esbuild";
import { CONSENT_VERSIONS, consentPurposeFor, validateConsentInput } from "./consent.js";

assert.throws(() => validateConsentInput({ purpose: "marketing", version: 1, granted: true }), /Unknown/);
assert.throws(() => validateConsentInput({ purpose: "ai_import", version: 0, granted: true }), /current version/);
assert.throws(() => validateConsentInput({ purpose: "ai_import", version: 1 }), /granted/);
assert.equal(consentPurposeFor("/v1/merchants/clean"), "merchant_tidy");
assert.equal(consentPurposeFor("/v1/import/extract"), "ai_import");
assert.equal(consentPurposeFor("/v1/import/match"), "ai_import");
assert.equal(consentPurposeFor("/v1/budget/suggest"), "ai_budget");
assert.equal(consentPurposeFor("/v1/me"), null);

const bundle = await build({ entryPoints: ["worker/index.js"], bundle: true, platform: "node", format: "esm", write: false });
const { default: worker } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`);
const { AI_CONSENT_REQUIRED } = JSON.parse(await fs.readFile("wrangler.stage.jsonc", "utf8")).vars;
const sqlite = new DatabaseSync(":memory:");
sqlite.exec(await fs.readFile("worker/schema.sql", "utf8"));
sqlite.exec("DROP TABLE consents");
const uid = "synthetic-consent-user", id = "synthetic-consent-session", secret = "synthetic-consent-secret", now = Date.now();
const hash = nodeCrypto.createHash("sha256").update(secret).digest("hex");
sqlite.prepare("INSERT INTO users VALUES(?,?,0,NULL,?)").run(uid, JSON.stringify({ name: "Synthetic", email: "synthetic@example.invalid" }), now);
sqlite.prepare("INSERT INTO sessions VALUES(?,?,?,?,?,?,?)").run(id, uid, hash, hash, now + 600000, now + 600000, now);
const prepared = (sql, values = []) => ({
  bind: (...args) => prepared(sql, args),
  first: async () => sqlite.prepare(sql).get(...values) ?? null,
  run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...values).changes) } }),
  all: async () => /\bRETURNING\b|^\s*SELECT/i.test(sql) ? { results: sqlite.prepare(sql).all(...values), meta: {} } : { results: [], meta: { changes: Number(sqlite.prepare(sql).run(...values).changes) } },
});
const batch = async (statements) => {
  sqlite.exec("BEGIN");
  try { const results = []; for (const statement of statements) results.push(await statement.all()); sqlite.exec("COMMIT"); return results; }
  catch (error) { sqlite.exec("ROLLBACK"); throw error; }
};
let aiCalls = 0;
const env = { DB: { prepare: prepared, batch }, AI_IMPORT_ENABLED: "true", AI_CONSENT_REQUIRED, AI: { run: async () => { aiCalls++; return { response: JSON.stringify({ names: ["Alfamart"] }), usage: { prompt_tokens: 100, completion_tokens: 10 } }; } } };
const post = (path, body, options = env) => worker.fetch(new Request(`https://saku.example${path}`, { method: "POST", headers: { authorization: `Bearer ${id}.${secret}`, "content-type": "application/json", "x-saku-user-id": uid }, body: JSON.stringify(body) }), options);
const clean = (options) => post("/v1/merchants/clean", { names: ["QRIS ALFAMART 0123 JKT"] }, options);
crypto.subtle.timingSafeEqual = nodeCrypto.timingSafeEqual;
try {
  const refused = await clean();
  assert.equal(refused.status, 403, "the Stage configuration requires a receipt, even on a database without the consent table");
  assert.match(await refused.text(), /consent_missing/);
  for (const path of ["/v1/import/extract", "/v1/import/match", "/v1/budget/suggest"]) {
    const denied = await post(path, {});
    assert.equal(denied.status, 403, `${path} requires a receipt before processing the request`);
    assert.match(await denied.text(), /consent_missing/);
  }
  assert.equal(aiCalls, 0, "nothing reaches the AI binding without consent");

  assert.equal((await post("/v1/me/consent", { purpose: "merchant_tidy", version: 0, granted: true })).status, 400);
  const granted = await post("/v1/me/consent", { purpose: "merchant_tidy", version: CONSENT_VERSIONS.merchant_tidy, granted: true });
  assert.equal(granted.status, 200, await granted.clone().text());
  const receipt = sqlite.prepare("SELECT * FROM consents WHERE uid=? AND purpose='merchant_tidy'").get(uid);
  assert.equal(receipt.version, 1);
  assert.ok(receipt.granted_at >= now && receipt.withdrawn_at === null, "the receipt keeps purpose, version and time");

  assert.equal((await clean()).status, 200, "the route works once the receipt exists");
  assert.equal(aiCalls, 1);
  assert.equal((await post("/v1/import/match", { items: [] })).status, 403, "tidy consent does not cover statement matching");

  assert.equal((await post("/v1/me/consent", { purpose: "merchant_tidy", version: 1, granted: false })).status, 200);
  assert.ok(sqlite.prepare("SELECT withdrawn_at FROM consents WHERE uid=?").get(uid).withdrawn_at >= now, "withdrawal is recorded, not deleted");
  assert.equal((await clean()).status, 403, "withdrawing consent stops the route again");
  assert.equal(aiCalls, 1);
  const restored = await post("/v1/me/consent", { purpose: "merchant_tidy", version: 1, granted: true, ifMissing: true });
  assert.equal(restored.status, 403, "a repair request cannot replace the withdrawal");
  assert.match(await restored.text(), /consent_required/);
  const noReceipt = { purpose: "ai_budget", version: 1 };
  assert.equal((await post("/v1/me/consent", { ...noReceipt, granted: false })).status, 200);
  assert.equal((await post("/v1/me/consent", { ...noReceipt, granted: true, ifMissing: true })).status, 403, "withdrawing before the first receipt leaves a block");

  const { AI_CONSENT_REQUIRED: _flag, ...unenforced } = env;
  assert.equal((await clean(unenforced)).status, 403, "known withdrawals apply during the rollout");
  assert.equal((await post("/v1/import/match", { items: [] }, unenforced)).status, 400, "a missing receipt still allows older clients through to validation");
  assert.equal((await post("/v1/me/consent", { purpose: "merchant_tidy", version: 1, granted: true })).status, 200);
  assert.equal((await clean()).status, 200, "a fresh grant permits the operation again");
  console.log("Consent route: receipts per purpose and version, 403 without one, withdrawal, enforcement flag passed");
} finally { delete crypto.subtle.timingSafeEqual; sqlite.close(); }
