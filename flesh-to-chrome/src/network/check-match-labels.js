const assert = require("assert");
const { appendHistory, historyVerdict, inviteForMatch, matchLocation, rematchGate, resultPanelCopy } = require("./match-labels");

const user = "player-1";
assert.equal(resultPanelCopy(null, user).title, "RESULTADO PROVISÓRIO");
assert.equal(resultPanelCopy({ resultStatus: "pending" }, user).tone, "pending");
assert.equal(resultPanelCopy({ resultStatus: "disputed" }, user).title, "CLASSIFICAÇÃO EM ANÁLISE");
assert.equal(resultPanelCopy({ resultStatus: "expired", result: { reason: "inconclusive" } }, user).title, "SEM CLASSIFICAÇÃO");
assert.equal(resultPanelCopy({ resultStatus: "cancelled", result: { reason: "completed", winnerUserId: user } }, user).title, "PARTIDA CANCELADA");
assert.equal(resultPanelCopy({ resultStatus: "confirmed", result: { reason: "completed", winnerUserId: user } }, user).title, "VITÓRIA");
assert.equal(resultPanelCopy({ resultStatus: "confirmed", result: { reason: "abandon", winnerUserId: "player-2" } }, user).title, "DERROTA — ABANDONO");
assert.equal(resultPanelCopy({ resultStatus: "confirmed", result: { reason: "completed", winnerUserId: null } }, user).title, "EMPATE");
const pendingPanel = resultPanelCopy({ resultStatus: "pending", result: null }, user);
const confirmedPanel = resultPanelCopy({ resultStatus: "confirmed", result: { reason: "completed", winnerUserId: "player-2" } }, user);
assert.equal(pendingPanel.title, "RESULTADO PROVISÓRIO");
assert.equal(confirmedPanel.title, "DERROTA");
assert.notEqual(pendingPanel.title, confirmedPanel.title);
assert.equal(rematchGate({ state: "running", resultStatus: "pending" }).allowed, false);
assert.equal(rematchGate({ state: "finished", resultStatus: "confirmed" }).allowed, true);
assert.equal(rematchGate({ state: "finished", resultStatus: "disputed" }).allowed, true);
assert.equal(rematchGate({ state: "cancelled", resultStatus: "cancelled" }).allowed, true);
assert.equal(rematchGate({ state: "finished", resultStatus: "expired" }).allowed, true);

assert.equal(historyVerdict({ resultStatus: "confirmed", result: { reason: "abandon", winnerUserId: user } }, user), "VITÓRIA — ABANDONO");
assert.equal(historyVerdict({ resultStatus: "confirmed", result: { reason: "inconclusive", winnerUserId: null } }, user), "SEM CLASSIFICAÇÃO");
assert.equal(historyVerdict({ resultStatus: "disputed", result: { reason: "disputed", winnerUserId: null } }, user), "CLASSIFICAÇÃO PENDENTE");

const first = Array.from({ length: 20 }, (_, index) => ({ matchId: `match-${index}` }));
const second = [{ matchId: "match-19" }, { matchId: "match-20" }, { matchId: "match-21" }];
const page = appendHistory(first.map((item) => item.matchId), second);
assert.deepEqual(page.items.map((item) => item.matchId), ["match-20", "match-21"]);
assert.equal(page.ids.length, 22);

// Duas partidas consecutivas com o convidado: o código antigo da URL nunca é reaproveitado.
const oldCode = "ABCDE-23456";
const guestRound2 = { id: "match-2", state: "lobby", guestUserId: user };
const guestRound3 = { id: "match-3", state: "lobby", guestUserId: user };
const viewTwo = inviteForMatch(guestRound2, { rematch: true, urlCode: oldCode });
assert.equal(viewTwo, "", "o convidado não recebe inviteCode e não herda o da URL");
assert.deepEqual(matchLocation(viewTwo, guestRound2.id), { room: null, match: "match-2" });
const viewThree = inviteForMatch(guestRound3, { rematch: true, urlCode: oldCode });
assert.equal(viewThree, "");
assert.equal(matchLocation(viewThree, guestRound3.id).room, null);
// O anfitrião da revanche vê o código novo, nunca o antigo.
const hostRound2 = { id: "match-2", state: "lobby", inviteCode: "ZZZZZ-99999" };
assert.equal(inviteForMatch(hostRound2, { rematch: true, urlCode: oldCode }), "ZZZZZ-99999");
assert.equal(matchLocation("ZZZZZ-99999", "match-2").room, "ZZZZZ-99999");
// Abertura normal por link continua usando o código da URL.
assert.equal(inviteForMatch({ id: "match-1", state: "lobby" }, { rematch: false, urlCode: oldCode }), oldCode);
assert.equal(inviteForMatch({ id: "match-1", inviteCode: "NOVO-23456" }, { rematch: false, urlCode: oldCode }), "NOVO-23456");

// Placar de 4 vindo do servidor: posição em vez de vitória/derrota.
const standings4 = [
  { userId: "p2", place: 1 }, { userId: user, place: 2 }, { userId: "p3", place: 3 }, { userId: "p4", place: null },
];
const four = { resultStatus: "confirmed", result: { reason: "completed", winnerUserId: "p2", standings: standings4 } };
assert.equal(resultPanelCopy(four, user).title, "2º LUGAR");
assert.equal(resultPanelCopy(four, "p2").title, "VITÓRIA");
assert.equal(resultPanelCopy(four, "p4").title, "DERROTA", "DNF não ganha posição");
assert.equal(historyVerdict(four, user), "2º LUGAR");
const tiedTop = { resultStatus: "confirmed", result: {
  reason: "completed", winnerUserId: null,
  standings: [{ userId: user, place: 1 }, { userId: "p2", place: 1 }, { userId: "p3", place: 3 }],
} };
assert.equal(resultPanelCopy(tiedTop, user).title, "EMPATE");
assert.equal(resultPanelCopy(tiedTop, "p3").title, "DERROTA");
assert.equal(historyVerdict({ resultStatus: "confirmed", result: {
  reason: "abandon", winnerUserId: "p2", standings: [{ userId: "p2", place: 1 }, { userId: user, place: 2 }, { userId: "p3", place: null }],
} }, user), "2º LUGAR — ABANDONO");

console.log("match labels ok");
