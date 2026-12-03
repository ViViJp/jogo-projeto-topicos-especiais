const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const workflows = path.join(__dirname, "..", ".github", "workflows");
const game = fs.readFileSync(path.join(workflows, "build-game.yaml"), "utf8");
const server = fs.readFileSync(path.join(workflows, "build-server.yaml"), "utf8");
assert.match(game, /image_name="ghcr\.io\/\$\{GITHUB_REPOSITORY,,\}:latest"/);
assert.match(server, /image_name="\$\{REGISTRY\}\/\$\{GITHUB_REPOSITORY,,\}\/server"/);
assert.doesNotMatch(game, /ghcr\.io\/\$\{\{\s*github\.repository\s*\}\}/);
assert.doesNotMatch(server, /IMAGE_NAME:\s*\$\{\{\s*github\.repository\s*\}\}/);

const normalized = spawnSync("bash", ["-c", "printf '%s' \"${GITHUB_REPOSITORY,,}\""], {
  env: { ...process.env, GITHUB_REPOSITORY: "ViViJp/jogo-projeto-topicos-especiais" },
  encoding: "utf8",
});
assert.equal(normalized.status, 0, normalized.stderr);
assert.equal(normalized.stdout, "vivijp/jogo-projeto-topicos-especiais");
console.log("Docker workflows: tags GHCR minúsculas OK");
