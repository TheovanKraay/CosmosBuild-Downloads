const storageKey = "cosmosbuild.installation.v1";
const regionNames = { uksouth: "UK South", eastus: "East US", westeurope: "West Europe" };
let release, pricing, template, pending, portalUrl, preparing = false, portalFallback = false;
const element = id => document.querySelector(`#${id}`);
const status = message => { element("release-status").textContent = message; };
const hex = bytes => Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, "0")).join("");
const digest = async text => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
const base64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const unbase64url = text => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), char => char.charCodeAt(0));
const field = bytes => {
  const result = new Uint8Array(bytes.length + 4);
  new DataView(result.buffer).setUint32(0, bytes.length);
  result.set(bytes, 4);
  return result;
};
const concatenate = arrays => {
  const result = new Uint8Array(arrays.reduce((sum, bytes) => sum + bytes.length, 0));
  let offset = 0;
  for (const bytes of arrays) { result.set(bytes, offset); offset += bytes.length; }
  return result;
};

async function fetchJson(url) {
  const response = await fetch(url, { cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Installation details are unavailable (${response.status}). Please try again later.`);
  const text = await response.text();
  return { text, data: JSON.parse(text) };
}

function renderCosts() {
  const prices = pricing.regions[element("region").value];
  const totals = { base: 0, usage: 0 };
  element("cost-rows").replaceChildren();
  for (const row of prices.rows) {
    const cost = row.quantity * row.rate;
    totals[row.kind] += cost;
    const tr = document.createElement("tr"), name = document.createElement("td"), amount = document.createElement("td");
    name.textContent = row.description;
    amount.textContent = `$${cost.toFixed(2)}`;
    tr.append(name, amount);
    element("cost-rows").append(tr);
  }
  element("estimate").textContent = `From US$${totals.base.toFixed(2)}/month`;
  element("usage-estimate").textContent = `About US$${(totals.base + totals.usage).toFixed(2)} with example usage. Not a cap; taxes, Copilot and published apps cost extra.`;
  element("price-date").textContent = `Azure retail prices checked ${pricing.retrievedAt.slice(0, 10)}. Region: ${prices.label}.`;
}

function refreshActions() {
  element("prepare-install").disabled = preparing || !release || Boolean(pending && pending.tag !== release.tag);
  element("prepare-install").hidden = portalFallback;
  element("prepare-install").textContent = preparing ? "Opening Azure..." : pending ? "Continue Azure setup" : "Deploy to Azure";
  element("region").disabled = preparing || !release || Boolean(pending);
  element("restore-backup").disabled = preparing;
  element("forget-setup").disabled = preparing;
  element("save-backup").disabled = !pending;
  element("portal-launch").hidden = !portalUrl || !portalFallback;
  element("finish-setup").hidden = !pending;
}

async function validateSetup(value) {
  if (!value || value.schema !== 1 || !/^[a-f0-9]{64}$/.test(value.token) ||
      !Object.hasOwn(regionNames, value.region) || !/^v[0-9A-Za-z._-]+$/.test(value.tag) ||
      !/^ssh-rsa [A-Za-z0-9+/]+={0,2}$/.test(value.sshPublicKey) ||
      value.sshPublicKey.length > 700 || typeof value.sshPrivateKey !== "string" ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(value.sshPrivateKey) ||
      value.hash !== await digest(value.token))
    throw new Error("The private setup backup is invalid. No settings were changed.");
  try {
    const key = await crypto.subtle.importKey("pkcs8", unbase64url(value.sshPrivateKey),
      { name: "RSA-PSS", hash: "SHA-256" }, true, ["sign"]);
    if (key.algorithm.modulusLength !== 2048 || await publicSshKey(key) !== value.sshPublicKey)
      throw new Error("Recovery key mismatch.");
  } catch {
    throw new Error("The private setup backup has an invalid or mismatched recovery key. No settings were changed.");
  }
  return value;
}

function renderSetup() {
  element("prepared").hidden = false;
  element("region").value = pending.region;
  element("region").disabled = true;
  const origin = `https://cb-${pending.hash.slice(0, 20)}-identity.${pending.region}.cloudapp.azure.com`;
  element("finish-setup").href = `${origin}/enroll#${pending.token}`;
  if (pricing) renderCosts();
  refreshActions();
}

async function publicSshKey(key) {
  const jwk = await crypto.subtle.exportKey("jwk", key);
  let modulus = unbase64url(jwk.n);
  if (modulus[0] & 128) modulus = concatenate([new Uint8Array([0]), modulus]);
  return `ssh-rsa ${base64(concatenate([
    field(new TextEncoder().encode("ssh-rsa")), field(unbase64url(jwk.e)), field(modulus),
  ]))}`;
}

async function createSetup(region) {
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const keys = await crypto.subtle.generateKey({
    name: "RSA-PSS", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256",
  }, true, ["sign", "verify"]);
  const sshPublicKey = await publicSshKey(keys.publicKey);
  return {
    schema: 1, tag: release.tag, region, token, hash: await digest(token), sshPublicKey,
    sshPrivateKey: base64(await crypto.subtle.exportKey("pkcs8", keys.privateKey)),
    createdAt: new Date().toISOString(),
  };
}

async function prepare() {
  if (preparing || !release) return;
  preparing = true;
  refreshActions();
  portalUrl = undefined;
  portalFallback = false;
  let portalWindow;
  try {
    portalWindow = window.open("about:blank", "_blank");
    if (portalWindow) {
      portalWindow.opener = null;
      portalWindow.document.title = "Opening Azure";
      portalWindow.document.body.textContent = "Preparing your Azure deployment...";
    }
    status("Opening Azure...");
    if (!pending) {
      const value = await createSetup(element("region").value);
      localStorage.setItem(storageKey, JSON.stringify(value));
      pending = value;
      renderSetup();
    }
    if (pending.tag !== release.tag) throw new Error("This saved setup is from an older release. Use Finish setup for that workspace, or save its backup before starting another.");
    const query = new URLSearchParams({
      hash: pending.hash, region: pending.region,
      key: btoa(pending.sshPublicKey).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
    });
    const base = `${release.handoffOrigin}/api/releases/${release.tag}`;
    const templateUrl = `${base}/template?${query}`, formUrl = `${base}/form?${query}`;
    const personalized = (await fetchJson(templateUrl)).data;
    const expected = structuredClone(template);
    for (const [name, value] of Object.entries({
      ownerSetupHash: pending.hash, sshPublicKey: pending.sshPublicKey, location: pending.region, name: "cosmosbuild",
    })) {
      expected.parameters[name].defaultValue = value;
      expected.parameters[name].allowedValues = [value];
    }
    if (JSON.stringify(personalized) !== JSON.stringify(expected))
      throw new Error("The personalized template did not match the verified release. Azure deployment is blocked.");
    portalUrl = `https://portal.azure.com/#blade/Microsoft_Azure_CreateUIDef/CustomDeploymentBlade/uri/${encodeURIComponent(templateUrl)}/uiFormDefinitionUri/${encodeURIComponent(formUrl)}`;
    element("portal-launch").href = portalUrl;
    if (portalWindow && !portalWindow.closed) {
      portalWindow.location.replace(portalUrl);
      status("Setup details saved. Continue in the Azure tab; deployment status is not checked here.");
    } else {
      portalFallback = true;
      status("Your browser blocked the new tab. Select Open Azure to continue.");
    }
  } catch (error) {
    portalWindow?.close();
    status(`${error.message} Your existing private setup key, if any, has been kept in this browser.`);
  } finally { preparing = false; refreshActions(); }
}

async function initializeSetup() {
  element("prepare-install").addEventListener("click", prepare);
  element("save-backup").addEventListener("click", () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(pending, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url; link.download = `cosmosbuild-private-setup-${pending.hash.slice(0, 12)}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    status("Recovery backup downloaded. Keep it private.");
  });
  element("restore-backup").addEventListener("change", async event => {
    try {
      if (pending) throw new Error("A setup is already saved here. Back it up before using Forget saved setup.");
      const file = event.target.files[0];
      if (!file || file.size > 16384) throw new Error("Choose a valid private setup backup smaller than 16 KB.");
      const value = await validateSetup(JSON.parse(await file.text()));
      localStorage.setItem(storageKey, JSON.stringify(value));
      pending = value;
      renderSetup();
      status("Private backup restored locally. Use Finish setup only after Azure reports successful deployment.");
    } catch (error) { status(error.message); }
  });
  element("forget-setup").addEventListener("click", () => {
    if (!confirm("Forget the setup key saved in this browser? Keep its private backup until account setup is finished. This does not delete Azure resources or stop charges.")) return;
    localStorage.removeItem(storageKey);
    location.reload();
  });
  const saved = localStorage.getItem(storageKey);
  if (saved) {
    pending = await validateSetup(JSON.parse(saved));
    renderSetup();
    status("Setup details saved. Deployment status has not been checked. Continue in Azure, or use Finish setup after success. Do not deploy twice.");
  }
  refreshActions();
}

async function loadRelease() {
  await initializeSetup();
  const { data } = await fetchJson("azure-release.json");
  const base = `https://github.com/TheovanKraay/CosmosBuild-Downloads/releases/download/${data.tag}`;
  const broker = new URL(data.handoffOrigin);
  if (data.schema !== 2 || !/^v[0-9A-Za-z._-]+$/.test(data.tag) ||
      data.templateUrl !== `${base}/azuredeploy.json` || data.emulatorTermsUrl !== `${base}/emulator-terms.txt` ||
      !/^[a-f0-9]{64}$/.test(data.templateSha256) || !/^[a-f0-9]{64}$/.test(data.pricingSha256) ||
      broker.origin !== data.handoffOrigin || broker.protocol !== "https:" || broker.port ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)?\.azurewebsites\.net$/.test(broker.hostname))
    throw new Error("Release details failed validation. Installation is unavailable.");
  const [prices, compiled] = await Promise.all([
    fetchJson("azure-pricing.json"), fetchJson(`assets/azure/${data.tag}/azuredeploy.json`),
  ]);
  if (await digest(prices.text) !== data.pricingSha256 || await digest(compiled.text) !== data.templateSha256)
    throw new Error("Release checksums failed. Installation is unavailable.");
  const age = Date.now() - Date.parse(prices.data.retrievedAt);
  if (prices.data.schema !== 1 || prices.data.currency !== "USD" || !Number.isFinite(age) || age < -86400000 || age > 30 * 86400000 ||
      Object.keys(regionNames).some(region => !prices.data.regions?.[region]?.rows?.length ||
        prices.data.regions[region].rows.some(row => !Number.isFinite(row.rate) || row.rate <= 0 ||
          !Number.isFinite(row.quantity) || row.quantity <= 0 || !["base", "usage"].includes(row.kind))))
    throw new Error("Current, verified regional prices are unavailable. Installation is disabled until prices are refreshed.");
  release = data; pricing = prices.data; template = compiled.data;
  element("emulator-terms").href = release.emulatorTermsUrl;
  element("release-notes").href = `https://github.com/TheovanKraay/CosmosBuild-Downloads/releases/tag/${release.tag}`;
  element("release-notes").hidden = false;
  element("region").disabled = Boolean(pending);
  renderCosts();
  element("region").addEventListener("change", renderCosts);
  if (!pending) status("");
  refreshActions();
}
loadRelease().catch(error => {
  release = undefined;
  status(error.message);
  element("prepare-install").disabled = true;
});
