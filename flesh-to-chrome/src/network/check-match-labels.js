const assert = require("assert");
const { appendHistory, historyVerdict, resultPanelCopy } = require("./match-labels");

const user = "player-1";
assert.equal(resultPanelCopy(null, user).title, "RESULTADO PROVISÓRIO");
assert.equal(resultPanelCopy({ resultStatus: "pending" }, user).tone, "pending");
assert.equal(resultPanelCopy({ resultStatus: "disputed" }, user).title, "CLASSIFICAÇÃO EM ANÁLISE");
assert.equal(resultPanelCopy({ resultStatus: "expired", result: { reason: "inconclusive" } }, user).title, "SEM CLASSIFICAÇÃO");
assert.equal(resultPanelCopy({ resultStatus: "cancelled", result: { reason: "completed", winnerUserId: user } }, user).title, "PARTIDA CANCELADA");
assert.equal(resultPanelCopy({ resultStatus: "confirmed", result: { reason: "completed", winnerUserId: user } }, user).title, "VITÓRIA");
assert.equal(resultPanelCopy({ resultStatus: "confirmed", result: { reason: "abandon", winnerUserId: "player-2" } }, user).title, "DERROTA — ABANDONO");
assert.equal(resultPanelCopy({ resultStatus: "confirmed", result: { reason: "completed", winnerUserId: null } }, user).title, "EMPATE");

assert.equal(historyVerdict({ resultStatus: "confirmed", result: { reason: "abandon", winnerUserId: user } }, user), "VITÓRIA — ABANDONO");
assert.equal(historyVerdict({ resultStatus: "confirmed", result: { reason: "inconclusive", winnerUserId: null } }, user), "SEM CLASSIFICAÇÃO");
assert.equal(historyVerdict({ resultStatus: "disputed", result: { reason: "disputed", winnerUserId: null } }, user), "CLASSIFICAÇÃO PENDENTE");

const first = Array.from({ length: 20 }, (_, index) => ({ matchId: `match-${index}` }));
const second = [{ matchId: "match-19" }, { matchId: "match-20" }, { matchId: "match-21" }];
const page = appendHistory(first.map((item) => item.matchId), second);
assert.deepEqual(page.items.map((item) => item.matchId), ["match-20", "match-21"]);
assert.equal(page.ids.length, 22);

console.log("match labels ok");
