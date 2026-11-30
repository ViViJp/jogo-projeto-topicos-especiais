export interface RematchOffer {
  matchId: string;
  inviteCode: string;
  startedAt: number;
}

export interface RematchFlow {
  offer?: RematchOffer;
  acked?: boolean;
  attempts?: number;
  nextSendAt?: number;
  action?: string;
}

export function beginRematch(flow: RematchFlow | null, created: {
  id?: string;
  inviteCode?: string;
  previousMatchId?: string;
} | null, now: number): RematchFlow;

export function onRematchAck(flow: RematchFlow | null, message: { matchId?: string; inviteCode?: string } | null, now: number): RematchFlow;

export function tickRematch(flow: RematchFlow | null, now: number, connected: boolean): RematchFlow;
