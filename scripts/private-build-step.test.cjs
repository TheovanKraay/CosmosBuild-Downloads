const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, mkdir, readFile, rm } = require("node:fs/promises");
const { spawnSync } = require("node:child_process");
const { join } = require("node:path");
const { tmpdir } = require("node:os");

for (const [scenario, api, control, draft, expected] of [
  ["anonymous API confirms isolation", 404, 200, 404, 0],
  ["API refusal requires independent website isolation", 403, 200, 404, 0],
  ["unreachable public control fails closed", 403, 403, 404, 1],
  ["publicly accessible draft fails closed", 403, 200, 200, 1],
  ["API disclosure is never overridden", 200, 200, 404, 1],
  ["unexpected API error fails closed", 500, 200, 404, 1],
]) {
  test(`anonymous draft gate: ${scenario}`, async () => {
    const workflow = (await readFile(join(__dirname, "..", ".github", "workflows", "mac-candidate.yml"), "utf8"))
      .replaceAll("\r\n", "\n");
    const gate = workflow.match(/^ {10}status="\$\(curl[\s\S]*?^ {10}echo "Draft storage is inaccessible anonymously\."$/m);
    assert.ok(gate, "The workflow's actual anonymous isolation gate must be tested.");
    const bash = process.platform === "win32"
      ? join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "bash";
    const result = spawnSync(bash, ["--noprofile", "--norc", "-c", `
      set -euo pipefail
      curl() {
        case "\${!#}" in
          *api.github.com*) printf '%s' "$API_STATUS" ;;
          */fixture-draft) printf '%s' "$DRAFT_STATUS" ;;
          *) printf '%s' "$CONTROL_STATUS" ;;
        esac
      }
      ${gate[0]}
    `], {
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
      env: {
        ...process.env,
        GH_REPO: "fixture/downloads",
        STAGING_TAG: "fixture-draft",
        COSMOSBUILD_RELEASE_TAG: "fixture-public",
        API_STATUS: String(api),
        CONTROL_STATUS: String(control),
        DRAFT_STATUS: String(draft),
      },
    });
    assert.equal(result.status, expected, result.stdout + result.stderr);
    if (expected !== 0) assert.match(result.stdout, /source builds are blocked/);
  });
}

for (const [scenario, commandStatus, draft, quiet = false, uploadStatus = 0] of [
  ["success", 0, "true"],
  ["failure", 42, "true"],
  ["published-staging", 0, "false"],
  ["empty-success", 0, "true", true],
  ["empty-failure", 42, "true", true],
  ["upload-failure-after-command-failure", 42, "true", false, 57],
]) {
  test(`private build logs and exit status: ${scenario}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "cosmosbuild-private-log-"));
    try {
      await mkdir(join(root, "source"));
      const uploaded = join(root, "uploaded.log");
      const bash =
        process.platform === "win32"
          ? join(process.env.ProgramFiles, "Git", "bin", "bash.exe")
          : "bash";
      const result = spawnSync(
        bash,
        [
          "--noprofile",
          "--norc",
          "-c",
          `gh() {
            case "$1 $2" in
              "release view") printf '%s\\n' "$DRAFT_STATE" ;;
              "release upload") if [ "$UPLOAD_STATUS" -ne 0 ]; then return "$UPLOAD_STATUS"; fi; test -s "$4" && cp "$4" "$UPLOAD_DEST" ;;
              *) return 1 ;;
            esac
          }
          export -f gh
          bash "$HELPER" unit-test bash -c 'if [ "$CASE_QUIET" != true ]; then echo "private-source-sentinel $GH_TOKEN"; echo "private-error-sentinel $GITHUB_TOKEN" >&2; fi; exit "$CASE_STATUS"'`,
        ],
        {
          encoding: "utf8",
          timeout: 15_000,
          windowsHide: true,
          env: {
            ...process.env,
            GH_REPO: "fixture/downloads",
            GH_TOKEN: "fake-gh-secret",
            GITHUB_TOKEN: "fake-github-secret",
            STAGING_TAG: "fixture-draft",
            RUNNER_TEMP: root,
            GITHUB_WORKSPACE: root,
            HELPER: join(__dirname, "private-build-step.sh"),
            UPLOAD_DEST: uploaded,
            DRAFT_STATE: draft,
            CASE_STATUS: String(commandStatus),
            CASE_QUIET: String(quiet),
            UPLOAD_STATUS: String(uploadStatus),
          },
        },
      );
      assert.equal(result.status, draft === "true" ? commandStatus : 1, result.stderr);
      assert.doesNotMatch(result.stdout + result.stderr, /private-source-sentinel|private-error-sentinel|fake-gh-secret|fake-github-secret/);
      if (draft === "true" && uploadStatus === 0) {
        const log = await readFile(uploaded, "utf8");
        assert.ok(log.includes(`Build command exit status: ${commandStatus}\n`));
        if (!quiet) {
          assert.match(log, /private-source-sentinel \[REDACTED\]/);
          assert.match(log, /private-error-sentinel \[REDACTED\]/);
        }
        assert.doesNotMatch(log, /fake-gh-secret|fake-github-secret/);
      } else {
        await assert.rejects(readFile(uploaded), { code: "ENOENT" });
        assert.match(result.stdout, uploadStatus
          ? /Private log upload failed/
          : /Private draft staging is required/);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
