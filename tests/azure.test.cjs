const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

const script = readFileSync(join(__dirname, "..", "azure.js"), "utf8");
const base = "https://github.com/TheovanKraay/CosmosBuild-Downloads/releases/download/vtest";
const release = {
  schema: 1, tag: "vtest", installerUrl: `${base}/install-hosted.py`,
  installerSha256: "a".repeat(64), templateUrl: `${base}/azuredeploy.json`,
  emulatorTermsUrl: `${base}/emulator-terms.txt`,
  command: "untrusted command must not be used",
};

async function load(data, { available = true, clipboardFails = false } = {}) {
  const elements = new Map();
  let copied;
  const context = {
    fetch: async () => ({ ok: available, json: async () => data }),
    document: { querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, {
        disabled: true, hidden: true, value: "",
        addEventListener(name, callback) { this[name] = callback; },
        select() { this.selected = true; },
      });
      return elements.get(selector);
    } },
    navigator: { clipboard: { async writeText(value) {
      if (clipboardFails) throw new Error("Permission denied");
      copied = value;
    } } },
  };
  await runInNewContext(script, context);
  return { elements, copied: () => copied };
}

test("only pinned official assets become a copyable installer command", async () => {
  const page = await load(release);
  const command = page.elements.get("#install-command").value;
  assert.ok(command.includes(release.installerUrl));
  assert.ok(command.includes(release.installerSha256));
  assert.ok(command.includes("sha256sum --check && python3"));
  assert.ok(!command.includes(release.command));
  await page.elements.get("#copy-command").click();
  assert.equal(page.copied(), command);
  assert.equal(page.elements.get("#emulator-terms").href, release.emulatorTermsUrl);
  assert.equal(page.elements.get("#emulator-terms").hidden, false);
});

test("unavailable or tampered metadata never enables installation", async () => {
  for (const [data, options] of [
    [release, { available: false }],
    [{ ...release, tag: "v'; echo injected" }],
    [{ ...release, installerUrl: "https://other.example/install-hosted.py" }],
    [{ ...release, templateUrl: "https://other.example/azuredeploy.json" }],
    [{ ...release, emulatorTermsUrl: "https://other.example/terms.txt" }],
    [{ ...release, installerSha256: "invalid" }],
  ]) {
    const page = await load(data, options);
    assert.ok(!page.elements.has("#copy-command"));
    assert.ok(!page.elements.has("#portal-template"));
    assert.match(page.elements.get("#release-status").textContent, /unavailable|failed validation/);
  }
});

test("denied clipboard access offers manual copying instead of claiming success", async () => {
  const page = await load(release, { clipboardFails: true });
  await page.elements.get("#copy-command").click();
  assert.equal(page.copied(), undefined);
  assert.equal(page.elements.get("#install-command").selected, true);
  assert.match(page.elements.get("#release-status").textContent, /copy it manually/);
});
