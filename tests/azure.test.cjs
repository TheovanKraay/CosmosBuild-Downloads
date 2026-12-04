const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");
const { webcrypto, createHash } = require("node:crypto");

const script = readFileSync(join(__dirname, "..", "azure.js"), "utf8");
const sha = text => createHash("sha256").update(text).digest("hex");
const storageKey = "cosmosbuild.installation.v1";
const base = "https://github.com/TheovanKraay/CosmosBuild-Downloads/releases/download/vtest";
const template = { parameters: Object.fromEntries(
  ["ownerSetupHash", "sshPublicKey", "location", "name"].map(name => [name, { type: "string" }])
), resources: [{ immutable: true }] };
const prices = {
  schema: 1, currency: "USD", retrievedAt: new Date().toISOString(),
  regions: Object.fromEntries(["uksouth", "eastus", "westeurope"].map(region => [region, {
    label: region, rows: [
      { description: "VM", rate: 0.2, quantity: 730, kind: "base" },
      { description: "Usage", rate: 0.1, quantity: 10, kind: "usage" },
    ],
  }])),
};
const release = {
  schema: 2, tag: "vtest", handoffOrigin: "https://cosmosbuild-install.azurewebsites.net",
  templateUrl: `${base}/azuredeploy.json`, emulatorTermsUrl: `${base}/emulator-terms.txt`,
  templateSha256: sha(JSON.stringify(template)), pricingSha256: sha(JSON.stringify(prices)),
};

async function load({ metadata = release, pricing = prices, saved, offline = false, tampered = false, hold, popupBlocked = false, storageFails = false } = {}) {
  const elements = new Map(), storage = new Map(saved ? [[storageKey, saved]] : []), requests = [], tabs = [];
  const makeElement = () => ({
    disabled: true, hidden: true, value: "", checked: false, textContent: "", children: [],
    addEventListener(name, callback) { this[name] = callback; },
    replaceChildren() { this.children = []; },
    append(...children) { this.children.push(...children); },
  });
  const element = id => {
    if (!elements.has(id)) elements.set(id, makeElement());
    return elements.get(id);
  };
  element("region").value = "uksouth";
  const context = {
    crypto: webcrypto, TextEncoder, Uint8Array, DataView, URL, URLSearchParams, AbortSignal,
    structuredClone, btoa, atob, Blob, setTimeout, confirm: () => true,
    location: { reload() {} },
    window: { open() {
      if (popupBlocked) return null;
      const tab = {
        closed: false, document: { body: {} },
        location: { replace(url) { this.href = url; } },
        close() { this.closed = true; },
      };
      tabs.push(tab);
      return tab;
    } },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => {
        if (storageFails) throw new Error("Browser storage unavailable");
        storage.set(key, value);
      },
      removeItem: key => storage.delete(key),
    },
    document: {
      querySelector: selector => element(selector.slice(1)),
      createElement: makeElement,
    },
    fetch: async url => {
      requests.push(String(url));
      if (offline) return { ok: false, status: 503 };
      let data;
      if (url === "azure-release.json") data = metadata;
      else if (url === "azure-pricing.json") data = pricing;
      else if (url === "assets/azure/vtest/azuredeploy.json") data = template;
      else {
        if (hold) await hold;
        const query = new URL(url).searchParams;
        data = structuredClone(template);
        for (const [name, value] of Object.entries({
          ownerSetupHash: query.get("hash"), sshPublicKey: Buffer.from(query.get("key"), "base64url").toString(),
          location: query.get("region"), name: "cosmosbuild",
        })) Object.assign(data.parameters[name], { defaultValue: value, allowedValues: [value] });
        if (tampered) data.resources = [{ unexpected: true }];
      }
      return { ok: true, text: async () => JSON.stringify(data) };
    },
  };
  await runInNewContext(script, context);
  return { element, storage, requests, tabs };
}

test("one Deploy click opens Azure without a download and preserves the private Finish setup key", async () => {
  const page = await load();
  assert.match(page.element("estimate").textContent, /146\.00/);
  assert.match(page.element("usage-estimate").textContent, /147\.00/);
  assert.equal(page.element("prepare-install").disabled, false);
  assert.equal(page.element("prepare-install").textContent, "Deploy to Azure");
  assert.equal(page.element("finish-setup").hidden, true);
  await page.element("prepare-install").click();
  const saved = JSON.parse(page.storage.get(storageKey));
  assert.equal(saved.hash, sha(saved.token));
  assert.equal(page.element("portal-launch").hidden, true);
  assert.equal(page.tabs.length, 1);
  assert.equal(page.tabs[0].opener, null);
  const portal = page.tabs[0].location.href;
  assert.match(portal, /^https:\/\/portal\.azure\.com\/#blade\/Microsoft_Azure_CreateUIDef\/CustomDeploymentBlade\//);
  assert.ok(portal.includes(encodeURIComponent(saved.hash)));
  assert.ok(!portal.includes(saved.token));
  assert.ok(!page.requests.join("\n").includes(saved.token));
  assert.ok(!page.requests.join("\n").includes(saved.sshPrivateKey));
  assert.equal(page.element("finish-setup").href,
    `https://cb-${saved.hash.slice(0, 20)}-identity.uksouth.cloudapp.azure.com/enroll#${saved.token}`);
  assert.equal(page.element("finish-setup").hidden, false);
  assert.equal(page.element("prepare-install").textContent, "Continue Azure setup");
  await page.element("prepare-install").click();
  assert.equal(JSON.parse(page.storage.get(storageKey)).token, saved.token);
});

test("metadata, prices and personalized resources must match the pinned release", async () => {
  const stale = { ...prices, retrievedAt: "2000-01-01T00:00:00.000Z" };
  for (const options of [
    { offline: true },
    { metadata: { ...release, templateUrl: "https://other.example/template" } },
    { metadata: { ...release, handoffOrigin: "https://other.example" } },
    { metadata: { ...release, templateSha256: "0".repeat(64) } },
    { pricing: stale, metadata: { ...release, pricingSha256: sha(JSON.stringify(stale)) } },
  ]) {
    const page = await load(options);
    assert.equal(page.element("prepare-install").disabled, true);
    assert.equal(page.element("portal-launch").hidden, true);
    assert.match(page.element("release-status").textContent, /unavailable|failed|disabled/i);
  }
  const page = await load({ tampered: true });
  await page.element("prepare-install").click();
  assert.equal(page.element("portal-launch").hidden, true);
  assert.match(page.element("release-status").textContent, /did not match/);
  assert.ok(page.storage.has(storageKey));
  assert.equal(page.tabs[0].closed, true);
  assert.equal(page.tabs[0].location.href, undefined);
});

test("saved setup remains recoverable offline and private backups can be restored locally", async () => {
  const original = await load();
  await original.element("prepare-install").click();
  const saved = original.storage.get(storageKey);
  const resumed = await load({ saved, offline: true });
  assert.equal(resumed.element("finish-setup").href, original.element("finish-setup").href);
  assert.equal(resumed.element("finish-setup").hidden, false);
  const restored = await load();
  await restored.element("restore-backup").change({
    target: { files: [{ size: saved.length, text: async () => saved }] },
  });
  assert.equal(restored.storage.get(storageKey), saved);
  assert.equal(restored.element("finish-setup").href, original.element("finish-setup").href);
  const corrupt = JSON.parse(saved);
  corrupt.sshPrivateKey = "AAAA";
  const rejected = await load();
  await rejected.element("restore-backup").change({
    target: { files: [{ size: 4000, text: async () => JSON.stringify(corrupt) }] },
  });
  assert.equal(rejected.storage.has(storageKey), false);
  assert.match(rejected.element("release-status").textContent, /invalid.*recovery key/);
});

test("saved details offer continuation without claiming deployment and reset only installer state", async () => {
  const original = await load();
  await original.element("prepare-install").click();
  const resumed = await load({ saved: original.storage.get(storageKey) });
  assert.equal(resumed.element("prepare-install").textContent, "Continue Azure setup");
  assert.match(resumed.element("release-status").textContent, /Deployment status has not been checked/);
  assert.match(resumed.element("release-status").textContent, /Do not deploy twice/);
  assert.equal(resumed.tabs.length, 0);
  resumed.storage.set("unrelated-preference", "keep");
  resumed.element("forget-setup").click();
  assert.equal(resumed.storage.has(storageKey), false);
  assert.equal(resumed.storage.get("unrelated-preference"), "keep");
  const fresh = await load({ saved: resumed.storage.get(storageKey) });
  assert.equal(fresh.element("prepare-install").textContent, "Deploy to Azure");
  assert.equal(fresh.element("finish-setup").hidden, true);
});

test("a corrupt saved setup does not disable the explicit forget and recovery controls", async () => {
  const page = await load({ saved: "{broken" });
  assert.equal(typeof page.element("forget-setup").click, "function");
  assert.equal(typeof page.element("restore-backup").change, "function");
  page.element("forget-setup").click();
  assert.equal(page.storage.has(storageKey), false);
});

test("repeated clicks during preparation cannot start a second setup or tab", async () => {
  let releaseRequest;
  const hold = new Promise(resolve => { releaseRequest = resolve; });
  const page = await load({ hold });
  const preparation = page.element("prepare-install").click();
  assert.equal(page.element("prepare-install").disabled, true);
  assert.equal(page.element("region").disabled, true);
  assert.equal(page.element("restore-backup").disabled, true);
  await page.element("prepare-install").click();
  releaseRequest();
  await preparation;
  assert.equal(page.requests.filter(url => url.includes("/api/releases/")).length, 1);
  assert.equal(page.tabs.length, 1);
});

test("blocked popups offer a verified link instead of requiring a download or losing setup", async () => {
  const page = await load({ popupBlocked: true });
  await page.element("prepare-install").click();
  assert.equal(page.element("portal-launch").hidden, false);
  assert.match(page.element("portal-launch").href, /^https:\/\/portal\.azure\.com\//);
  assert.equal(page.element("prepare-install").hidden, true);
  assert.match(page.element("release-status").textContent, /blocked.*Open Azure/);
  assert.ok(page.storage.has(storageKey));
});

test("unavailable browser storage blocks Azure navigation rather than losing the owner key", async () => {
  const page = await load({ storageFails: true });
  await page.element("prepare-install").click();
  assert.equal(page.storage.has(storageKey), false);
  assert.equal(page.tabs[0].location.href, undefined);
  assert.equal(page.tabs[0].closed, true);
  assert.equal(page.element("portal-launch").hidden, true);
  assert.match(page.element("release-status").textContent, /storage unavailable/);
});
