import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { fileURLToPath, pathToFileURL } from "node:url";

const filename = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/scenes/MultiplayerScene.ts");
const source = fs.readFileSync(filename, "utf8")
  .replaceAll("import.meta.url", JSON.stringify(pathToFileURL(filename).href));
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  fileName: filename,
}).outputText;
const module = { exports: {} };
const fallback = new Proxy({}, { get: () => undefined });
const matchService = { participants: (match) => [match.hostUserId, ...match.guestUserIds] };
const dependencies = {
  phaser: { default: { Scene: class {} } },
  "../network/MatchService": { MatchService: matchService },
};
vm.runInNewContext(compiled, {
  module,
  exports: module.exports,
  require: (name) => dependencies[name] ?? fallback,
  URL,
}, { filename });
const { MultiplayerScene } = module.exports;

function scene(localPeerId, guests) {
  const instance = Object.create(MultiplayerScene.prototype);
  instance.phase = "lobby";
  instance.localPeerId = localPeerId;
  instance.match = { hostUserId: "host", guestUserIds: guests };
  instance.preparedRaceId = "race-1";
  instance.recoverableRaceId = undefined;
  instance.announcedRaceStartAt = 0;
  instance.clockOffsets = new Map([["host", 0]]);
  instance.rivals = new Map(guests.map((id) => [id, {}]));
  instance.expectedReadyPeers = new Set(guests);
  instance.raceReadyPeers = new Set();
  instance.raceStartAckPeers = new Set();
  instance.lastRaceStartRetryAt = 0;
  instance.sent = [];
  instance.mesh = { broadcast(message) { instance.sent.push(message); } };
  instance.clearStartHandshakeTimer = () => {};
  instance.scheduleCount = 0;
  instance.scheduleRace = (raceId, startAt) => {
    instance.preparedRaceId = raceId;
    instance.raceStartAt = startAt;
    instance.phase = "countdown";
    instance.scheduleCount++;
  };
  instance.flashRaceMessage = () => {};
  return instance;
}

const host = scene("host", ["guest"]);
const guest = scene("guest", ["guest"]);
host.handleRaceReady("guest", "race-1");
assert.equal(host.phase, "countdown");
assert.equal(host.sent.length, 1);
const lostStart = host.sent[0];

// Primeiro race-start se perde; o anfitrião retransmite o mesmo horário.
host.retryRaceStart(500);
assert.equal(host.sent.length, 2);
assert.deepEqual(JSON.parse(JSON.stringify(host.sent[1])), JSON.parse(JSON.stringify(lostStart)));
guest.handleRaceStart("host", "race-1", host.sent[1].startAt);
assert.equal(guest.phase, "countdown");
assert.equal(guest.raceStartAt, host.raceStartAt);
assert.equal(guest.scheduleCount, 1);
assert.equal(guest.sent.at(-1).type, "race-start-ack");

// O ACK também pode se perder: a duplicata só confirma, sem reiniciar a corrida.
host.retryRaceStart(1_000);
guest.handleRaceStart("host", "race-1", host.sent.at(-1).startAt);
assert.equal(guest.scheduleCount, 1);
assert.equal(guest.sent.filter((message) => message.type === "race-start-ack").length, 2);
host.handleRaceStartAck("intruso", "race-1", host.raceStartAt);
host.handleRaceStartAck("guest", "race-velha", host.raceStartAt);
host.handleRaceStartAck("guest", "race-1", host.raceStartAt + 1);
assert.equal(host.raceStartAckPeers.size, 0, "ACK de rival, corrida ou horário incorreto é rejeitado");
host.handleRaceStartAck("guest", "race-1", host.raceStartAt);
host.retryRaceStart(1_500);
assert.equal(host.sent.length, 3, "reenvio termina após confirmação de todos");

// A confirmação é individual numa sala de quatro corredores.
const fullHost = scene("host", ["a", "b", "c"]);
fullHost.phase = "countdown";
fullHost.raceStartAt = Date.now() + 3_000;
fullHost.handleRaceStartAck("a", "race-1", fullHost.raceStartAt);
fullHost.handleRaceStartAck("b", "race-1", fullHost.raceStartAt);
fullHost.retryRaceStart(500);
assert.equal(fullHost.sent.length, 1, "um convidado sem ACK mantém a recuperação ativa");
fullHost.handleRaceStartAck("c", "race-1", fullHost.raceStartAt);
fullHost.retryRaceStart(1_000);
assert.equal(fullHost.sent.length, 1);

// Mesmo depois do timeout do handshake, a mesma largada pode ser recuperada.
const lateGuest = scene("guest", ["guest"]);
lateGuest.preparedRaceId = undefined;
lateGuest.recoverableRaceId = "race-1";
lateGuest.rivals.clear();
let rebuilt = 0;
lateGuest.setupRivals = () => { rebuilt++; };
const originalStartAt = Date.now() - 3_000;
lateGuest.handleRaceStart("host", "race-1", originalStartAt);
assert.equal(rebuilt, 1);
assert.equal(lateGuest.phase, "countdown");
assert.equal(lateGuest.raceStartAt, originalStartAt, "recuperação conserva o relógio original");
assert.equal(lateGuest.sent.at(-1).type, "race-start-ack");

// O servidor pode cancelar enquanto um cliente ainda mostra a contagem.
const cancelled = scene("guest", ["guest"]);
cancelled.phase = "countdown";
cancelled.matchPollInFlight = false;
let cancellationScreen;
cancelled.freezePlayer = () => {};
cancelled.showResultOverlay = (title, detail) => { cancellationScreen = { title, detail }; };
matchService.read = async () => ({
  status: "ok",
  value: { ...cancelled.match, state: "cancelled", resultStatus: "cancelled", result: null },
});
await cancelled.refreshBackendReady();
assert.equal(cancelled.phase, "finished");
assert.equal(cancelled.raceCancelled, true);
assert.equal(cancellationScreen.title, "CORRIDA CANCELADA");
assert.match(cancellationScreen.detail, /nada entra no histórico/);

// Se o canal não recuperar antes do fim, o convidado deixa de esperar no lobby.
const missed = scene("guest", ["guest"]);
missed.matchPollInFlight = false;
let missedScreen;
missed.freezePlayer = () => {};
missed.showResultOverlay = (title, detail) => { missedScreen = { title, detail }; };
matchService.read = async () => ({
  status: "ok",
  value: { ...missed.match, state: "finished", resultStatus: "confirmed", result: null },
});
await missed.refreshBackendReady();
assert.equal(missed.phase, "finished");
assert.equal(missedScreen.title, "CORRIDA ENCERRADA");

console.log("Largada P2P: perda de race-start/ACK, confirmação individual, recuperação e cancelamento OK");
