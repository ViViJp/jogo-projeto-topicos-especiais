export interface PanelCopy {
  title: string;
  tone: "pending" | "disputed" | "inconclusive" | "cancelled" | "confirmed";
  detail: string;
}

export function resultPanelCopy(match: {
  resultStatus?: string;
  result?: { winnerUserId?: string | null; reason?: string | null } | null;
} | null, userId: string): PanelCopy;

export function outcomeFor(
  result: { winnerUserId?: string | null; standings?: Array<{ userId: string; place: number | null }> } | null | undefined,
  userId: string,
): string;

export function historyVerdict(item: {
  resultStatus?: string;
  result?: { winnerUserId?: string | null; reason?: string | null } | null;
}, userId: string): string;

export function rematchGate(match: { state?: string; resultStatus?: string } | null): { allowed: boolean; reason: string };

export function inviteForMatch(
  match: { inviteCode?: string } | null | undefined,
  context: { rematch?: boolean; urlCode?: string },
): string;

export function matchLocation(inviteCode: string, matchId: string): { room: string | null; match: string };

export function appendHistory<T extends { matchId: string }>(seen: string[], items: T[]): { ids: string[]; items: T[] };
