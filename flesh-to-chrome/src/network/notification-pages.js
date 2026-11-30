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

const MAX_STALLS = 3;

/**
 * A migração continua enquanto o servidor avança. O progresso fica salvo no
 * servidor; só rodadas seguidas sem avanço pausam a busca em segundo plano.
 */
function migrationStep(stalls, pending, progress) {
  if (!pending) return { action: "ready", stalls: 0 };
  if (progress) return { action: "continue", stalls: 0 };
  const next = stalls + 1;
  return { action: next >= MAX_STALLS ? "paused" : "continue", stalls: next };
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
    // Com cursor novo, só as tentativas automáticas acabaram: o usuário pode continuar.
    if (cursor && cursor !== state.cursor) {
      return { items, page: pageIndex, cursor, hops: 0, action: "paused" };
    }
    // Sem cursor, ou cursor repetido, a paginação realmente acabou.
    return { items, page: pageIndex, cursor: null, hops: 0, action: "exhausted" };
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
