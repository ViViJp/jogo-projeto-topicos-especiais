const assert = require("assert");
const { TIMEOUT_MS, beginRematch, onRematchAck, tickRematch } = require("./rematch-flow");

const created = { id: "match-2", inviteCode: "ABCDE-23456", previousMatchId: "match-1" };
let flow = beginRematch(null, { ...created, id: "match-1" }, 1_000);
assert.equal(flow.action, "blocked", "não abre revanche com a partida anterior");

flow = beginRematch(null, created, 1_000);
assert.equal(flow.action, "send");
assert.equal(flow.offer.matchId, "match-2");
const lost = tickRematch(flow, 1_000 + 1_000, true);
assert.equal(lost.action, "resend");
assert.equal(lost.attempts, 2);
const waiting = tickRematch(lost, 1_000 + 1_500, true);
assert.equal(waiting.action, "wait", "o adversário pode demorar para aceitar");
const offline = tickRematch(waiting, 1_000 + 1_500, false);
assert.equal(offline.action, "disconnected");
assert.equal(tickRematch(offline, 1_000 + 1_600, false).action, "wait");
const late = tickRematch(flow, 1_000 + TIMEOUT_MS, true);
assert.equal(late.action, "timeout");
assert.equal(tickRematch(late, 1_000 + TIMEOUT_MS + 1, true).action, "wait");

const resent = beginRematch(late, null, 20_000);
assert.equal(resent.action, "resend");
assert.equal(resent.offer.matchId, "match-2", "o reenvio não cria outra partida");
const ignored = onRematchAck(resent, { matchId: "match-9", inviteCode: created.inviteCode }, 20_000);
assert.equal(ignored.action, "ignore");
const accepted = onRematchAck(resent, { matchId: "match-2", inviteCode: created.inviteCode }, 20_000);
assert.equal(accepted.action, "restart");
assert.equal(onRematchAck(accepted, { matchId: "match-2", inviteCode: created.inviteCode }, 21_000).action, "ignore");

const second = beginRematch(null, { id: "match-3", inviteCode: "ZZZZZ-99999", previousMatchId: "match-2" }, 30_000);
assert.equal(second.offer.matchId, "match-3", "a partida seguinte tem outro identificador");

console.log("rematch flow ok");
