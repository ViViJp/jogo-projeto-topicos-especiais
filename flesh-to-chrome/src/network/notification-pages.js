function openNotificationCenter() {
  return {
    page: 0,
    nextCursor: null,
    migrationCursor: null,
    migrationAttempts: 0,
    loadingPage: false,
    emptyHops: 0,
  };
}

function migrationStep(attempts, pending, cursor, previous) {
  if (!pending) return { action: "ready", attempts: 0, cursor: null };
  if (!cursor || cursor === previous) return { action: "paused", attempts, cursor: cursor || previous || null };
  return { action: "continue", attempts: attempts + 1, cursor };
}

function applyNotificationPage(state, page) {
  if (!state.open || page.generation !== page.currentGeneration) {
    return {
      items: state.items,
      page: state.page,
      cursor: state.cursor,
      hops: state.hops,
      action: "ignore",
    };
  }
  const known = new Set(state.items.map((item) => item.id));
  const items = state.items.slice();
  for (const item of page.items || []) {
    if (!item?.id || known.has(item.id)) continue;
    known.add(item.id);
    items.push(item);
  }
  items.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  const added = items.length - state.items.length;
  const cursor = page.nextCursor || null;
  if (added === 0) {
    const hops = state.hops + 1;
    if (cursor && cursor !== state.cursor && hops < 3) {
      return { items, page: state.page, cursor, hops, action: "follow" };
    }
    const start = state.page * state.pageSize;
    const visible = items.slice(start, start + state.pageSize);
    const pageIndex = visible.length === 0 && state.page > 0 ? state.page - 1 : state.page;
    return { items, page: pageIndex, cursor, hops: 0, action: "exhausted" };
  }
  return {
    items,
    page: Math.floor(state.items.length / state.pageSize),
    cursor,
    hops: 0,
    action: "show",
  };
}

module.exports = { applyNotificationPage, migrationStep, openNotificationCenter };
