import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { fileURLToPath } from "node:url";

const filename = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/multiplayer/IceConfiguration.ts");
const compiled = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  fileName: filename,
}).outputText;
let issued;
let published;
let localRequests = 0;
const module = { exports: {} };
vm.runInNewContext(compiled, {
  module,
  exports: module.exports,
  require: (name) => {
    if (name === "../network/MatchService") return { MatchService: { iceServers: async () => issued } };
    if (name === "../network/CloudSession") return { CloudSession: { iceServers: async () => published } };
    throw new Error(`Dependência inesperada: ${name}`);
  },
  URL,
  AbortController,
  window: { setTimeout: () => 1, clearTimeout() {} },
  fetch: async () => { localRequests++; throw new Error("offline"); },
}, { filename });
const { loadIceConfiguration } = module.exports;
const stun = { urls: ["stun:stun.example:3478"] };
const turn = { urls: ["turn:relay.example:3478"], username: "expira:user", credential: "segredo-temporario" };

issued = { status: "ok", value: [stun, turn] };
published = [stun];
const available = await loadIceConfiguration("wss://signaling.example/ws", "match-1");
assert.equal(available.relayAvailable, true);
assert.equal(available.warning, undefined);
assert.equal(available.configuration.iceServers.length, 2);

issued = { status: "ok", value: [stun] };
const missing = await loadIceConfiguration(undefined, "match-1");
assert.equal(missing.relayAvailable, false);
assert.match(missing.warning, /não configurado/);
assert.equal(missing.diagnostic, "turn-not-configured");

issued = { status: "unauthenticated" };
const authFailure = await loadIceConfiguration(undefined, "match-1");
assert.match(authFailure.warning, /Sessão expirada/);
assert.equal(authFailure.configuration.iceServers.length, 1, "STUN continua disponível");
assert.match(authFailure.diagnostic, /unauthenticated/);

issued = { status: "unauthenticated", code: "FORBIDDEN" };
const forbidden = await loadIceConfiguration(undefined, "match-1");
assert.match(forbidden.warning, /não participa/);
assert.equal(forbidden.relayAvailable, false);

issued = { status: "unavailable", code: "TURN_RATE_LIMIT" };
const limited = await loadIceConfiguration(undefined, "match-1");
assert.match(limited.warning, /Aguarde um minuto/);

issued = { status: "unavailable", code: "NETWORK_ERROR" };
published = [];
const offline = await loadIceConfiguration("wss://signaling.example/ws", "match-1");
assert.equal(localRequests, 1);
assert.equal(offline.configuration, undefined, "WebRTC usa STUN padrão quando todos os provedores falham");
assert.match(offline.warning, /indisponível/);
assert.match(offline.diagnostic, /network-error|Error/);

console.log("ICE/TURN: relay ativo, ausente, falhas de autenticação e fallback visível OK");
