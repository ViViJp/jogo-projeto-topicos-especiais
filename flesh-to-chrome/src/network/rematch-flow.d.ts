export interface RematchOffer {
  matchId: string;
  inviteCode: string;
  startedAt: number;
}

export interface RematchFlow {
  role?: "host" | "guest";
  offer?: RematchOffer;
  seen?: boolean;
  seenAt?: number;
  accepted?: boolean;
  guestJoined?: boolean;
  joined?: boolean;
  joining?: boolean;
  moving?: boolean;
  declined?: boolean;
  decision?: "go" | "cancel";
  verifying?: boolean;
  verifyFailures?: number;
  nextVerifyAt?: number;
  unknown?: boolean;
  timedOut?: boolean;
  disconnected?: boolean;
  attempts?: number;
  nextSendAt?: number;
  nextConfirmAt?: number;
  joinedAt?: number;
  action?: string;
  matchId?: string | null;
}

export interface RematchCreated {
  id?: string;
  inviteCode?: string;
  previousMatchId?: string;
}

export function beginRematch(flow: RematchFlow | null, created: RematchCreated | null, now: number): RematchFlow;

export function settleCreatedRematch(
  flow: RematchFlow | null,
  created: RematchCreated | null,
  sceneOpen: boolean,
  now: number,
): RematchFlow;

export function onRematchAck(flow: RematchFlow | null, message: { matchId?: string; inviteCode?: string } | null, now: number): RematchFlow;

export function onRematchAccept(flow: RematchFlow | null, message: { matchId?: string; inviteCode?: string } | null, now: number): RematchFlow;

export function onGuestPresent(flow: RematchFlow | null, match: { id?: string; guestUserId?: string | null; state?: string } | null, now: number): RematchFlow;

export function onVerifyResult(
  flow: RematchFlow | null,
  result: { status: string; match?: { id?: string; guestUserId?: string | null; state?: string } | null } | null,
  now: number,
): RematchFlow;

export function onRematchDecline(flow: RematchFlow | null, message: { matchId?: string; inviteCode?: string } | null): RematchFlow;

export function receiveRematchOffer(flow: RematchFlow | null, message: { matchId?: string; inviteCode?: string } | null, now: number): RematchFlow;

export function noteGuestAccept(flow: RematchFlow | null, now: number): RematchFlow;

export function noteGuestJoined(flow: RematchFlow | null, match: { id?: string; guestUserId?: string | null } | null, now: number): RematchFlow;

export function onRematchGo(flow: RematchFlow | null, message: { matchId?: string; inviteCode?: string } | null): RematchFlow;

export function markRematchMoving(flow: RematchFlow | null): RematchFlow;

export function tickRematch(flow: RematchFlow | null, now: number, connected: boolean): RematchFlow;
