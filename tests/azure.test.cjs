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

async function load({ metadata = release, pricing = prices, saved, offline = false, tampered = false, hold } = {}) {
  const elements = new Map(), storage = new Map(saved ? [[storageKey, saved]] : []), requests = [];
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
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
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
  const accept = () => {
    element("accept-cost").checked = element("accept-terms").checked = true;
    element("accept-cost").change();
  };
  return { element, storage, requests, accept };
}

test("consented zero-paste deployment sends only public settings and binds Finish setup to the private key", async () => {
  const page = await load();
  assert.match(page.element("estimate").textContent, /146\.00.*147\.00/);
  assert.equal(page.element("prepare-install").disabled, true);
  page.accept();
  await page.element("prepare-install").click();
  const saved = JSON.parse(page.storage.get(storageKey));
  assert.equal(saved.hash, sha(saved.token));
  assert.equal(page.element("portal-launch").hidden, true);
  page.element("saved-backup").checked = true;
  page.element("saved-backup").change();
  assert.equal(page.element("portal-launch").hidden, false);
  const portal = page.element("portal-launch").href;
  assert.match(portal, /^https:\/\/portal\.azure\.com\/#blade\/Microsoft_Azure_CreateUIDef\/CustomDeploymentBlade\//);
  assert.ok(portal.includes(encodeURIComponent(saved.hash)));
  assert.ok(!portal.includes(saved.token));
  assert.ok(!page.requests.join("\n").includes(saved.token));
  assert.ok(!page.requests.join("\n").includes(saved.sshPrivateKey));
  assert.equal(page.element("finish-setup").hidden, true);
  page.element("deployment-complete").checked = true;
  page.element("deployment-complete").change();
  assert.equal(page.element("finish-setup").href,
    `https://cb-${saved.hash.slice(0, 20)}-identity.uksouth.cloudapp.azure.com/enroll#${saved.token}`);
  assert.equal(page.element("finish-setup").hidden, false);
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
    page.accept();
    assert.equal(page.element("prepare-install").disabled, true);
    assert.equal(page.element("portal-launch").hidden, true);
    assert.match(page.element("release-status").textContent, /unavailable|failed|disabled/i);
  }
  const page = await load({ tampered: true });
  page.accept();
  await page.element("prepare-install").click();
  assert.equal(page.element("portal-launch").hidden, true);
  assert.match(page.element("release-status").textContent, /did not match/);
  assert.ok(page.storage.has(storageKey));
});

test("saved setup remains recoverable offline and private backups can be restored locally", async () => {
  const original = await load();
  original.accept();
  await original.element("prepare-install").click();
  const saved = original.storage.get(storageKey);
  const resumed = await load({ saved, offline: true });
  assert.equal(resumed.element("finish-setup").href, original.element("finish-setup").href);
  resumed.element("deployment-complete").checked = true;
  resumed.element("deployment-complete").change();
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

test("a corrupt saved setup does not disable the explicit forget and recovery controls", async () => {
  const page = await load({ saved: "{broken" });
  assert.equal(typeof page.element("forget-setup").click, "function");
  assert.equal(typeof page.element("restore-backup").change, "function");
  page.element("forget-setup").click();
  assert.equal(page.storage.has(storageKey), false);
});

test("changing acknowledgements during preparation cannot start a second setup", async () => {
  let releaseRequest;
  const hold = new Promise(resolve => { releaseRequest = resolve; });
  const page = await load({ hold });
  page.accept();
  const preparation = page.element("prepare-install").click();
  page.element("accept-cost").change();
  assert.equal(page.element("prepare-install").disabled, true);
  assert.equal(page.element("region").disabled, true);
  assert.equal(page.element("restore-backup").disabled, true);
  await page.element("prepare-install").click();
  releaseRequest();
  await preparation;
  assert.equal(page.requests.filter(url => url.includes("/api/releases/")).length, 1);
});
