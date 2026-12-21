import assert from "node:assert/strict";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: ["src/localStatementAI.ts"], bundle: true, platform: "node", format: "esm", write: false,
  plugins: [{ name: "native-ocr-fixture", setup(builder) {
    builder.onResolve({ filter: /^@capacitor\/core$/ }, () => ({ path: "core", namespace: "fixture" }));
    builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents:
      "export const Capacitor={getPlatform:()=> 'android'};export const registerPlugin=()=>globalThis.sakuOcrFixture;" }));
  } }],
});
let implementation, calls = 0;
globalThis.sakuOcrFixture = { recognizeImage: options => { calls++; return implementation(options); } };
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (callback, ms, ...args) => realSetTimeout(callback, ms === 20_000 ? 5 : ms, ...args);
try {
  const { localStatementAI } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);
  const header = { text: "CIMB NIAGA", rows: "CIMB NIAGA" };
  implementation = async () => header;
  assert.deepEqual(await localStatementAI.recognizeImage({ image: "local-image" }), header);
  let finish;
  implementation = () => new Promise(resolve => { finish = resolve; });
  let published;
  const held = localStatementAI.recognizeImage({ image: "local-image" }).then(value => { published = value; });
  await assert.rejects(held, /native_ocr_timeout/);
  finish(header);
  await new Promise(setImmediate);
  assert.equal(published, undefined, "a late native result cannot update the caller after its timeout");
  assert.equal(calls, 2, "native OCR is never automatically retried");
  implementation = async () => { throw new Error("native unavailable"); };
  await assert.rejects(localStatementAI.recognizeImage({ image: "local-image" }), /native unavailable/);
  console.log("Native OCR: bounded wait, late-result isolation, successful reads and original failures passed");
} finally {
  globalThis.setTimeout = realSetTimeout;
  delete globalThis.sakuOcrFixture;
}
