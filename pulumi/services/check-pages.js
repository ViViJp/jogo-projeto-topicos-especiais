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

function conditionalFailure() {
  const error = new Error("conditional");
  error.name = "ConditionalCheckFailedException";
  throw error;
}

class PageDb {
  constructor(items = []) {
    this.items = items.map((item) => ({ ...item }));
  }

  key(value) {
    return `${value.pk}|${value.sk}`;
  }

  find(key) {
    return this.items.find((item) => item.pk === key.pk && item.sk === key.sk);
  }

  async send(commandValue) {
    const input = commandValue.input;
    if (commandValue instanceof GetCommand) return { Item: this.find(input.Key) };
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
      current.readAt = input.ExpressionAttributeValues[":now"];
      return {};
    }
    if (commandValue instanceof QueryCommand) {
      const values = input.ExpressionAttributeValues;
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
      expiresAt: "2026-12-31T00:00:00.000Z",
      ttl: Math.floor(Date.parse("2026-12-31T00:00:00.000Z") / 1000),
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

  console.log("pages ok");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
