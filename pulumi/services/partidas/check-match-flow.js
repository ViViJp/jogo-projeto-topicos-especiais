// Fluxo do serviço Partidas de 2 a 4 jogadores contra um DynamoDB em memória.
// O fake entende só as expressões que este serviço usa (SET/REMOVE/ADD e
// condições de igualdade/existência); comparações `<` e `OR` não são checadas.
const assert = require("assert");
const Module = require("module");

const store = new Map();
const key = (k) => `${k.pk}|${k.sk}`;
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

function resolvePath(path, names) {
  return path.trim().split(".").map((part) => names?.[part] ?? part);
}
function getPath(item, parts) {
  return parts.reduce((value, part) => (value == null ? undefined : value[part]), item);
}
function setPath(item, parts, value) {
  let target = item;
  for (const part of parts.slice(0, -1)) target = target[part] ??= {};
  target[parts.at(-1)] = value;
}
function removePath(item, parts) {
  const parent = getPath(item, parts.slice(0, -1));
  if (parent) delete parent[parts.at(-1)];
}

function conditionHolds(item, expression, names, values) {
  if (!expression) return true;
  return expression.split(/\s+AND\s+/).every((rawTerm) => {
    const trimmed = rawTerm.trim();
    const term = trimmed.startsWith("(") && trimmed.endsWith(")") ? trimmed.slice(1, -1) : trimmed;
    if (/\sOR\s|[<>]\s/.test(term) && !/<>/.test(term)) return true;
    const notExists = term.match(/^attribute_not_exists\((.+)\)$/);
    if (notExists) return item === undefined || getPath(item, resolvePath(notExists[1], names)) === undefined;
    const exists = term.match(/^attribute_exists\((.+)\)$/);
    if (exists) return item !== undefined && getPath(item, resolvePath(exists[1], names)) !== undefined;
    const equality = term.match(/^(.+?)\s*(=|<>)\s*(:\w+)$/);
    if (!equality) throw new Error(`condição não suportada pelo fake: ${term}`);
    if (item === undefined) return false;
    const actual = getPath(item, resolvePath(equality[1], names));
    const same = JSON.stringify(actual) === JSON.stringify(values[equality[3]]);
    return equality[2] === "=" ? same : !same;
  });
}

function applyUpdate(item, expression, names, values) {
  const clauses = expression.split(/\b(SET|REMOVE|ADD)\b/).map((part) => part.trim()).filter(Boolean);
  for (let index = 0; index < clauses.length; index += 2) {
    const [kind, body] = [clauses[index], clauses[index + 1]];
    for (const action of body.split(",").map((part) => part.trim())) {
      if (kind === "REMOVE") {
        removePath(item, resolvePath(action, names));
      } else if (kind === "ADD") {
        const [path, value] = action.split(/\s+/);
        const parts = resolvePath(path, names);
        setPath(item, parts, (getPath(item, parts) || 0) + values[value]);
      } else {
        const [path, valueExpression] = action.split(/\s*=\s*/);
        const increment = valueExpression.match(/^(.+?)\s*\+\s*(:\w+)$/);
        const value = increment
          ? (getPath(item, resolvePath(increment[1], names)) || 0) + values[increment[2]]
          : clone(values[valueExpression]);
        setPath(item, resolvePath(path, names), value);
      }
    }
  }
}

function failure(name) {
  return Object.assign(new Error(name), { name });
}

function run(kind, input) {
  const current = store.get(key(input.Key || input.Item));
  if (!conditionHolds(current, input.ConditionExpression, input.ExpressionAttributeNames, input.ExpressionAttributeValues)) {
    return failure("ConditionalCheckFailedException");
  }
  return () => {
    if (kind === "Put") store.set(key(input.Item), clone(input.Item));
    if (kind === "Delete") store.delete(key(input.Key));
    if (kind === "Update") {
      const item = current ? clone(current) : { ...input.Key };
      applyUpdate(item, input.UpdateExpression, input.ExpressionAttributeNames, input.ExpressionAttributeValues);
      store.set(key(input.Key), item);
    }
  };
}

class Command {
  constructor(input) { this.input = input; }
}
const commands = Object.fromEntries(
  ["GetCommand", "PutCommand", "DeleteCommand", "QueryCommand", "UpdateCommand", "TransactWriteCommand"]
    .map((name) => [name, class extends Command { get kind() { return name; } }]),
);
const client = {
  async send(command) {
    const { input } = command;
    if (command.kind === "GetCommand") return { Item: clone(store.get(key(input.Key))) };
    if (command.kind === "QueryCommand") return { Items: [] };
    if (command.kind === "TransactWriteCommand") {
      const seen = new Set();
      const steps = input.TransactItems.map((entry) => {
        const [kind, body] = Object.entries(entry)[0];
        const itemKey = key(body.Key || body.Item);
        if (seen.has(itemKey)) throw new Error(`transação repete o item ${itemKey}`);
        seen.add(itemKey);
        return run(kind, body);
      });
      if (steps.some((step) => step instanceof Error)) throw failure("TransactionCanceledException");
      steps.forEach((step) => step());
      return {};
    }
    const step = run(command.kind.replace("Command", ""), input);
    if (step instanceof Error) throw step;
    step();
    return {};
  },
};

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === "@aws-sdk/client-dynamodb") return { DynamoDBClient: class {} };
  if (request === "@aws-sdk/lib-dynamodb") return { DynamoDBDocumentClient: { from: () => client }, ...commands };
  return originalLoad(request, parent, isMain);
};
process.env.TABLE_NAME = "partidas-test";
const { handler } = require("./index");
Module._load = originalLoad;

let operation = 0;
async function call(userId, method, rawPath, body) {
  const out = await handler({
    rawPath,
    requestContext: { requestId: "test", http: { method }, authorizer: { jwt: { claims: { sub: userId } } } },
    body: body === undefined ? undefined : JSON.stringify(body.operationId === null ? body : { operationId: `op-${++operation}`, ...body }),
  });
  return { status: out.statusCode, body: out.body ? JSON.parse(out.body) : null };
}
const meta = (id) => store.get(`MATCH#${id}|META`);
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const result = (rawTimeMs, credits) => (rawTimeMs === null
  ? { rawTimeMs: null, credits, dnf: true }
  : { rawTimeMs, credits, dnf: false });

async function lobbyOf(host, guests) {
  const created = await call(host, "POST", "/matches", {});
  assert.equal(created.status, 201);
  for (const guest of guests) {
    const joined = await call(guest, "POST", "/matches/join", { inviteCode: created.body.inviteCode });
    assert.equal(joined.status, 200, `${guest} entra na sala`);
  }
  return created.body;
}

async function startRace(match, players) {
  for (const player of players) {
    assert.equal((await call(player, "POST", `/matches/${match.id}/ready`, {})).status, 200);
  }
  const started = await call(players[0], "POST", `/matches/${match.id}/ready`, { start: true });
  assert.equal(started.status, 200, "o anfitrião larga");
  assert.equal(started.body.state, "running");
  meta(match.id).startedAt = ago(120_000);
  return started.body;
}

function observedBy(self, results) {
  return Object.fromEntries(Object.entries(results).filter(([id]) => id !== self));
}

(async () => {
  // Sala de 4: o quinto é recusado, uma saída reabre a vaga.
  const room = await lobbyOf("h", ["g1", "g2", "g3"]);
  assert.deepEqual(meta(room.id).guestUserIds, ["g1", "g2", "g3"]);
  const fifth = await call("g4", "POST", "/matches/join", { inviteCode: room.inviteCode });
  assert.notEqual(fifth.status, 200, "o quinto jogador não entra");
  assert.equal((await call("g3", "POST", `/matches/${room.id}/leave`, {})).status, 200);
  assert.equal(meta(room.id).state, "lobby", "convidado saindo não fecha a sala");
  assert.deepEqual(meta(room.id).guestUserIds, ["g1", "g2"]);
  assert.equal(store.has("USER#g3|ACTIVE"), false, "quem saiu pode entrar em outra sala");
  assert.equal((await call("g4", "POST", "/matches/join", { inviteCode: room.inviteCode })).status, 200, "a vaga reaberta aceita outro");

  // ICE: STUN para todos; TURN temporário só quando configurado, e só para participantes.
  const stunOnly = await call("g1", "POST", `/matches/${room.id}/ice-servers`);
  assert.equal(stunOnly.status, 200);
  assert.equal(stunOnly.body.iceServers.length, 1, "sem TURN configurado, só STUN");
  process.env.TURN_URLS = "turn:turn.exemplo.com:3478";
  process.env.TURN_SECRET = "segredo";
  const relayed = await call("g1", "POST", `/matches/${room.id}/ice-servers`);
  assert.match(relayed.body.iceServers[1].username, /^\d+:g1$/, "credencial TURN atrelada ao jogador");
  assert.equal((await call("intruso", "POST", `/matches/${room.id}/ice-servers`)).status, 403);
  for (let request = 0; request < 10; request++) {
    assert.equal((await call("g1", "POST", `/matches/${room.id}/ice-servers`)).status, 200);
  }
  const limited = await call("g1", "POST", `/matches/${room.id}/ice-servers`);
  assert.equal(limited.status, 429, "credenciais ICE têm limite por jogador e minuto");
  assert.equal(limited.body.error.code, "TURN_RATE_LIMIT");
  delete process.env.TURN_URLS;
  delete process.env.TURN_SECRET;

  // Largada: só o anfitrião, e só com todos prontos.
  for (const player of ["h", "g1", "g2"]) await call(player, "POST", `/matches/${room.id}/ready`, {});
  assert.equal((await call("g1", "POST", `/matches/${room.id}/ready`, { start: true })).status, 403, "convidado não larga");
  const early = await call("h", "POST", `/matches/${room.id}/ready`, { start: true });
  assert.equal(early.status, 409, "jogador ainda não pronto segura a largada");
  assert.equal(early.body.error.code, "MATCH_NOT_READY");
  await call("g4", "POST", `/matches/${room.id}/ready`, {});
  const started = await call("h", "POST", `/matches/${room.id}/ready`, { start: true });
  assert.equal(started.body.state, "running");
  assert.deepEqual(started.body.guestUserIds, ["g1", "g2", "g4"]);
  meta(room.id).startedAt = ago(120_000);

  // Quatro resultados consistentes confirmam o placar inteiro.
  const final4 = { h: result(52_000, 2), g1: result(50_000, 0), g2: result(60_000, 5), g4: result(null, 3) };
  for (const player of ["h", "g1", "g2"]) {
    const sent = await call(player, "POST", `/matches/${room.id}/finish`, { result: final4[player], observed: observedBy(player, final4) });
    assert.equal(sent.body.resultStatus, "pending");
  }
  const lastFinish = await call("g4", "POST", `/matches/${room.id}/finish`, { result: final4.g4, observed: observedBy("g4", final4) });
  assert.equal(lastFinish.body.resultStatus, "confirmed");
  assert.deepEqual(lastFinish.body.result.standings.map((entry) => [entry.userId, entry.place]), [
    ["g1", 1], ["h", 2], ["g2", 3], ["g4", null],
  ]);
  assert.equal(["h", "g1", "g2", "g4"].every((id) => !store.has(`USER#${id}|ACTIVE`)), true);
  assert.equal((await call("h", "POST", `/matches/${room.id}/ice-servers`)).status, 409, "partida encerrada não emite credencial");
  assert.equal(["h", "g1", "g2", "g4"].every((id) => [...store.keys()].some((k) => k.startsWith(`USER#${id}|RESULT#`))), true,
    "todos recebem a partida no histórico");

  // Três jogadores: um sai no meio e a corrida continua para os outros dois.
  const trio = await lobbyOf("a", ["b", "c"]);
  await startRace(trio, ["a", "b", "c"]);
  const departed = await call("c", "POST", `/matches/${trio.id}/leave`, {});
  assert.equal(departed.body.state, "running", "saída com 3 jogadores não encerra a corrida");
  assert.deepEqual(departed.body.departedUserIds, ["c"]);
  assert.equal(store.has("USER#c|ACTIVE"), false);
  const final3 = { a: result(45_000, 1), b: result(47_000, 0), c: result(null, 0) };
  await call("a", "POST", `/matches/${trio.id}/finish`, { result: final3.a, observed: observedBy("a", final3) });
  const trioDone = await call("b", "POST", `/matches/${trio.id}/finish`, { result: final3.b, observed: observedBy("b", final3) });
  assert.equal(trioDone.body.resultStatus, "confirmed");
  assert.equal(trioDone.body.result.winnerUserId, "a");
  assert.equal((await call("c", "POST", `/matches/${trio.id}/finish`, { result: result(40_000, 0), observed: {} })).status, 200,
    "partida encerrada responde com o placar final");

  // Divergência entre observações vira disputa.
  const duo = await lobbyOf("x", ["y"]);
  await startRace(duo, ["x", "y"]);
  await call("x", "POST", `/matches/${duo.id}/finish`, { result: result(40_000, 0), observed: { y: result(41_000, 0) } });
  const disputed = await call("y", "POST", `/matches/${duo.id}/finish`, { result: result(39_000, 0), observed: { x: result(40_000, 0) } });
  assert.equal(disputed.body.resultStatus, "disputed");

  // Dois, três e quatro corredores: a primeira saída na janela inicial cancela
  // a partida inteira, sem classificação nem histórico para ninguém.
  for (const size of [2, 3, 4]) {
    const players = Array.from({ length: size }, (_, index) => `count-${size}-${index}`);
    const countdown = await lobbyOf(players[0], players.slice(1));
    await startRace(countdown, players);
    meta(countdown.id).startedAt = ago(3_000);
    const quit = await call(players.at(-1), "POST", `/matches/${countdown.id}/leave`, {});
    assert.equal(quit.body.state, "cancelled", `${size} jogadores: a contagem cancela`);
    assert.equal(quit.body.result, null, `${size} jogadores: ninguém vence`);
    assert.equal(quit.body.resultStatus, "cancelled");
    assert.equal(meta(countdown.id).result, null);
    for (const player of players) {
      assert.equal(store.has(`USER#${player}|ACTIVE`), false, `${size} jogadores: vínculo liberado`);
      assert.equal([...store.values()].some((item) => item.pk === `USER#${player}` && item.sk.startsWith("RESULT#") && item.matchId === countdown.id), false,
        `${size} jogadores: sem histórico`);
    }
    assert.equal([...store.values()].some((item) => item.pk === `MATCH#${countdown.id}` && item.type === "match.cancelled"), true);
  }

  // Depois da janela inicial, até uma sala cheia continua para os demais.
  const lateFour = await lobbyOf("late-h", ["late-a", "late-b", "late-c"]);
  await startRace(lateFour, ["late-h", "late-a", "late-b", "late-c"]);
  const laterLeave = await call("late-c", "POST", `/matches/${lateFour.id}/leave`, {});
  assert.equal(laterLeave.body.state, "running");
  assert.equal(laterLeave.body.resultStatus, "pending");
  assert.deepEqual(laterLeave.body.departedUserIds, ["late-c"]);

  // Recuperação com todos os rivais ausentes: cancela na largada, premia depois.
  const solo = await lobbyOf("r", ["s", "t"]);
  await startRace(solo, ["r", "s", "t"]);
  meta(solo.id).presence.s.lastSeenAt = ago(60_000);
  meta(solo.id).presence.t.lastSeenAt = ago(60_000);
  meta(solo.id).presence.r.lastSeenAt = ago(1_000);
  const award = await call("r", "POST", `/matches/${solo.id}/recover`, {});
  assert.equal(award.body.result.winnerUserId, "r");
  assert.equal(award.body.result.reason, "abandon");

  // Partida 1v1 antiga (guestUserId + observedOpponent) continua fechando.
  const legacy = await lobbyOf("l1", []);
  const legacyMeta = meta(legacy.id);
  Object.assign(legacyMeta, {
    guestUserId: "l2", state: "running", startedAt: ago(120_000),
    ready: { l1: true, l2: true }, presence: { l1: { lastSeenAt: ago(1_000) }, l2: { lastSeenAt: ago(1_000) } },
  });
  store.set("USER#l2|ACTIVE", { pk: "USER#l2", sk: "ACTIVE", matchId: legacy.id });
  await call("l1", "POST", `/matches/${legacy.id}/finish`, { result: result(40_000, 0), observedOpponent: result(42_000, 0) });
  const legacyDone = await call("l2", "POST", `/matches/${legacy.id}/finish`, { result: result(42_000, 0), observedOpponent: result(40_000, 0) });
  assert.equal(legacyDone.body.resultStatus, "confirmed");
  assert.equal(legacyDone.body.result.winnerUserId, "l1");

  console.log("match flow: sala de 4, saída no lobby, largada, placar, abandono inicial 2/3/4, saída posterior, disputa e 1v1 legado OK");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
