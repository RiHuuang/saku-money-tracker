import assert from "node:assert/strict";
import { test } from "node:test";
import { nativeCsp } from "./csp";

test("the Android WebView policy allows only Saku's API and live socket", () => {
  const policy = nativeCsp("https://app.sakumoney.my.id");
  assert.match(policy, /connect-src 'self' https:\/\/app\.sakumoney\.my\.id wss:\/\/app\.sakumoney\.my\.id;/);
  assert.match(policy, /worker-src 'self' blob:/);
  assert.doesNotMatch(policy, /'unsafe-eval'|connect-src[^;]*\swss:[\s;]|\*/, "no eval, no bare wss:, no wildcard");
  assert.doesNotMatch(policy, /frame-ancestors|report-uri/, "a meta policy cannot use header-only directives");
  assert.equal(nativeCsp(""), nativeCsp("").replace(/ https?:\/\/\S+/g, ""), "without an API URL only the app itself is allowed");
});

test("the stock Android 12 WebView skips the unsupported WebAssembly keyword", () => {
  const api = "https://app.sakumoney.my.id";
  const old = nativeCsp(api, "Android 12; wv) Chrome/91.0.4472.114 Mobile Safari/537.36");
  const modern = nativeCsp(api, "Android 16; wv) Chrome/133.0.6943.137 Mobile Safari/537.36");
  assert.match(old, /script-src 'self';/);
  assert.match(modern, /script-src 'self' 'wasm-unsafe-eval';/);
  assert.equal(old, modern.replace(" 'wasm-unsafe-eval'", ""));
});
