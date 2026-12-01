const assert = require("assert");
const {
  buildRaceResult,
  disconnectOutcome,
  incompleteConfirmation,
  normalizeParticipant,
  resolveStandings,
  submissionsAgree,
} = require("./results");

const completed = buildRaceResult({
  host: { rawTimeMs: 50_000, credits: 4, dnf: false },
  guest: { rawTimeMs: 49_000, credits: 1, dnf: false },
}, ["host", "guest"], "2026-11-25T12:00:00.000Z");
assert.equal(completed.result.winnerUserId, "host", "tempo ajustado deve decidir a classificação");
assert.equal(completed.result.standings[0].adjustedTimeMs, 48_000);

const dnf = buildRaceResult({
  host: { rawTimeMs: 60_000, credits: 0, dnf: false },
  guest: { rawTimeMs: null, credits: 2, dnf: true },
}, ["host", "guest"]);
assert.equal(dnf.result.winnerUserId, "host");
assert.equal(dnf.result.standings[1].place, null, "DNF não recebe posição");

assert.equal(buildRaceResult({ host: { rawTimeMs: 1, credits: 0, dnf: false } }, ["host", "guest"]).error,
  "participantes divergentes");
assert.equal(buildRaceResult({
  host: { rawTimeMs: -1, credits: 0, dnf: false },
  guest: { rawTimeMs: 20_000, credits: 0, dnf: false },
}, ["host", "guest"]).error, "resultado de participante inválido");

// Quatro jogadores: posições, empate dividindo o lugar e DNF por último.
const four = ["a", "b", "c", "d"];
const quad = buildRaceResult({
  a: { rawTimeMs: 60_000, credits: 0, dnf: false },
  b: { rawTimeMs: 50_000, credits: 2, dnf: false },
  c: { rawTimeMs: 50_000, credits: 2, dnf: false },
  d: { rawTimeMs: null, credits: 5, dnf: true },
}, four);
assert.deepEqual(quad.result.standings.map((entry) => [entry.userId, entry.place]), [
  ["b", 1], ["c", 1], ["a", 3], ["d", null],
]);
assert.equal(quad.result.winnerUserId, null, "empate no primeiro lugar não tem vencedor único");

assert.equal(normalizeParticipant({ rawTimeMs: 1, credits: 20, dnf: false }), null,
  "tempo artificialmente baixo deve ser rejeitado");
const submissions = {
  host: {
    result: { rawTimeMs: 50_000, credits: 4, dnf: false },
    observedOpponent: { rawTimeMs: 49_000, credits: 1, dnf: false },
  },
  guest: {
    result: { rawTimeMs: 49_000, credits: 1, dnf: false },
    observedOpponent: { rawTimeMs: 50_000, credits: 4, dnf: false },
  },
};
assert.equal(submissionsAgree(submissions, ["host", "guest"]), true, "submissões 1v1 antigas continuam válidas");
assert.equal(submissionsAgree({
  ...submissions,
  guest: { ...submissions.guest, observedOpponent: { rawTimeMs: 16_000, credits: 20, dnf: false } },
}, ["host", "guest"]), false, "resultados divergentes não podem confirmar vencedor");
assert.equal(submissionsAgree({ host: submissions.host }, ["host", "guest"]), false,
  "um jogador não pode definir unilateralmente a classificação");

const results3 = {
  a: { rawTimeMs: 40_000, credits: 3, dnf: false },
  b: { rawTimeMs: 45_000, credits: 0, dnf: false },
  c: { rawTimeMs: null, credits: 0, dnf: true },
};
const observedBy = (self) => Object.fromEntries(Object.entries(results3).filter(([id]) => id !== self));
const three = Object.fromEntries(Object.keys(results3).map((id) => [id, { result: results3[id], observed: observedBy(id) }]));
assert.equal(submissionsAgree(three, ["a", "b", "c"]), true, "três jogadores concordando confirmam o placar");
assert.equal(submissionsAgree({
  ...three,
  b: { ...three.b, observed: { ...three.b.observed, a: { rawTimeMs: 39_000, credits: 3, dnf: false } } },
}, ["a", "b", "c"]), false, "uma observação divergente leva à disputa");
assert.equal(submissionsAgree({
  ...three,
  c: { ...three.c, observed: { ...three.c.observed, b: { rawTimeMs: null, credits: 0, dnf: true } } },
}, ["a", "b", "c"]), false);
assert.equal(submissionsAgree({
  ...three,
  a: { ...three.a, observed: { ...three.a.observed, c: { rawTimeMs: null, credits: 4, dnf: true } } },
}, ["a", "b", "c"]), true, "créditos de quem deu DNF não geram divergência");

// Quem terminou e saiu antes de enviar mantém o resultado que todos observaram.
const departedAfterFinish = {
  a: three.a,
  b: three.b,
  c: { result: { rawTimeMs: null, credits: 0, dnf: true }, departed: true },
};
const kept = resolveStandings({
  ...departedAfterFinish,
  a: { ...three.a, observed: { ...three.a.observed, c: { rawTimeMs: 47_000, credits: 1, dnf: false } } },
  b: { ...three.b, observed: { ...three.b.observed, c: { rawTimeMs: 47_000, credits: 1, dnf: false } } },
}, ["a", "b", "c"]);
assert.equal(kept.agreed, true);
assert.deepEqual(kept.results.c, { rawTimeMs: 47_000, credits: 1, dnf: false });
const noConsensus = resolveStandings({
  ...departedAfterFinish,
  a: { ...three.a, observed: { ...three.a.observed, c: { rawTimeMs: 47_000, credits: 1, dnf: false } } },
}, ["a", "b", "c"]);
assert.equal(noConsensus.results.c.dnf, true, "sem consenso sobre quem saiu, vale DNF");

const submittedAt = Date.parse("2026-11-25T12:00:00.000Z");
const pending = {
  host: {
    result: { rawTimeMs: 50_000, credits: 4, dnf: false },
    observedOpponent: { rawTimeMs: null, credits: 0, dnf: true },
    submittedAt: new Date(submittedAt).toISOString(),
  },
};
assert.equal(
  incompleteConfirmation(pending, ["host", "guest"], submittedAt + 90_000, { presence: { guest: "present" } }),
  null,
  "adversário conectado não perde por tempo esgotado",
);
const abandoned = incompleteConfirmation(pending, ["host", "guest"], submittedAt + 90_000, { presence: { guest: "absent" } });
assert.equal(abandoned.result.winnerUserId, "host");
assert.equal(abandoned.result.reason, "abandon");
assert.equal(abandoned.result.unconfirmedUserId, "guest");
assert.equal(abandoned.resultStatus, "confirmed");
const loneDnf = {
  host: {
    result: { rawTimeMs: null, credits: 0, dnf: true },
    observedOpponent: { rawTimeMs: null, credits: 0, dnf: true },
    submittedAt: new Date(submittedAt).toISOString(),
  },
};
const dnfAbsent = incompleteConfirmation(loneDnf, ["host", "guest"], submittedAt + 90_000, { presence: { guest: "absent" } });
assert.equal(dnfAbsent.result.winnerUserId, null, "DNF não recebe vitória automática");
assert.equal(dnfAbsent.result.reason, "inconclusive");
assert.equal(dnfAbsent.resultStatus, "expired");
assert.equal(
  incompleteConfirmation(loneDnf, ["host", "guest"], submittedAt + 90_000, { presence: { guest: "present" } }),
  null,
);
const unproven = incompleteConfirmation(pending, ["host", "guest"], submittedAt + 90_000, {});
assert.equal(unproven.result.winnerUserId, null);
assert.equal(unproven.result.reason, "inconclusive");

// Três jogadores: um saiu sem enviar. Enquanto outro faltante estiver presente, espera.
const partial = {
  a: { result: results3.a, observed: observedBy("a"), submittedAt: new Date(submittedAt).toISOString() },
};
assert.equal(
  incompleteConfirmation(partial, ["a", "b", "c"], submittedAt + 90_000, { presence: { b: "present", c: "absent" } }),
  null,
  "um participante ainda presente segura o fechamento",
);
const closed3 = incompleteConfirmation(partial, ["a", "b", "c"], submittedAt + 5_000, { presence: { b: "absent", c: "absent" } });
assert.equal(closed3.result.reason, "abandon");
assert.deepEqual(closed3.result.unconfirmedUserIds, ["b", "c"]);
assert.equal(closed3.result.standings.find((entry) => entry.userId === "b").place, 2,
  "o resultado observado de quem saiu depois de terminar é preservado");

for (const elapsed of [null, -1_000, 5_000, 15_000]) {
  const disconnected = disconnectOutcome(elapsed);
  assert.equal(disconnected.reason, "abandon");
  assert.equal(disconnected.rawTimeMs, null, "desconexão não inventa tempo de conclusão");
  assert.equal(disconnected.resultStatus, "confirmed");
}
assert.equal(normalizeParticipant({ rawTimeMs: 5_000, credits: 0, dnf: false }), null);
assert.equal(normalizeParticipant({ rawTimeMs: 0, credits: 0, dnf: false }), null);

console.log("match results: confirmação de 2 a 4, divergência, saída, DNF e limites OK");
