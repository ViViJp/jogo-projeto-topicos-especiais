import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { fileURLToPath } from "node:url";

const projectDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadTypeScriptModule(relativePath, dependencies = {}) {
  const filename = path.join(projectDirectory, relativePath);
  const source = fs.readFileSync(filename, "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: filename,
  }).outputText;
  const module = { exports: {} };
  const context = vm.createContext({
    module,
    exports: module.exports,
    require: (specifier) => {
      if (specifier in dependencies) return dependencies[specifier];
      throw new Error(`Dependência não permitida no teste: ${specifier}`);
    },
    console,
    URL,
    window: globalThis.window,
    WebSocket: globalThis.WebSocket,
    BroadcastChannel: globalThis.BroadcastChannel,
    EventTarget: globalThis.EventTarget,
    CustomEvent: globalThis.CustomEvent,
    RTCPeerConnection: globalThis.RTCPeerConnection,
  });
  new vm.Script(output, { filename }).runInContext(context);
  return module.exports;
}

const protocol = loadTypeScriptModule("src/multiplayer/MultiplayerProtocol.ts");
const now = Date.now();
const raceId = "RACE_123";
const version = protocol.MULTIPLAYER_PROTOCOL_VERSION;

const validSnapshot = {
  type: "player-snapshot",
  protocolVersion: version,
  raceId,
  sequence: 4,
  sentAt: now,
  x: 1200,
  y: 560,
  velocityX: 210,
  velocityY: 0,
  state: "running",
  credits: 3,
  checkpointReached: false,
  finished: false,
};

assert.equal(protocol.isMultiplayerMessage(validSnapshot), true);
assert.equal(protocol.isMultiplayerMessage({ ...validSnapshot, protocolVersion: 1 }), false);
assert.equal(protocol.isMultiplayerMessage({ ...validSnapshot, raceId: "inválido" }), false);
assert.equal(protocol.isMultiplayerMessage({ ...validSnapshot, sequence: 1.5 }), false);
assert.equal(protocol.isMultiplayerMessage({ ...validSnapshot, x: 1_000_001 }), false);
assert.equal(protocol.isMultiplayerMessage({ ...validSnapshot, velocityX: Infinity }), false);
assert.equal(protocol.isMultiplayerMessage({ ...validSnapshot, credits: -1 }), false);
assert.equal(protocol.isMultiplayerMessage({ ...validSnapshot, state: "teleporting" }), false);

const prepare = { type: "race-prepare", protocolVersion: version, raceId, sentAt: now };
assert.equal(protocol.isMultiplayerMessage({ ...prepare, participants: ["alex-A", "alex-B"] }), true);
assert.equal(
  protocol.isMultiplayerMessage({ ...prepare, participants: ["alex-A", "alex-B", "alex-C", "alex-D"] }),
  true,
);
assert.equal(protocol.isMultiplayerMessage({ ...prepare, participants: ["alex-A"] }), false);
assert.equal(
  protocol.isMultiplayerMessage({ ...prepare, participants: ["a", "b", "c", "d", "e"] }),
  false,
);
assert.equal(protocol.isMultiplayerMessage({ ...prepare, participants: ["alex-A", "alex-A"] }), false);
assert.equal(protocol.isMultiplayerMessage(prepare), false);

assert.equal(
  protocol.isMultiplayerMessage({
    type: "rematch-offer",
    protocolVersion: version,
    inviteCode: "ABCDE-23456",
    matchId: raceId,
    sentAt: now,
  }),
  true,
);
assert.equal(
  protocol.isMultiplayerMessage({
    type: "rematch-accept",
    protocolVersion: version,
    inviteCode: "ABCDE-23456",
    matchId: raceId,
    sentAt: now,
  }),
  true,
);
assert.equal(
  protocol.isMultiplayerMessage({
    type: "rematch-go",
    protocolVersion: version,
    inviteCode: "ABCDE-23456",
    matchId: raceId,
    sentAt: now,
  }),
  true,
);
assert.equal(
  protocol.isMultiplayerMessage({
    type: "rematch-offer",
    protocolVersion: version,
    inviteCode: "convite inválido",
    matchId: raceId,
    sentAt: now,
  }),
  false,
);
assert.equal(
  protocol.isMultiplayerMessage({
    type: "race-start",
    protocolVersion: version,
    raceId,
    startAt: now + 4000,
  }),
  true,
);
assert.equal(protocol.isMultiplayerMessage({
  type: "race-start-ack", protocolVersion: version, raceId, startAt: now + 4000,
}), true);
assert.equal(protocol.isMultiplayerMessage({
  type: "race-start-ack", protocolVersion: version, raceId, startAt: "agora",
}), false);
assert.equal(
  protocol.isMultiplayerMessage({
    type: "race-finish",
    protocolVersion: version,
    raceId,
    rawTimeMs: protocol.MAX_RACE_DURATION_MS + 1,
    credits: 20,
    deadlineAt: now + 20_000,
  }),
  false,
);
assert.equal(
  protocol.isMultiplayerMessage({
    type: "race-finish",
    protocolVersion: version,
    raceId,
    rawTimeMs: 120_000,
    credits: 101,
    deadlineAt: now + 20_000,
  }),
  false,
);

const validOffer = {
  roomId: "ROOM_1",
  from: "alex-01",
  to: "alex-02",
  signal: { type: "offer", description: { type: "offer", sdp: "v=0" } },
};
assert.equal(protocol.isSignalEnvelope(validOffer), true);
assert.equal(protocol.isSignalEnvelope({ ...validOffer, roomId: "../room" }), false);
assert.equal(
  protocol.isSignalEnvelope({
    ...validOffer,
    signal: { type: "offer", description: { type: "answer", sdp: "v=0" } },
  }),
  false,
);

// A fila do WebSocket só vale para a primeira abertura. Depois de uma queda,
// ofertas/candidatos antigos devem ser descartados e apenas presence é reenviado.
class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static instances = [];

  readyState = FakeWebSocket.CONNECTING;
  sent = [];
  constructor() {
    FakeWebSocket.instances.push(this);
  }
  send(value) {
    this.sent.push(JSON.parse(value));
  }
  close() {}
  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
  disconnect() {
    this.readyState = 3;
    this.onclose?.();
  }
}

let scheduledReconnect;
globalThis.window = {
  setTimeout: (callback) => {
    scheduledReconnect = callback;
    return 1;
  },
  clearTimeout: () => undefined,
};
globalThis.WebSocket = FakeWebSocket;
const signalingModule = loadTypeScriptModule("src/multiplayer/SignalingTransport.ts", {
  "./MultiplayerProtocol": protocol,
});
const signaling = new signalingModule.WebSocketSignaling("ws://localhost:8080/ws");
signaling.open(() => undefined);
const firstSocket = FakeWebSocket.instances[0];
const presence = { roomId: "ROOM_1", from: "alex-01", signal: { type: "presence", requestReply: true } };
signaling.send(presence);
signaling.send(validOffer);
firstSocket.open();
assert.deepEqual(firstSocket.sent.map((message) => message.signal.type), ["presence", "offer"]);

firstSocket.disconnect();
signaling.send(validOffer);
assert.equal(typeof scheduledReconnect, "function");
scheduledReconnect();
const secondSocket = FakeWebSocket.instances[1];
secondSocket.open();
assert.deepEqual(secondSocket.sent.map((message) => message.signal.type), ["presence"]);

// Reabrir a sinalização precisa substituir o RTCPeerConnection, e não apenas
// reabrir o WebSocket mantendo DataChannels órfãos.
class FakeDataChannel {
  readyState = "connecting";
  bufferedAmount = 0;
  constructor(label) {
    this.label = label;
  }
  send() {}
  close() {
    this.readyState = "closed";
    this.onclose?.();
  }
}

class FakePeerConnection {
  static instances = [];
  signalingState = "stable";
  connectionState = "new";
  pendingLocalDescription;
  localDescription = null;
  remoteDescription = null;
  closed = false;
  constructor() {
    FakePeerConnection.instances.push(this);
  }
  createDataChannel(label) {
    return new FakeDataChannel(label);
  }
  async createOffer() {
    return { type: "offer", sdp: "v=0" };
  }
  async createAnswer() {
    return { type: "answer", sdp: "v=0" };
  }
  async setLocalDescription(description) {
    this.localDescription = { ...description, toJSON: () => description };
  }
  async setRemoteDescription(description) {
    this.remoteDescription = description;
  }
  async addIceCandidate() {}
  close() {
    this.closed = true;
    this.connectionState = "closed";
  }
}

class FakeSignalingTransport {
  sent = [];
  open(onMessage, onState) {
    this.onMessage = onMessage;
    this.onState = onState;
    onState("open");
  }
  send(message) {
    this.sent.push(message);
  }
  close() {}
  signal(message) {
    this.onMessage(message);
  }
  state(value) {
    this.onState(value);
  }
}

let nextTimer = 1;
globalThis.window = {
  setTimeout: () => nextTimer++,
  clearTimeout: () => undefined,
};
globalThis.RTCPeerConnection = FakePeerConnection;
globalThis.CustomEvent ??= class CustomEvent extends Event {
  constructor(type, init) {
    super(type);
    this.detail = init?.detail;
  }
};
const meshModule = loadTypeScriptModule("src/multiplayer/WebRtcMesh.ts", {
  "./MultiplayerProtocol": protocol,
  "./SignalingTransport": signalingModule,
});
const fakeSignaling = new FakeSignalingTransport();
const mesh = new meshModule.WebRtcMesh({
  localPeerId: "alex-A",
  roomId: "ROOM_1",
  signaling: fakeSignaling,
});
mesh.start();
fakeSignaling.signal({
  roomId: "ROOM_1",
  from: "alex-Z",
  signal: { type: "presence", requestReply: true },
});
await new Promise((resolve) => setImmediate(resolve));
assert.equal(FakePeerConnection.instances.length, 1);
const oldConnection = FakePeerConnection.instances[0];
const relayErrors = [];
mesh.addEventListener("relayerror", (event) => relayErrors.push(event.detail));
oldConnection.onicecandidateerror({ url: "stun:stun.example:3478", errorCode: 701, errorText: "offline" });
oldConnection.onicecandidateerror({ url: "turn:relay.example:3478", errorCode: 701, errorText: "offline" });
assert.equal(relayErrors.length, 1, "erro de STUN não deve ser confundido com erro de TURN");
assert.equal(relayErrors[0].peerId, "alex-Z");
assert.equal(relayErrors[0].url, "turn:relay.example:3478");
assert.equal(relayErrors[0].code, 701);
assert.equal(relayErrors[0].reason, "offline");

fakeSignaling.state("closed");
fakeSignaling.state("open");
assert.equal(oldConnection.closed, true);
fakeSignaling.signal({
  roomId: "ROOM_1",
  from: "alex-Z",
  signal: { type: "presence", requestReply: true },
});
await new Promise((resolve) => setImmediate(resolve));
assert.equal(FakePeerConnection.instances.length, 2);
assert.ok(fakeSignaling.sent.filter((message) => message.signal.type === "presence").length >= 2);
mesh.stop();

const menuSource = fs.readFileSync(path.join(projectDirectory, "src/scenes/MenuScene.ts"), "utf8");
const bootSource = fs.readFileSync(path.join(projectDirectory, "src/scenes/BootScene.ts"), "utf8");
const multiplayerSource = fs.readFileSync(path.join(projectDirectory, "src/scenes/MultiplayerScene.ts"), "utf8");
const notificationSceneSource = fs.readFileSync(path.join(projectDirectory, "src/scenes/NotificationCenterScene.ts"), "utf8");
const notificationServiceSource = fs.readFileSync(path.join(projectDirectory, "src/network/NotificationService.ts"), "utf8");
const matchesSource = fs.readFileSync(path.join(projectDirectory, "../pulumi/services/partidas/index.js"), "utf8");
const matchServiceSource = fs.readFileSync(path.join(projectDirectory, "src/network/MatchService.ts"), "utf8");
const cloudSessionSource = fs.readFileSync(path.join(projectDirectory, "src/network/CloudSession.ts"), "utf8");
const infrastructureSource = fs.readFileSync(path.join(projectDirectory, "../pulumi/__main__.py"), "utf8");
const syncSource = fs.readFileSync(path.join(projectDirectory, "src/network/MatchResultSync.ts"), "utf8");
assert.match(menuSource, /openMultiplayer[\s\S]*?if \(!CloudSession\.current\(\)\)/,
  "visitante não pode abrir a cena multiplayer pelo menu");
assert.match(bootSource, /hasMultiplayerInvite\(\) && CloudSession\.current\(\)/,
  "convite direto também deve exigir sessão autenticada");
assert.match(multiplayerSource, /MatchService\.join/);
assert.match(multiplayerSource, /MatchService\.ready/);
assert.match(syncSource, /MatchService\.finish/);
assert.match(multiplayerSource, /kind: "finish"/);
assert.match(multiplayerSource, /rematch-offer/);
assert.match(multiplayerSource, /rematch-ack/);
assert.match(multiplayerSource, /rematch-accept/);
assert.match(multiplayerSource, /rematch-go/);
assert.match(multiplayerSource, /rematchStillHere/);
assert.match(multiplayerSource, /verifyRematchBeforeTimeout/);
assert.match(multiplayerSource, /onVerifyResult/);
assert.match(multiplayerSource, /inviteForMatch\(this\.match/);
assert.match(multiplayerSource, /matchLocation\(inviteCode, matchId\)/);
assert.match(multiplayerSource, /showRemoteResult/);
assert.match(multiplayerSource, /RESULTADO PROVISÓRIO/);
assert.match(syncSource, /stampRetry/);
assert.match(syncSource, /scheduleEligible/);
assert.match(multiplayerSource, /await resolveSignaling\(/,
  "a sinalização publicada deve ser resolvida antes de abrir o mesh");
assert.doesNotMatch(multiplayerSource, /window\.location\.hostname}\/ws/,
  "produção não pode presumir /ws na origem estática");
assert.match(cloudSessionSource, /body\.signaling/,
  "cloud-config deve fornecer explicitamente o WSS publicado");
assert.match(infrastructureSource, /protocol_type="WEBSOCKET"/);
assert.match(infrastructureSource, /"signaling": endpoints\[1\]/);
assert.match(multiplayerSource, /if \(!this\.backendReady\) return;/,
  "handshake WebRTC deve aguardar prontidão confirmada pelo serviço Partidas");
assert.match(multiplayerSource, /handlePeerConnected[\s\S]*?confirmBackendReady/,
  "prontidão REST só pode ser confirmada depois que o DataChannel abrir");
assert.match(matchServiceSource, /heartbeat\(matchId: string, connected: boolean\)/);
assert.match(matchServiceSource, /observed: Record<string, MatchParticipantResult>/,
  "cada jogador deve confirmar o resultado recebido de cada rival");
assert.match(matchesSource, /revision = :revision AND hostUserId <> :user/,
  "entradas simultâneas devem disputar a mesma revisão da sala");
assert.match(matchesSource, /MATCH_FULL/, "a sala recusa o quinto jogador");
assert.match(matchesSource, /body\.start === true/, "a largada é um pedido explícito do anfitrião");
assert.match(matchesSource, /async function finishMatch/);
assert.match(matchesSource, /resolveStandings/);
assert.match(multiplayerSource, /MatchService\.start/, "o anfitrião larga pelo serviço Partidas");
assert.match(multiplayerSource, /sameParticipants\(/, "a composição da largada precisa bater com a do servidor");
assert.match(matchesSource, /resultStatus = :pending/);
assert.match(matchesSource, /async function recoverMatch/);
assert.match(matchesSource, /RESULT#/,
  "conclusão e abandono devem materializar histórico privado por participante");
assert.match(notificationSceneSource, /this\.ready = false;[\s\S]*?\+\+this\.loadGeneration/,
  "a central deve bloquear interação e invalidar carregamentos de execuções anteriores");
assert.match(notificationServiceSource, /const current = CloudSession\.current\(\);[\s\S]*?current\.profile\.id !== session\.profile\.id/,
  "notificações não podem usar o token de outra conta após troca de sessão");

const plain = (value) => JSON.parse(JSON.stringify(value));
// Placar de 2 a 4 jogadores: independente da ordem de chegada das mensagens.
const rosterModule = loadTypeScriptModule("src/multiplayer/RaceRoster.ts");
const { RaceRoster, FINISH_WINDOW_MS } = rosterModule;
const finishes = { me: { rawTimeMs: 60_000, credits: 0 }, b: { rawTimeMs: 50_000, credits: 2 }, c: { rawTimeMs: 75_000, credits: 4 } };
const inOrder = new RaceRoster("me", ["b", "c", "d"]);
const outOfOrder = new RaceRoster("me", ["b", "c", "d"]);
["b", "me", "c"].forEach((id) => inOrder.recordFinish(id, finishes[id]));
["c", "me", "b"].forEach((id) => outOfOrder.recordFinish(id, finishes[id]));
assert.equal(outOfOrder.deadlineAt(1_000), 1_000 + 50_000 + FINISH_WINDOW_MS,
  "o prazo parte do menor tempo, mesmo que ele chegue por último");
assert.deepEqual(
  plain(outOfOrder.standings().map((entry) => [entry.id, entry.place ?? null])),
  plain(inOrder.standings().map((entry) => [entry.id, entry.place ?? null])),
  "clientes que receberam em ordens diferentes mostram o mesmo placar",
);
assert.equal(outOfOrder.effectiveResult("c"), undefined, "75 s passa do limite de 20 s após os 50 s do primeiro");
assert.equal(outOfOrder.allSettled(), false, "d ainda corre");
outOfOrder.markLeft("d");
assert.equal(outOfOrder.allSettled(), true);
assert.deepEqual(plain(outOfOrder.standings().map((entry) => entry.id)), ["b", "me", "c", "d"]);
assert.equal(outOfOrder.verdictFor("me"), "2º LUGAR");
assert.equal(outOfOrder.verdictFor("b"), "VITÓRIA");
assert.equal(outOfOrder.verdictFor("c"), "DERROTA — DNF");
const submitted = outOfOrder.submission();
assert.deepEqual(plain(submitted.result), { rawTimeMs: 60_000, credits: 0, dnf: false });
assert.deepEqual(plain(submitted.observed.c), { rawTimeMs: null, credits: 0, dnf: true }, "fora do limite vai ao servidor como DNF");
assert.deepEqual(plain(Object.keys(submitted.observed)), ["b", "c", "d"]);

const leftAfterFinish = new RaceRoster("me", ["b"]);
leftAfterFinish.recordFinish("b", { rawTimeMs: 40_000, credits: 0 });
leftAfterFinish.markLeft("b");
leftAfterFinish.recordFinish("me", { rawTimeMs: 45_000, credits: 0 });
assert.equal(leftAfterFinish.standings()[0].id, "b", "quem sai depois de terminar mantém a posição");
assert.equal(leftAfterFinish.verdictFor("me"), "DERROTA");

const tie = new RaceRoster("me", ["b", "c"]);
tie.recordFinish("me", { rawTimeMs: 40_000, credits: 2 });
tie.recordFinish("b", { rawTimeMs: 40_000, credits: 2 });
tie.markDnf("c");
assert.equal(tie.verdictFor("me"), "EMPATE");
tie.expireUnsettled();
assert.equal(tie.allSettled(), true);
const lateDnf = new RaceRoster("me", ["b"]);
lateDnf.markDnf("me");
lateDnf.recordFinish("me", { rawTimeMs: 40_000, credits: 0 });
assert.equal(lateDnf.get("me").result, undefined, "DNF declarado não vira chegada depois");

// peer-state: nome exibido e malha WebRTC de quem envia.
const peerState = { type: "peer-state", protocolVersion: version, ready: true, sentAt: now, name: "Ana", connectedPeers: ["alex-1"] };
assert.equal(protocol.isMultiplayerMessage(peerState), true);
assert.equal(protocol.isMultiplayerMessage({ ...peerState, connectedPeers: ["a", "b", "c", "d"] }), false, "no máximo 3 rivais");
assert.equal(protocol.isMultiplayerMessage({ ...peerState, connectedPeers: ["a", "a"] }), false);
assert.equal(protocol.isMultiplayerMessage({ ...peerState, name: "x".repeat(25) }), false);
assert.equal(protocol.isMultiplayerMessage({ ...peerState, name: "linha\nquebrada" }), false);
assert.equal(protocol.isMultiplayerMessage({ ...peerState, name: "" }), false);
assert.equal(protocol.isMultiplayerMessage({ ...peerState, connectedPeers: undefined }), false);

console.log("Multiplayer: protocolo, placar de 2 a 4, fila de reconexão e renegociação WebRTC OK.");
