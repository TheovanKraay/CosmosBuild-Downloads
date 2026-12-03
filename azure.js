async function loadRelease() {
  const response = await fetch("azure-release.json", { cache: "no-store" });
  if (!response.ok) throw new Error("Release details are unavailable. Please try again later.");
  const release = await response.json();
  const base = "https://github.com/TheovanKraay/CosmosBuild-Downloads/releases/download/";
  if (release.schema !== 1 || !/^v[0-9A-Za-z._-]+$/.test(release.tag) ||
      release.installerUrl !== `${base}${release.tag}/install-hosted.py` ||
      release.templateUrl !== `${base}${release.tag}/azuredeploy.json` ||
      release.emulatorTermsUrl !== `${base}${release.tag}/emulator-terms.txt` ||
      !/^[a-f0-9]{64}$/.test(release.installerSha256))
    throw new Error("Release details failed validation. Installation is unavailable.");
  const command = `curl --fail --location '${release.installerUrl}' -o cosmosbuild-install.py && printf '%s  %s\\n' '${release.installerSha256}' cosmosbuild-install.py | sha256sum --check && python3 cosmosbuild-install.py`;
  document.querySelector("#install-command").value = command;
  document.querySelector("#release-status").textContent = `Version ${release.tag}. Review the costs above before deploying.`;
  const copy = document.querySelector("#copy-command");
  copy.disabled = false;
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(command);
      document.querySelector("#release-status").textContent = "Copied. Paste into Azure Cloud Shell (Bash).";
    } catch {
      document.querySelector("#install-command").select();
      document.querySelector("#release-status").textContent = "Clipboard access was unavailable. The command is selected; copy it manually.";
    }
  });
  const notes = document.querySelector("#release-notes");
  notes.href = `https://github.com/TheovanKraay/CosmosBuild-Downloads/releases/tag/${release.tag}`;
  notes.hidden = false;
  const terms = document.querySelector("#emulator-terms");
  terms.href = release.emulatorTermsUrl;
  terms.hidden = false;
}
loadRelease().catch(error => {
  document.querySelector("#release-status").textContent = error.message;
});
