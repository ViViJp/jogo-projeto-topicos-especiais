const assert = require("assert");
const {
  ACCEPT_TIMEOUT_MS,
  GO_TIMEOUT_MS,
  TIMEOUT_MS,
  beginRematch,
  markRematchMoving,
  noteGuestAccept,
  noteGuestJoined,
  onGuestPresent,
  onRematchAck,
  onRematchAccept,
  onRematchDecline,
  onRematchGo,
  receiveRematchOffer,
  settleCreatedRematch,
  tickRematch,
} = require("./rematch-flow");

const created = { id: "match-2", inviteCode: "ABCDE-23456", previousMatchId: "match-1" };
const offerMessage = { matchId: "match-2", inviteCode: created.inviteCode };
const guestOnMatch = { id: "match-2", guestUserId: "player-2", state: "lobby" };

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
assert.equal(late.matchId, "match-2");
assert.equal(tickRematch(late, 1_000 + TIMEOUT_MS + 1, true).action, "wait");

const resent = beginRematch(late, null, 20_000);
assert.equal(resent.action, "resend");
assert.equal(resent.offer.matchId, "match-2", "o reenvio não cria outra partida");
const ignored = onRematchAck(resent, { matchId: "match-9", inviteCode: created.inviteCode }, 20_000);
assert.equal(ignored.action, "ignore");
const seen = onRematchAck(resent, offerMessage, 20_000);
assert.equal(seen.action, "wait", "receber a oferta não troca de sala");
assert.equal(markRematchMoving(seen).action, "wait");
const stillWaiting = tickRematch(seen, 20_000 + 30_000, true);
assert.notEqual(stillWaiting.action, "timeout");
assert.notEqual(stillWaiting.action, "restart");
const acceptOnly = onRematchAccept(seen, offerMessage, 20_000 + 30_000);
assert.equal(acceptOnly.action, "confirm", "aceitar ainda não reinicia o anfitrião");
const present = onGuestPresent(acceptOnly, guestOnMatch, 20_000 + 31_000);
assert.equal(present.action, "go");
const hostMoves = markRematchMoving(present);
assert.equal(hostMoves.action, "restart");
assert.equal(hostMoves.offer.matchId, "match-2");
assert.equal(markRematchMoving(hostMoves).action, "ignore");

const guest = receiveRematchOffer(null, offerMessage, 5_000);
assert.equal(guest.action, "seen");
assert.equal(receiveRematchOffer(guest, offerMessage, 5_100).action, "resend-seen");
const joining = noteGuestAccept(guest, 5_200);
assert.equal(joining.action, "join");
assert.equal(noteGuestAccept(joining, 5_300).action, "wait", "um aceite não cria outra entrada");
const joined = noteGuestJoined(joining, guestOnMatch, 5_400);
assert.equal(joined.action, "accept");
assert.notEqual(joined.action, "restart");
assert.equal(onRematchGo(joined, { matchId: "outra", inviteCode: created.inviteCode }).action, "ignore");
const guestGo = onRematchGo(joined, offerMessage);
assert.equal(guestGo.action, "restart");
assert.equal(markRematchMoving(guestGo).offer.matchId, "match-2");

const lostAckGuest = noteGuestJoined(noteGuestAccept(receiveRematchOffer(null, offerMessage, 8_000), 8_100), guestOnMatch, 8_200);
assert.equal(lostAckGuest.action, "accept");
const hostWithoutAck = beginRematch(null, created, 8_000);
const hostSawGuest = onGuestPresent(hostWithoutAck, guestOnMatch, 9_000);
assert.equal(hostSawGuest.action, "go", "o backend recupera o aceite perdido");
assert.equal(markRematchMoving(hostSawGuest).offer.matchId, lostAckGuest.offer.matchId);
const guestLostChannel = tickRematch(lostAckGuest, 8_200, false);
assert.equal(guestLostChannel.action, "restart", "quem já entrou continua pela partida nova");

const immediate = noteGuestJoined(
  noteGuestAccept(receiveRematchOffer(null, offerMessage, 11_000), 11_000),
  guestOnMatch,
  11_010,
);
assert.equal(immediate.action, "accept");
assert.equal(onRematchAck(beginRematch(null, created, 11_000), offerMessage, 11_000).action, "wait");
assert.equal(onGuestPresent(onRematchAccept(beginRematch(null, created, 11_000), offerMessage, 11_010), guestOnMatch, 11_020).action, "go");

const lateGuest = receiveRematchOffer(null, offerMessage, 12_000);
const lateHost = onRematchAck(beginRematch(null, created, 12_000), offerMessage, 12_000);
assert.notEqual(tickRematch(lateHost, 12_000 + ACCEPT_TIMEOUT_MS - 1, true).action, "timeout");
const lateJoined = noteGuestJoined(noteGuestAccept(lateGuest, 12_000 + 30_000), guestOnMatch, 12_000 + 30_100);
assert.equal(onGuestPresent(lateHost, guestOnMatch, 12_000 + 30_200).offer.matchId, lateJoined.offer.matchId);

const refused = onRematchDecline(beginRematch(null, created, 13_000), offerMessage);
assert.equal(refused.action, "declined");
assert.equal(refused.matchId, "match-2");
assert.equal(markRematchMoving(refused).action, "wait");
assert.equal(tickRematch(refused, 13_500, true).action, "wait");

const beforeJoin = tickRematch(receiveRematchOffer(null, offerMessage, 14_000), 14_100, false);
assert.equal(beforeJoin.action, "disconnected");
assert.notEqual(beforeJoin.action, "restart");

const waitingGo = noteGuestJoined(noteGuestAccept(receiveRematchOffer(null, offerMessage, 15_000), 15_100), guestOnMatch, 15_200);
assert.equal(tickRematch(waitingGo, 15_200 + 1_000, true).action, "wait", "o convidado espera a troca coordenada");
const goLost = tickRematch(waitingGo, 15_200 + GO_TIMEOUT_MS, true);
assert.equal(goLost.action, "restart");
assert.equal(goLost.offer.matchId, "match-2");

const abandoned = settleCreatedRematch(null, created, false, 16_000);
assert.equal(abandoned.action, "abandon");
assert.equal(abandoned.matchId, "match-2");
assert.notEqual(abandoned.action, "send");
const delayed = settleCreatedRematch(null, created, false, 16_500);
assert.equal(delayed.action, "abandon");
const opened = settleCreatedRematch(null, created, true, 17_000);
assert.equal(opened.action, "send");
assert.equal(opened.offer.matchId, "match-2");

const second = beginRematch(null, { id: "match-3", inviteCode: "ZZZZZ-99999", previousMatchId: "match-2" }, 30_000);
assert.equal(second.offer.matchId, "match-3", "a partida seguinte tem outro identificador");
assert.equal(markRematchMoving(onGuestPresent(second, { id: "match-3", guestUserId: "player-2", state: "lobby" }, 31_000)).offer.matchId, "match-3");

console.log("rematch flow ok");
