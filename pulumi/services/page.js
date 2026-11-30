async function collectMatchingPage(load, options) {
  const limit = options.limit;
  const accept = options.accept || (() => true);
  const items = [];
  let start = options.cursor || null;
  while (items.length < limit) {
    const page = await load(start);
    const batch = page.items || [];
    for (let index = 0; index < batch.length; index += 1) {
      const item = batch[index];
      if (accept(item)) items.push(item);
      if (items.length === limit) {
        const nextKey = index < batch.length - 1 ? item.key : (page.lastKey || null);
        return { items, nextKey };
      }
    }
    if (!page.lastKey) return { items, nextKey: null };
    start = page.lastKey;
  }
  return { items, nextKey: null };
}

function encodeCursor(key) {
  if (!key) return null;
  return Buffer.from(JSON.stringify({ pk: key.pk, sk: key.sk })).toString("base64");
}

function decodeCursor(value) {
  if (!value) return { cursor: null, invalid: false };
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64").toString("utf8"));
    if (!parsed || typeof parsed.pk !== "string" || typeof parsed.sk !== "string") {
      return { cursor: null, invalid: true };
    }
    return { cursor: { pk: parsed.pk, sk: parsed.sk }, invalid: false };
  } catch {
    return { cursor: null, invalid: true };
  }
}

module.exports = { collectMatchingPage, encodeCursor, decodeCursor };
