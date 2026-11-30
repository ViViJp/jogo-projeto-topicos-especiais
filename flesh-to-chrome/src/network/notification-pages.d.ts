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
  stalls: number,
  pending: boolean,
  progress: boolean,
): { action: "ready" | "continue" | "paused"; stalls: number };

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
): { items: T[]; page: number; cursor: string | null; hops: number; action: "ignore" | "follow" | "paused" | "exhausted" | "show" };
