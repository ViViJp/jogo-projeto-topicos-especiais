import { CloudSession } from "./CloudSession";

export interface MatchParticipantResult {
  rawTimeMs: number | null;
  credits: number;
  dnf: boolean;
}

export interface MatchResult {
  winnerUserId: string | null;
  reason: "completed" | "abandon" | "disputed" | "inconclusive";
  finishedAt?: string;
  standings?: Array<MatchParticipantResult & {
    userId: string;
    place: number | null;
    adjustedTimeMs: number | null;
  }>;
}

export interface RemoteMatch {
  id: string;
  state: "lobby" | "running" | "finished" | "cancelled";
  track: string;
  rulesVersion: number;
  lobbyExpiresAt: string;
  hostUserId: string;
  /** Primeiro convidado (compatibilidade com o 1v1). */
  guestUserId: string | null;
  /** Convidados da sala, até 3. */
  guestUserIds?: string[];
  /** Quem saiu da corrida em andamento. */
  departedUserIds?: string[];
  /** Sem presença recente no servidor: saem da sala na largada. */
  absentUserIds?: string[];
  maxParticipants?: number;
  inviteCode?: string;
  ready: Record<string, boolean>;
  result: MatchResult | null;
  resultStatus: "none" | "pending" | "confirmed" | "disputed" | "cancelled" | "expired";
  revision: number;
}

export interface MatchHistoryItem {
  matchId: string;
  at: string;
  result: MatchResult;
  resultStatus: RemoteMatch["resultStatus"];
}

export interface MatchApiResult<T> {
  status: "ok" | "unauthenticated" | "invalid" | "conflict" | "unavailable";
  value?: T;
  code?: string;
}

export class MatchService {
  static operationId(): string {
    return crypto.randomUUID();
  }

  static create(operationId: string, intent?: "rematch"): Promise<MatchApiResult<RemoteMatch>> {
    return MatchService.request("/matches", {
      method: "POST",
      body: JSON.stringify(intent ? { operationId, intent } : { operationId }),
    });
  }

  static join(inviteCode: string, operationId: string): Promise<MatchApiResult<RemoteMatch>> {
    return MatchService.request("/matches/join", {
      method: "POST",
      body: JSON.stringify({ operationId, inviteCode }),
    });
  }

  static read(matchId: string): Promise<MatchApiResult<RemoteMatch>> {
    return MatchService.request(`/matches/${encodeURIComponent(matchId)}`);
  }

  static ready(matchId: string, operationId: string): Promise<MatchApiResult<RemoteMatch>> {
    return MatchService.request(`/matches/${encodeURIComponent(matchId)}/ready`, {
      method: "POST",
      body: JSON.stringify({ operationId }),
    });
  }

  /** Anfitrião: larga com todos os jogadores prontos (2 a 4). */
  static start(matchId: string, operationId: string): Promise<MatchApiResult<RemoteMatch>> {
    return MatchService.request(`/matches/${encodeURIComponent(matchId)}/ready`, {
      method: "POST",
      body: JSON.stringify({ operationId, start: true }),
    });
  }

  /** Participantes da partida segundo o servidor: anfitrião primeiro. */
  static participants(match: RemoteMatch): string[] {
    const guests = match.guestUserIds ?? (match.guestUserId ? [match.guestUserId] : []);
    return [match.hostUserId, ...guests.filter((id) => id && id !== match.hostUserId)];
  }

  static heartbeat(matchId: string, connected: boolean): Promise<MatchApiResult<RemoteMatch>> {
    return MatchService.request(`/matches/${encodeURIComponent(matchId)}/heartbeat`, {
      method: "POST",
      body: JSON.stringify({ connected }),
    });
  }

  static recover(matchId: string, operationId: string): Promise<MatchApiResult<RemoteMatch>> {
    return MatchService.request(`/matches/${encodeURIComponent(matchId)}/recover`, {
      method: "POST",
      body: JSON.stringify({ operationId }),
    });
  }

  static leave(matchId: string, operationId: string): Promise<MatchApiResult<RemoteMatch>> {
    return MatchService.request(`/matches/${encodeURIComponent(matchId)}/leave`, {
      method: "POST",
      body: JSON.stringify({ operationId }),
    });
  }

  /** Resultado próprio e o observado de cada rival (`observed`), ou `observedOpponent` de jobs 1v1 antigos. */
  static finish(
    matchId: string,
    result: MatchParticipantResult,
    observations: { observed: Record<string, MatchParticipantResult> } | { observedOpponent: MatchParticipantResult },
    operationId: string,
  ): Promise<MatchApiResult<RemoteMatch>> {
    return MatchService.request(`/matches/${encodeURIComponent(matchId)}/finish`, {
      method: "POST",
      body: JSON.stringify({ operationId, result, ...observations }),
    });
  }

  static disconnect(matchId: string, operationId: string): Promise<MatchApiResult<RemoteMatch>> {
    return MatchService.request(`/matches/${encodeURIComponent(matchId)}/finish`, {
      method: "POST",
      body: JSON.stringify({ operationId, disconnect: true }),
    });
  }

  static async connectionTicket(matchId: string): Promise<MatchApiResult<string>> {
    const result = await MatchService.request<{ ticket?: string }>(
      `/matches/${encodeURIComponent(matchId)}/connection-ticket`,
      { method: "POST" },
    );
    if (result.status !== "ok" || !result.value?.ticket) {
      return { status: result.status === "ok" ? "unavailable" : result.status, code: result.code };
    }
    return { status: "ok", value: result.value.ticket };
  }

  /** STUN e, se configurado na stack, TURN com credencial temporária deste jogador. */
  static async iceServers(matchId: string): Promise<MatchApiResult<RTCIceServer[]>> {
    const result = await MatchService.request<{ iceServers?: unknown }>(
      `/matches/${encodeURIComponent(matchId)}/ice-servers`,
      { method: "POST" },
    );
    if (result.status !== "ok") return { status: result.status, code: result.code };
    const servers = Array.isArray(result.value?.iceServers) ? result.value.iceServers.filter(isIceServer) : [];
    return servers.length ? { status: "ok", value: servers } : { status: "unavailable" };
  }

  static history(cursor?: string | null): Promise<MatchApiResult<{ items: MatchHistoryItem[]; nextCursor: string | null }>> {
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
    return MatchService.request(`/me/matches${query}`);
  }

  private static async request<T>(path: string, init: RequestInit = {}): Promise<MatchApiResult<T>> {
    const session = CloudSession.current();
    if (!session) return { status: "unauthenticated" };
    const api = await CloudSession.api();
    const current = CloudSession.current();
    if (!api || !current || current.profile.id !== session.profile.id || current.accessToken !== session.accessToken) {
      return { status: "unauthenticated" };
    }
    try {
      const response = await fetch(`${api}${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${session.accessToken}`,
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...init.headers,
        },
      });
      let body: T | { error?: { code?: string } } | undefined;
      try {
        body = await response.json() as T | { error?: { code?: string } };
      } catch {
        body = undefined;
      }
      const after = CloudSession.current();
      if (!after || after.profile.id !== session.profile.id || after.accessToken !== session.accessToken) {
        return { status: "unauthenticated" };
      }
      if (response.ok) return { status: "ok", value: body as T };
      const code = (body as { error?: { code?: string } } | undefined)?.error?.code;
      if (response.status === 401 || response.status === 403) return { status: "unauthenticated", code };
      if (response.status === 409) return { status: "conflict", code };
      if (response.status === 404 || response.status === 422) return { status: "invalid", code };
      return { status: "unavailable", code };
    } catch {
      return { status: "unavailable" };
    }
  }
}

/** Resposta do serviço: só URLs stun:/turn:/turns: e credenciais em texto. */
function isIceServer(value: unknown): value is RTCIceServer {
  if (!value || typeof value !== "object") return false;
  const server = value as { urls?: unknown; username?: unknown; credential?: unknown };
  const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
  if (!urls.length || !urls.every((url) => typeof url === "string" && /^(stun|turns?):\S+$/.test(url))) return false;
  if (server.username !== undefined && typeof server.username !== "string") return false;
  if (server.credential !== undefined && typeof server.credential !== "string") return false;
  return true;
}
