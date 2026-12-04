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

const verifyScript = path.join(__dirname, "verify-plan.sh");

function planWith(inputs, extra = {}) {
  return JSON.stringify({
    steps: [
      { op: "same", urn: "urn:same", newState: { inputs: { x: 1 } } },
      {
        op: "update",
        urn: "urn:lambda",
        oldState: { inputs: { timeout: 10, name: "fn" } },
        newState: { inputs: { name: "fn", ...inputs } },
        diffReasons: ["timeout"],
        detailedDiff: { timeout: { kind: "update", inputDiff: true } },
        ...extra,
      },
    ],
  });
}

function digestOf(plan) {
  const run = runPreview(`cat <<'JSON'\n${plan}\nJSON`);
  assert.equal(run.status, 0, run.stderr);
  return { digest: fs.readFileSync(path.join(run.out, "digest.txt"), "utf8").trim(), run };
}

function runVerify(reviewed, plan, fingerprints) {
  const bin = fakePulumi(`cat <<'JSON'\n${plan}\nJSON`);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "verify-out-"));
  const args = [verifyScript, reviewed, out];
  if (fingerprints) args.push(fingerprints);
  return spawnSync("bash", args, {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    encoding: "utf8",
  });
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

// 4b. Mesmo recurso, mesma operação, valores diferentes: digests diferentes.
const t15 = digestOf(planWith({ timeout: 15 })).digest;
const t60 = digestOf(planWith({ timeout: 60 })).digest;
assert.notEqual(t15, t60, "timeout 15 e 60 na mesma Lambda não podem ter o mesmo digest");

// Propriedade diferente, mesmo urn e op.
const memory = digestOf(
  JSON.stringify({
    steps: [{
      op: "update",
      urn: "urn:lambda",
      oldState: { inputs: { timeout: 10, name: "fn" } },
      newState: { inputs: { name: "fn", memorySize: 256 } },
      diffReasons: ["memorySize"],
      detailedDiff: { memorySize: { kind: "update", inputDiff: true } },
    }],
  }),
).digest;
assert.notEqual(memory, t15, "propriedade diferente muda o digest");

// diffReasons e detailedDiff entram no digest mesmo com os mesmos valores novos.
assert.notEqual(digestOf(planWith({ timeout: 15 }, { diffReasons: ["memorySize"] })).digest, t15);
assert.notEqual(
  digestOf(planWith({ timeout: 15 }, { detailedDiff: { memorySize: { kind: "update" } } })).digest,
  t15,
);
// Estado antigo diferente (a stack mudou) também muda o digest.
assert.notEqual(
  digestOf(planWith({ timeout: 15 }, { oldState: { inputs: { timeout: 30, name: "fn" } } })).digest,
  t15,
);

// Representação determinística: ordem das chaves e dos passos não muda o digest.
const reordered = JSON.stringify({
  steps: [
    {
      detailedDiff: { timeout: { inputDiff: true, kind: "update" } },
      diffReasons: ["timeout"],
      newState: { inputs: { timeout: 15, name: "fn" } },
      oldState: { inputs: { name: "fn", timeout: 10 } },
      urn: "urn:lambda",
      op: "update",
    },
  ],
});
assert.equal(digestOf(reordered).digest, t15, "ordem das chaves e passos same não mudam o digest");

// Nomes sorteados pelo Pulumi em recursos novos não podem mudar o digest entre dois previews.
const ROLE = "urn:pulumi:prod::flesh-to-chrome::aws:iam/role:Role::conta-role";
const PERM = "urn:pulumi:prod::flesh-to-chrome::aws:lambda/permission:Permission::conta-invoke";
const FN = "urn:pulumi:prod::flesh-to-chrome::aws:lambda/function:Function::conta";

function createPlan(roleName, statementId, fnTimeout = 10, op = "create") {
  return JSON.stringify({
    steps: [
      { op, urn: ROLE, newState: { inputs: { name: roleName, assumeRolePolicy: "p" } } },
      { op, urn: PERM, newState: { inputs: { statementId, action: "lambda:InvokeFunction" } } },
      { op: "create", urn: FN, newState: { inputs: { timeout: fnTimeout, name: "conta" } } },
    ],
  });
}

const autoA = digestOf(createPlan("conta-role-a1b2c3d", "conta-invoke-111")).digest;
const autoB = digestOf(createPlan("conta-role-z9y8x7w", "conta-invoke-222")).digest;
assert.equal(autoA, autoB, "nome de papel e statementId sorteados não podem mudar o digest");

// Outras propriedades dos mesmos recursos continuam contando.
assert.notEqual(autoA, digestOf(createPlan("conta-role-a1b2c3d", "conta-invoke-111", 60)).digest);
assert.notEqual(
  autoA,
  digestOf(createPlan("x", "y").replace('"assumeRolePolicy":"p"', '"assumeRolePolicy":"outra"')).digest,
  "mudança real no recurso novo muda o digest",
);

// A exceção vale só para criação: renomear um recurso que já existe muda o digest.
const renameExisting = (name) =>
  digestOf(
    JSON.stringify({
      steps: [{
        op: "update",
        urn: ROLE,
        oldState: { inputs: { name: "conta-role-antigo" } },
        newState: { inputs: { name } },
        diffReasons: ["name"],
        detailedDiff: { name: { kind: "update", inputDiff: true } },
      }],
    }),
  ).digest;
assert.notEqual(renameExisting("conta-role-1"), renameExisting("conta-role-2"), "update de nome continua no digest");

// Só as propriedades da lista saem: outra propriedade 'name' (ex.: Lambda) continua contando.
const fnName = (name) =>
  digestOf(JSON.stringify({ steps: [{ op: "create", urn: FN, newState: { inputs: { name } } }] })).digest;
assert.notEqual(fnName("a"), fnName("b"), "name de outro tipo de recurso continua no digest");

// As impressões também não apontam os nomes sorteados como diferença.
const fpA = digestOf(createPlan("conta-role-a1b2c3d", "s1")).run.out;
const fpB = digestOf(createPlan("conta-role-z9y8x7w", "s2")).run.out;
assert.equal(
  fs.readFileSync(path.join(fpA, "fingerprints.tsv"), "utf8"),
  fs.readFileSync(path.join(fpB, "fingerprints.tsv"), "utf8"),
  "fingerprints iguais quando só os nomes sorteados mudam",
);

// Segredos: nenhum valor de propriedade aparece na saída nem nos arquivos gravados.
const secret = "SEGREDO-NAO-VAZAR-123";
const leaky = digestOf(planWith({ timeout: 15, token: secret, password: { secret: secret } }));
const files = fs.readdirSync(leaky.run.out);
assert.deepEqual(files.sort(), ["digest.txt", "fingerprints.tsv", "steps.txt"], "só os três arquivos sem valores ficam no diretório");
for (const name of files) {
  assert.ok(!fs.readFileSync(path.join(leaky.run.out, name), "utf8").includes(secret), `${name} vazou valor`);
}
assert.ok(!leaky.run.stdout.includes(secret) && !leaky.run.stderr.includes(secret), "a saída vazou valor");
assert.match(fs.readFileSync(path.join(leaky.run.out, "steps.txt"), "utf8"), /update urn:lambda \[timeout\]/);

// 4c. A conferência da prod: plano igual passa, plano com outro valor bloqueia o apply.
const same = runVerify(t15, planWith({ timeout: 15 }));
assert.equal(same.status, 0, same.stdout + same.stderr);
const changed = runVerify(t15, planWith({ timeout: 60 }));
assert.equal(changed.status, 1, "plano com valor diferente do revisado tem de bloquear");
assert.match(changed.stdout, /O plano mudou/);
// Quando o plano muda, o bloqueio aponta recurso e propriedade, sem valores nem hashes.
const reviewedRun = digestOf(planWith({ timeout: 15, token: secret }));
const reviewedFingerprints = path.join(reviewedRun.run.out, "fingerprints.tsv");
const diag = runVerify(reviewedRun.digest, planWith({ timeout: 60, token: secret }), reviewedFingerprints);
assert.equal(diag.status, 1);
assert.match(diag.stdout, /Propriedades que diferem/);
assert.match(diag.stdout, /urn:lambda\s+new:timeout/, "aponta o recurso e a propriedade que mudaram");
assert.doesNotMatch(diag.stdout, /new:token/, "propriedade igual não aparece");
assert.ok(!diag.stdout.includes(secret) && !diag.stderr.includes(secret), "o diagnóstico não vaza valor");
assert.doesNotMatch(diag.stdout, /\b[0-9a-f]{64}\b(?![\s\S]*atual)/, "não imprime hash de valor");
const unchanged = runVerify(reviewedRun.digest, planWith({ timeout: 15, token: secret }), reviewedFingerprints);
assert.equal(unchanged.status, 0, "plano igual segue passando com as impressões");
assert.equal(runVerify("", planWith({ timeout: 15 })).status, 1, "digest revisado vazio bloqueia");
assert.notEqual(runVerify(t15, "not json").status, 0, "preview quebrado bloqueia");

// 5. Estrutura do workflow.
assert.match(workflow, /defaults:\s*\n\s*run:\s*\n\s*shell: bash/, "todo passo run usa bash com pipefail");
assert.doesNotMatch(workflow, /\|\s*tee\b/, "nenhum pipe que esconda o código de saída do Pulumi");
assert.match(workflow, /set -euo pipefail/, "o preview ativa set -euo pipefail");
assert.match(workflow, /bash \.\/preview\.sh/, "o preview usa pulumi/preview.sh");
assert.doesNotMatch(workflow, /pulumi preview/, "o workflow não chama pulumi preview fora do script");

const applyJob = workflow.slice(workflow.indexOf("\n  apply:"));
assert.match(applyJob, /needs: preview/, "apply depende do preview");
assert.match(applyJob, /needs\.preview\.result == 'success'/, "apply só roda com preview bem-sucedido");
// No deploy automático o validate é pulado. Sem uma função de status no if, o GitHub pula o apply junto.
const applyIf = applyJob.match(/\n    if: (.*)\n/)[1];
assert.match(applyIf, /!failure\(\)/, "apply usa !failure() para não herdar o skip do validate");
assert.match(applyIf, /!cancelled\(\)/, "apply usa !cancelled()");
assert.match(applyJob, /STACK == 'prod'[\s\S]*digest/, "prod confere o plano revisado antes de aplicar");
assert.ok(applyJob.indexOf("verify-plan.sh") > 0, "o apply chama verify-plan.sh");
assert.match(workflow, /name: plan-fingerprints/, "o preview guarda as impressões do plano revisado");
assert.match(applyJob, /download-artifact@v4[\s\S]*plan-fingerprints/, "o apply baixa as impressões");
assert.ok(applyJob.indexOf("verify-plan.sh") < applyJob.indexOf("pulumi up --yes"), "a conferência vem antes do pulumi up");

// 6. A dev automática não alcança a prod.
assert.match(workflow, /STACK: \$\{\{ github\.event_name == 'workflow_run' && 'dev' \|\| inputs\.stack \}\}/, "no caminho automático a stack é fixa em dev");
assert.match(workflow, /pulumi stack --show-name/, "o job confere o nome da stack selecionada");
assert.equal(
  (workflow.match(/pulumi stack select "\$PULUMI_ORG\/flesh-to-chrome\/\$STACK"/g) || []).length,
  2,
  "preview e apply selecionam a stack com a organização e o projeto",
);
assert.doesNotMatch(workflow, /pulumi stack select "\$STACK"/, "nenhuma seleção de stack sem organização");

// 7. O Cognito só aceita um domínio por pool: a troca precisa apagar o antigo antes de criar o novo.
const program = fs.readFileSync(path.join(__dirname, "__main__.py"), "utf8");
assert.match(
  program,
  /UserPoolDomain\(\s*"players-domain"[\s\S]*?delete_before_replace=True/,
  "players-domain troca com delete_before_replace",
);

// 8. A zona pública já existe e está delegada: a prod adota a existente e não cria outra.
assert.match(program, /config\.get\("hostedZoneId"\)/, "a zona vem de hostedZoneId");
assert.match(
  program,
  /aws\.route53\.Zone\(\s*"flesh-to-chrome-zone"[\s\S]*?import_=existing_zone_id or None[\s\S]*?protect=True/,
  "a zona é importada quando hostedZoneId existe e fica protegida contra exclusão",
);
const prodConfig = fs.readFileSync(path.join(__dirname, "Pulumi.prod.yaml"), "utf8");
assert.match(prodConfig, /flesh-to-chrome:hostedZoneId: Z[0-9A-Z]+/, "a prod aponta para a zona existente");
assert.match(prodConfig, /flesh-to-chrome:publishDomain: true/, "o domínio da prod está publicado (DNS delegado)");
assert.doesNotMatch(fs.readFileSync(path.join(__dirname, "Pulumi.dev.yaml"), "utf8"), /hostedZoneId/, "a dev não tem zona");

// O provider da AWS já coloca aspas nos valores TXT. Aspas no código viram ""valor"" e o Route 53 recusa.
const mainPy = fs.readFileSync(path.join(__dirname, "__main__.py"), "utf8");
const txtBlock = mainPy.match(/"ses-verification",[\s\S]*?\n    \)/);
assert.ok(txtBlock, "registro TXT de verificação do SES existe");
assert.match(txtBlock[0], /records=\[identity\.verification_token\]/, "TXT do SES sem aspas extras");
assert.doesNotMatch(txtBlock[0], /f'"\{token\}"'|f"\\"\{token\}\\""/, "sem aspas em volta do token");

// Bucket do S3 e prefixo do domínio do Cognito são nomes globais: precisam de sufixo da conta,
// senão o `pulumi up` de outra conta quebra num nome já usado.
assert.match(mainPy, /global_suffix = \(config\.get\("nameSuffix"\) or aws\.get_caller_identity\(\)\.account_id\)\.lower\(\)/);
assert.match(mainPy, /frontend_bucket_name = f"\{prefix\}-frontend-\{global_suffix\}"/);
assert.match(mainPy, /cognito_domain_prefix = f"ftc-\{stack\}-negoci-\{global_suffix\}"/);
assert.match(mainPy, /bucket=frontend_bucket_name,/, "o bucket do frontend usa o nome com sufixo");
assert.doesNotMatch(mainPy, /bucket=f"\{prefix\}-frontend"/, "nenhum bucket com nome global fixo");

console.log("deploy workflow ok");
