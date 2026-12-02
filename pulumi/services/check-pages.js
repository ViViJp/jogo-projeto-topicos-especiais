const assert = require("assert");
const Module = require("module");

function command(name) {
  return { [name]: class { constructor(input) { this.input = input; } } }[name];
}

const GetCommand = command("GetCommand");
const PutCommand = command("PutCommand");
const UpdateCommand = command("UpdateCommand");
const QueryCommand = command("QueryCommand");
const TransactWriteCommand = command("TransactWriteCommand");
const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === "@aws-sdk/client-dynamodb") return { DynamoDBClient: class {} };
  if (request === "@aws-sdk/client-ses") return { SESClient: class {}, SendEmailCommand: command("SendEmailCommand") };
  if (request === "@aws-sdk/lib-dynamodb") {
    return {
      DynamoDBDocumentClient: { from: () => ({ send: async () => ({}) }) },
      GetCommand,
      PutCommand,
      QueryCommand,
      UpdateCommand,
      TransactWriteCommand,
    };
  }
  return originalLoad(request, parent, isMain);
};
const communications = require("./comunicacoes");
const auditoria = require("./auditoria");
Module._load = originalLoad;

// Datas relativas ao relógio real: avisos vencem 30 dias depois de createdAt e comparam com o relógio real.
const DAY_MS = 24 * 60 * 60 * 1000;
const REAL_NOW = Date.now();
const FAR_ISO = new Date(REAL_NOW + 365 * DAY_MS).toISOString();
const recent = (days, hours = 0) => new Date(REAL_NOW - days * DAY_MS + hours * 3_600_000);

let fakeNow = 0;
communications.__test.setClock(() => fakeNow);

function conditionalFailure() {
  const error = new Error("conditional");
  error.name = "ConditionalCheckFailedException";
  throw error;
}

class PageDb {
  constructor(items = []) {
    this.items = items.map((item) => ({ ...item }));
    this.failTransactions = 0;
    this.eventualMisses = 0;
    this.noteQueries = 0;
    this.ops = 0;
    this.latencyMs = 0;
  }

  key(value) {
    return `${value.pk}|${value.sk}`;
  }

  find(key) {
    return this.items.find((item) => item.pk === key.pk && item.sk === key.sk);
  }

  async send(commandValue) {
    const input = commandValue.input;
    this.ops += 1;
    fakeNow += this.latencyMs;
    if (commandValue instanceof GetCommand) {
      if (this.eventualMisses > 0 && input.ConsistentRead !== true) {
        this.eventualMisses -= 1;
        return {};
      }
      return { Item: this.find(input.Key) };
    }
    if (commandValue instanceof PutCommand) {
      if (input.ConditionExpression === "attribute_not_exists(pk)" && this.find(input.Item)) conditionalFailure();
      if (input.ConditionExpression === "preferences.revision = :expected") {
        const current = this.find(input.Item);
        if (!current || current.preferences.revision !== input.ExpressionAttributeValues[":expected"]) conditionalFailure();
      }
      const index = this.items.findIndex((item) => item.pk === input.Item.pk && item.sk === input.Item.sk);
      if (index >= 0) this.items[index] = { ...input.Item };
      else this.items.push({ ...input.Item });
      return {};
    }
    if (commandValue instanceof UpdateCommand) {
      const current = this.find(input.Key);
      if (!current) conditionalFailure();
      if (input.ExpressionAttributeValues[":now"]) current.readAt = input.ExpressionAttributeValues[":now"];
      if (input.ExpressionAttributeValues[":feed"]) current.feedSk = input.ExpressionAttributeValues[":feed"];
      if (input.ExpressionAttributeValues[":v"]) current.v = input.ExpressionAttributeValues[":v"];
      return {};
    }
    if (commandValue instanceof TransactWriteCommand) {
      if (this.failTransactions > 0) {
        this.failTransactions -= 1;
        const error = new Error("cancelled");
        error.name = "TransactionCanceledException";
        throw error;
      }
      const puts = (input.TransactItems || []).map((entry) => entry.Put).filter(Boolean);
      const updates = (input.TransactItems || []).map((entry) => entry.Update).filter(Boolean);
      if (puts.some((put) => put.ConditionExpression && this.find(put.Item))) {
        const error = new Error("cancelled");
        error.name = "TransactionCanceledException";
        throw error;
      }
      if (updates.some((update) => !this.find(update.Key))) {
        const error = new Error("cancelled");
        error.name = "TransactionCanceledException";
        throw error;
      }
      for (const put of puts) this.items.push({ ...put.Item });
      for (const update of updates) {
        const current = this.find(update.Key);
        if (update.ExpressionAttributeValues[":now"]) current.readAt = update.ExpressionAttributeValues[":now"];
        if (update.ExpressionAttributeValues[":feed"]) current.feedSk = update.ExpressionAttributeValues[":feed"];
        if (update.ExpressionAttributeValues[":v"]) current.v = update.ExpressionAttributeValues[":v"];
      }
      return {};
    }
    if (commandValue instanceof QueryCommand) {
      const values = input.ExpressionAttributeValues;
      if (values[":prefix"] === "NOTE#") this.noteQueries += 1;
      let rows = this.items.filter((item) => item.pk === values[":pk"] && item.sk.startsWith(values[":prefix"]));
      rows.sort((left, right) => input.ScanIndexForward === false ? right.sk.localeCompare(left.sk) : left.sk.localeCompare(right.sk));
      if (input.ExclusiveStartKey) {
        const index = rows.findIndex((item) => item.sk === input.ExclusiveStartKey.sk);
        rows = index >= 0 ? rows.slice(index + 1) : rows;
      }
      const limit = input.Limit || rows.length;
      const page = rows.slice(0, limit);
      return {
        Items: page,
        LastEvaluatedKey: rows.length > limit ? { pk: page[page.length - 1].pk, sk: page[page.length - 1].sk } : undefined,
      };
    }
    conditionalFailure();
  }
}

function http(method, path, body, query) {
  return {
    requestContext: {
      requestId: "req-1",
      http: { method },
      authorizer: { jwt: { claims: { sub: "player-1" } } },
    },
    rawPath: path,
    queryStringParameters: query,
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

function preferences(revision, changes = {}) {
  return {
    expectedRevision: revision,
    preferences: {
      categories: { welcome: true, campaign: true, ending: false, match: true, ...changes.categories },
      channels: { game: true, email: false, ...changes.channels },
    },
  };
}

(async () => {
  const notes = [];
  for (let index = 0; index < 25; index += 1) {
    const createdAt = `2026-11-${String(index + 1).padStart(2, "0")}T12:00:00.000Z`;
    const id = `note-${index}`;
    const feedSk = `FEED#${createdAt}#${id}`;
    const item = {
      pk: "player-1",
      id,
      category: "campaign",
      target: "game",
      createdAt,
      readAt: null,
      expiresAt: FAR_ISO,
      ttl: Math.floor(Date.parse(FAR_ISO) / 1000),
    };
    notes.push({ ...item, sk: `NOTE#${id}`, feedSk });
    notes.push({ ...item, sk: feedSk });
  }
  notes.push({
    pk: "player-1",
    sk: "FEED#2026-12-01T00:00:00.000Z#expired",
    id: "expired",
    category: "campaign",
    target: "game",
    createdAt: "2026-12-01T00:00:00.000Z",
    readAt: null,
    expiresAt: "2026-11-01T00:00:00.000Z",
    ttl: 1,
  });
  notes.push({ pk: "player-1", sk: "PREFERENCES", preferences: { revision: 0 } });
  notes.push({ pk: "player-1", sk: "CONTACT", email: "alex@example.com", name: "Alex" });
  const db = new PageDb(notes);
  communications.__test.setClients(db, { send: async () => ({}) });

  const first = await communications.handler(http("GET", "/me/notifications"));
  const firstBody = JSON.parse(first.body);
  assert.equal(first.statusCode, 200);
  assert.equal(firstBody.items.length, 20);
  assert.ok(firstBody.nextCursor);
  assert.equal(firstBody.items.some((item) => item.id === "expired"), false);
  assert.equal(firstBody.items.some((item) => item.id === "PREFERENCES" || item.id === "CONTACT"), false);
  assert.ok(firstBody.items[0].createdAt > firstBody.items[1].createdAt);
  const second = await communications.handler(http("GET", "/me/notifications", undefined, { cursor: firstBody.nextCursor }));
  const secondBody = JSON.parse(second.body);
  assert.equal(second.statusCode, 200);
  assert.equal(secondBody.items.length, 5);
  assert.equal(secondBody.nextCursor, null);
  assert.equal(secondBody.items.some((item) => firstBody.items.some((seen) => seen.id === item.id)), false);
  assert.equal(secondBody.items.at(-1).id, "note-0");

  const marked = await communications.handler(http("PATCH", "/me/notifications/note-24", { read: true }));
  assert.equal(marked.statusCode, 200);
  assert.ok(db.find({ pk: "player-1", sk: "NOTE#note-24" }).readAt);
  assert.ok(db.find({ pk: "player-1", sk: "FEED#2026-11-25T12:00:00.000Z#note-24" }).readAt);
  assert.equal(db.find({ pk: "player-1", sk: "PREFERENCES" }).ttl, undefined);
  assert.equal(db.find({ pk: "player-1", sk: "CONTACT" }).ttl, undefined);

  const valid = preferences(0, { channels: { email: true } });
  const saved = await communications.handler(http("PATCH", "/me/notification-preferences", valid));
  assert.equal(saved.statusCode, 200);
  assert.equal(JSON.parse(saved.body).revision, 1);
  assert.equal(JSON.parse(saved.body).channels.email, true);
  for (const body of [
    { expectedRevision: 1 },
    { expectedRevision: 1, preferences: { channels: { game: true, email: false } } },
    { expectedRevision: 1, preferences: { categories: { welcome: "sim", campaign: true, ending: true, match: true }, channels: { game: true, email: false } } },
    { expectedRevision: 1.5, preferences: valid.preferences },
    { expectedRevision: -1, preferences: valid.preferences },
  ]) {
    const rejected = await communications.handler(http("PATCH", "/me/notification-preferences", body));
    assert.equal(rejected.statusCode, 422, JSON.stringify(body));
  }
  const conflict = await communications.handler(http("PATCH", "/me/notification-preferences", preferences(0)));
  assert.equal(conflict.statusCode, 409);

  const events = [];
  for (let index = 0; index < 25; index += 1) {
    const at = `2026-11-${String(index + 1).padStart(2, "0")}T08:00:00.000Z`;
    events.push({
      pk: "player-1",
      sk: `EVENT#${at}#event-${index}`,
      id: `event-${index}`,
      type: index === 1 || index === 23 ? "campaign.saved" : "match.finished",
      resource: `resource-${index}`,
      result: "ok",
      at,
      correlation: `event-${index}`,
    });
  }
  auditoria.__test.setClients(new PageDb(events));
  const audit = await auditoria.handler(http("GET", "/me/audit-events", undefined, { type: "campaign.saved" }));
  const auditBody = JSON.parse(audit.body);
  assert.equal(audit.statusCode, 200);
  assert.deepEqual(auditBody.items.map((item) => item.id), ["event-23", "event-1"]);
  assert.equal(auditBody.nextCursor, null);
  const auditPage = await auditoria.handler(http("GET", "/me/audit-events"));
  const auditPageBody = JSON.parse(auditPage.body);
  assert.equal(auditPageBody.items.length, 20);
  assert.ok(auditPageBody.nextCursor);
  const auditNext = await auditoria.handler(http("GET", "/me/audit-events", undefined, { cursor: auditPageBody.nextCursor }));
  const auditNextBody = JSON.parse(auditNext.body);
  assert.equal(auditNextBody.items.length, 5);
  assert.equal(auditNextBody.items.some((item) => auditPageBody.items.some((seen) => seen.id === item.id)), false);
  assert.ok(auditPageBody.items[0].at > auditPageBody.items[1].at);
  const foreign = await communications.handler(http("GET", "/me/notifications", undefined, {
    cursor: Buffer.from(JSON.stringify({ pk: "other", sk: "FEED#2026-11-01T00:00:00.000Z#x" })).toString("base64"),
  }));
  assert.equal(foreign.statusCode, 422);
  const wrongKind = await auditoria.handler(http("GET", "/me/audit-events", undefined, {
    cursor: Buffer.from(JSON.stringify({ pk: "player-1", sk: "NOTE#event-1" })).toString("base64"),
  }));
  assert.equal(wrongKind.statusCode, 422);

  const orphanDb = new PageDb([{
    pk: "player-1",
    sk: "NOTE#orphan",
    id: "orphan",
    category: "campaign",
    target: "game",
    createdAt: "2026-11-20T00:00:00.000Z",
    readAt: null,
    expiresAt: FAR_ISO,
  }]);
  communications.__test.setClients(orphanDb, { send: async () => ({}) });
  const healed = JSON.parse((await communications.handler(http("GET", "/me/notifications"))).body);
  assert.equal(healed.items[0].id, "orphan");
  assert.ok(orphanDb.find({ pk: "player-1", sk: "FEED#2026-11-20T00:00:00.000Z#orphan" }));
  assert.equal(orphanDb.find({ pk: "player-1", sk: "NOTE#orphan" }).feedSk, "FEED#2026-11-20T00:00:00.000Z#orphan");

  const failed = new PageDb([]);
  failed.failTransactions = 1;
  communications.__test.setClients(failed, { send: async () => ({}) });
  await assert.rejects(
    () => communications.__test.putNote("player-1", "boom", "campaign", "game", recent(2)),
    (error) => error.name === "NoteMissing",
  );
  assert.equal(failed.items.length, 0, "falha na transação não deixa aviso pela metade");
  await communications.__test.putNote("player-1", "boom", "campaign", "game", recent(2));
  await communications.__test.putNote("player-1", "boom", "campaign", "game", recent(2));
  assert.equal(failed.items.filter((item) => item.sk.startsWith("NOTE#")).length, 1);
  assert.equal(failed.items.filter((item) => item.sk.startsWith("FEED#")).length, 1);

  const legacy = [];
  for (let index = 0; index < 25; index += 1) {
    legacy.push({
      pk: "player-1",
      sk: `NOTE#old-${index}`,
      id: `old-${index}`,
      category: "match",
      target: "game",
      createdAt: `2026-10-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
      readAt: null,
      expiresAt: FAR_ISO,
    });
  }
  legacy.push({
    pk: "player-1",
    sk: "NOTE#legacy-new",
    id: "legacy-new",
    category: "match",
    target: "game",
    createdAt: "2026-11-26T00:00:00.000Z",
    readAt: null,
    expiresAt: FAR_ISO,
  });
  const legacyDb = new PageDb(legacy);
  communications.__test.setClients(legacyDb, { send: async () => ({}) });
  let legacyFirst = JSON.parse((await communications.handler(http("GET", "/me/notifications"))).body);
  let legacyGuard = 0;
  while (legacyFirst.migrationPending && legacyGuard < 10) {
    assert.equal(legacyFirst.nextCursor, null, "sem paginar enquanto a migração está incompleta");
    legacyFirst = JSON.parse((await communications.handler(http("GET", "/me/notifications", undefined, {
      migrationCursor: legacyFirst.migrationCursor,
    }))).body);
    legacyGuard += 1;
  }
  assert.equal(legacyFirst.migrationPending, false);
  const legacySecond = JSON.parse((await communications.handler(http("GET", "/me/notifications", undefined, { cursor: legacyFirst.nextCursor }))).body);
  const legacyIds = [...legacyFirst.items, ...legacySecond.items].map((item) => item.id);
  assert.equal(legacyFirst.items[0].id, "legacy-new");
  assert.equal(new Set(legacyIds).size, 26);
  assert.equal(legacyIds.filter((id) => id.startsWith("old-")).length, 25);
  assert.equal(legacyDb.items.filter((item) => item.sk.startsWith("FEED#")).length, 26);

  const crowded = [];
  for (let index = 0; index < 90; index += 1) {
    const at = new Date(Date.UTC(2026, 0, 1) + index * 60 * 60 * 1000).toISOString();
    crowded.push({
      pk: "player-1",
      sk: `EVENT#${at}#e-${index}`,
      id: `e-${index}`,
      type: index === 0 ? "campaign.saved" : "match.finished",
      resource: "resource",
      result: "ok",
      at,
      correlation: `e-${index}`,
    });
  }
  auditoria.__test.setClients(new PageDb(crowded));
  const limited = JSON.parse((await auditoria.handler(http("GET", "/me/audit-events", undefined, { type: "campaign.saved" }))).body);
  assert.equal(limited.items.length, 0);
  assert.ok(limited.nextCursor);
  const continued = JSON.parse((await auditoria.handler(http("GET", "/me/audit-events", undefined, {
    type: "campaign.saved",
    cursor: limited.nextCursor,
  }))).body);
  assert.deepEqual(continued.items.map((item) => item.id), ["e-0"]);

  const missing = await communications.handler(http("PATCH", "/me/notifications/nao-existe", { read: true }));
  assert.equal(missing.statusCode, 404);
  assert.equal(JSON.parse(missing.body).error.code, "NOT_FOUND");
  assert.equal(legacyDb.items.some((item) => String(item.sk).includes("nao-existe")), false);

  const freshDb = new PageDb([]);
  communications.__test.setClients(freshDb, { send: async () => ({}) });
  await communications.__test.putNote("player-1", "fresh", "match", "game", recent(1));
  freshDb.eventualMisses = 1;
  const freshMarked = await communications.handler(http("PATCH", "/me/notifications/fresh", { read: true }));
  assert.equal(freshMarked.statusCode, 200);
  assert.equal(freshDb.eventualMisses, 1, "marcação usa leitura consistente");
  assert.ok(freshDb.find({ pk: "player-1", sk: "NOTE#fresh" }).readAt);
  assert.ok(freshDb.items.find((item) => item.sk.startsWith("FEED#") && item.id === "fresh").readAt);
  freshDb.failTransactions = 1;
  const raced = await communications.handler(http("PATCH", "/me/notifications/fresh", { read: true }));
  assert.equal(raced.statusCode, 409);
  const [firstMark, secondMark] = await Promise.all([
    communications.handler(http("PATCH", "/me/notifications/fresh", { read: true })),
    communications.handler(http("PATCH", "/me/notifications/fresh", { read: true })),
  ]);
  assert.equal(firstMark.statusCode, 200);
  assert.equal(secondMark.statusCode, 200);

  const many = [];
  for (let index = 0; index < 330; index += 1) {
    many.push({
      pk: "player-1",
      sk: `NOTE#old-${String(index).padStart(4, "0")}`,
      id: `old-${String(index).padStart(4, "0")}`,
      category: "match",
      target: "game",
      createdAt: new Date(Date.UTC(2026, 0, 1) + index * 60 * 60 * 1000).toISOString(),
      readAt: null,
      expiresAt: FAR_ISO,
    });
  }
  const manyDb = new PageDb(many);
  communications.__test.setClients(manyDb, { send: async () => ({}) });
  const interrupted = JSON.parse((await communications.handler(http("GET", "/me/notifications"))).body);
  assert.equal(interrupted.migrationPending, true);
  assert.equal(manyDb.items.filter((item) => item.sk.startsWith("FEED#")).length, 10);
  assert.equal(interrupted.items.length, 10, "a central abre com o que já foi migrado");
  assert.equal(interrupted.nextCursor, null);
  const resumed = JSON.parse((await communications.handler(http("GET", "/me/notifications"))).body);
  assert.equal(resumed.migrationPending, true);
  assert.ok(manyDb.items.filter((item) => item.sk.startsWith("FEED#")).length > 10);
  let pending = resumed;
  let guard = 0;
  while (pending.migrationPending && guard < 60) {
    pending = JSON.parse((await communications.handler(http("GET", "/me/notifications", undefined, {
      migrationCursor: pending.migrationCursor,
    }))).body);
    guard += 1;
  }
  assert.equal(pending.migrationPending, false);
  assert.equal(manyDb.items.filter((item) => item.sk.startsWith("FEED#")).length, 330);
  assert.equal(manyDb.items.filter((item) => item.sk.startsWith("NOTE#")).length, 330);
  const queriesBefore = manyDb.noteQueries;
  const listed = [];
  let cursor = null;
  do {
    const page = JSON.parse((await communications.handler(http("GET", "/me/notifications", undefined, cursor ? { cursor } : undefined))).body);
    assert.equal(page.migrationPending, false);
    listed.push(...page.items.map((item) => item.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(new Set(listed).size, 330);
  assert.equal(listed[0], "old-0329");
  assert.equal(manyDb.noteQueries, queriesBefore, "migração concluída não varre os avisos de novo");

  // Custo por requisição: 40 avisos antigos sem FEED# em um único GET.
  const cost = [];
  for (let index = 0; index < 40; index += 1) {
    cost.push({
      pk: "player-1",
      sk: `NOTE#cost-${String(index).padStart(2, "0")}`,
      id: `cost-${String(index).padStart(2, "0")}`,
      category: "match",
      target: "game",
      createdAt: new Date(Date.UTC(2026, 5, 1) + index * 3_600_000).toISOString(),
      readAt: null,
      expiresAt: FAR_ISO,
    });
  }
  const costDb = new PageDb(cost);
  communications.__test.setClients(costDb, { send: async () => ({}) });
  const costFirst = JSON.parse((await communications.handler(http("GET", "/me/notifications"))).body);
  assert.equal(costFirst.migrationPending, true);
  assert.ok(costDb.ops <= 40, `um GET usa poucas operações (${costDb.ops}); eram 164 para 40 registros`);

  // Latência alta: cada requisição respeita o orçamento de tempo e o progresso é retomado.
  const slow = [];
  for (let index = 0; index < 330; index += 1) {
    slow.push({
      pk: "player-1",
      sk: `NOTE#slow-${String(index).padStart(4, "0")}`,
      id: `slow-${String(index).padStart(4, "0")}`,
      category: "campaign",
      target: "game",
      createdAt: new Date(Date.UTC(2026, 6, 1) + index * 3_600_000).toISOString(),
      readAt: null,
      expiresAt: FAR_ISO,
    });
  }
  const slowDb = new PageDb(slow);
  slowDb.latencyMs = 300;
  communications.__test.setClients(slowDb, { send: async () => ({}) });
  let slowPage = null;
  let slowCursor;
  let requests = 0;
  let worstMs = 0;
  let worstOps = 0;
  let failedOnce = false;
  while (requests < 600) {
    if (!failedOnce && slowDb.items.filter((item) => item.sk.startsWith("FEED#")).length >= 120) {
      slowDb.failTransactions = 1;
      failedOnce = true;
    }
    const startedAt = fakeNow;
    const opsBefore = slowDb.ops;
    const res = await communications.handler(http("GET", "/me/notifications", undefined, slowCursor ? { migrationCursor: slowCursor } : undefined));
    worstMs = Math.max(worstMs, fakeNow - startedAt);
    worstOps = Math.max(worstOps, slowDb.ops - opsBefore);
    requests += 1;
    if (res.statusCode === 503) continue;
    slowPage = JSON.parse(res.body);
    if (!slowPage.migrationPending) break;
    slowCursor = slowPage.migrationCursor;
  }
  assert.equal(failedOnce, true, "uma transação falhou no meio da migração");
  assert.equal(slowPage.migrationPending, false);
  assert.ok(worstMs <= 9_000, `cada requisição fica abaixo do timeout de 10 s (${worstMs} ms)`);
  assert.ok(worstOps < 60, `operações por requisição limitadas (${worstOps})`);
  assert.equal(slowDb.items.filter((item) => item.sk.startsWith("FEED#")).length, 330, "nada duplicado nem perdido");
  slowDb.latencyMs = 0;
  const slowIds = [];
  let slowNext = null;
  do {
    const page = JSON.parse((await communications.handler(http("GET", "/me/notifications", undefined, slowNext ? { cursor: slowNext } : undefined))).body);
    slowIds.push(...page.items.map((item) => item.id));
    slowNext = page.nextCursor;
  } while (slowNext);
  assert.equal(new Set(slowIds).size, 330);
  assert.equal(slowIds[0], "slow-0329");

  // Registro criado pela transação (v: 2) não gera consulta extra na migração.
  const modern = new PageDb([]);
  communications.__test.setClients(modern, { send: async () => ({}) });
  for (let index = 0; index < 15; index += 1) {
    await communications.__test.putNote("player-1", `modern-${index}`, "campaign", "game", recent(2, index));
  }
  modern.ops = 0;
  const modernPage = JSON.parse((await communications.handler(http("GET", "/me/notifications"))).body);
  assert.equal(modernPage.migrationPending, false);
  assert.equal(modernPage.items.length, 15);
  assert.ok(modern.ops <= 6, `migração de registros v2 só consulta (${modern.ops})`);

  // Aviso vencido não é lido nem marcado.
  const expiredNote = new PageDb([{
    pk: "player-1", sk: "NOTE#old", id: "old", category: "match", target: "game",
    createdAt: "2026-01-01T00:00:00.000Z", readAt: null, expiresAt: "2026-02-01T00:00:00.000Z", v: 2,
  }]);
  communications.__test.setClients(expiredNote, { send: async () => ({}) });
  const markExpired = await communications.handler(http("PATCH", "/me/notifications/old", { read: true }));
  assert.equal(markExpired.statusCode, 404);

  console.log("pages ok");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
