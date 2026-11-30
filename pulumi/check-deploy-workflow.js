// Confere o workflow de deploy sem AWS: o preview falho precisa derrubar o job,
// e o apply só pode rodar depois de um preview que passou.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const script = path.join(__dirname, "preview.sh");
const workflow = fs.readFileSync(path.join(root, ".github/workflows/isn-deploy.yaml"), "utf8");

function fakePulumi(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-pulumi-"));
  fs.writeFileSync(path.join(dir, "pulumi"), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  return dir;
}

function runPreview(fakeBody) {
  const bin = fakePulumi(fakeBody);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "preview-out-"));
  const result = spawnSync("bash", [script, out], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    encoding: "utf8",
  });
  return { ...result, out };
}

const steps = '{"steps":[{"op":"same","urn":"urn:a"},{"op":"update","urn":"urn:b"},{"op":"create","urn":"urn:c"}]}';

// 1. Pulumi falha depois de escrever saída parcial: o script precisa falhar.
const failed = runPreview(`echo '${steps}'\nexit 1`);
assert.notEqual(failed.status, 0, "falha do pulumi preview não pode virar sucesso");

// 2. Pulumi falha sem escrever nada.
const crashed = runPreview("echo 'error: stack not found' >&2\nexit 255");
assert.notEqual(crashed.status, 0, "pulumi preview sem saída tem de falhar");

// 3. Pulumi termina bem, mas a saída não é um plano.
const garbage = runPreview("echo 'not json'\nexit 0");
assert.notEqual(garbage.status, 0, "saída que não é JSON tem de falhar");
const noSteps = runPreview("echo '{}'\nexit 0");
assert.notEqual(noSteps.status, 0, "JSON sem steps tem de falhar");

// 4. Caminho feliz: lista só o que muda e grava um digest estável.
const good = runPreview(`echo '${steps}'`);
assert.equal(good.status, 0, good.stderr);
const lines = fs.readFileSync(path.join(good.out, "steps.txt"), "utf8").trim().split("\n");
assert.deepEqual(lines, ["create urn:c", "update urn:b"]);
const digest = fs.readFileSync(path.join(good.out, "digest.txt"), "utf8").trim();
assert.match(digest, /^[0-9a-f]{64}$/);

const again = runPreview(`echo '{"steps":[{"op":"create","urn":"urn:c"},{"op":"update","urn":"urn:b"}]}'`);
assert.equal(fs.readFileSync(path.join(again.out, "digest.txt"), "utf8").trim(), digest, "ordem e passos 'same' não mudam o digest");

const drift = runPreview(`echo '{"steps":[{"op":"create","urn":"urn:c"},{"op":"delete","urn":"urn:b"}]}'`);
assert.notEqual(fs.readFileSync(path.join(drift.out, "digest.txt"), "utf8").trim(), digest, "plano diferente muda o digest");

// 5. Estrutura do workflow.
assert.match(workflow, /defaults:\s*\n\s*run:\s*\n\s*shell: bash/, "todo passo run usa bash com pipefail");
assert.doesNotMatch(workflow, /\|\s*tee\b/, "nenhum pipe que esconda o código de saída do Pulumi");
assert.match(workflow, /set -euo pipefail/, "o preview ativa set -euo pipefail");
assert.match(workflow, /bash \.\/preview\.sh/, "o preview usa pulumi/preview.sh");
assert.doesNotMatch(workflow, /pulumi preview/, "o workflow não chama pulumi preview fora do script");

const applyJob = workflow.slice(workflow.indexOf("\n  apply:"));
assert.match(applyJob, /needs: preview/, "apply depende do preview");
assert.match(applyJob, /needs\.preview\.result == 'success'/, "apply só roda com preview bem-sucedido");
assert.match(applyJob, /STACK == 'prod'[\s\S]*digest/, "prod confere o plano revisado antes de aplicar");
assert.ok(applyJob.indexOf("preview.sh") < applyJob.indexOf("pulumi up --yes"), "a conferência vem antes do pulumi up");

// 6. A dev automática não alcança a prod.
assert.match(workflow, /STACK: \$\{\{ github\.event_name == 'workflow_run' && 'dev' \|\| inputs\.stack \}\}/, "no caminho automático a stack é fixa em dev");
assert.match(workflow, /pulumi stack --show-name/, "o job confere o nome da stack selecionada");

console.log("deploy workflow ok");
