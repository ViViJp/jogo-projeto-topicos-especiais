export interface NotificationPageItem {
  id: string;
  createdAt: string;
}

export interface OpenNotificationCenter {
  page: number;
  nextCursor: null;
  migrationCursor: null;
  migrationAttempts: number;
  loadingPage: boolean;
  emptyHops: number;
}

export function openNotificationCenter(): OpenNotificationCenter;

export function migrationStep(
  attempts: number,
  pending: boolean,
  cursor: string | null,
  previous: string | null,
): { action: "ready" | "continue" | "paused"; attempts: number; cursor: string | null };

export function applyNotificationPage<T extends NotificationPageItem>(
  state: {
    open: boolean;
    items: T[];
    page: number;
    pageSize: number;
    cursor: string | null;
    hops: number;
  },
  page: {
    items?: T[];
    nextCursor?: string | null;
    generation: number;
    currentGeneration: number;
  },
): { items: T[]; page: number; cursor: string | null; hops: number; action: "ignore" | "follow" | "exhausted" | "show" };
