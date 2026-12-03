import { CloudSession } from "../network/CloudSession";
import { MatchService } from "../network/MatchService";

export interface IceConfigurationResult {
  configuration?: RTCConfiguration;
  relayAvailable: boolean;
  warning?: string;
  diagnostic?: string;
}

function hasRelay(servers: RTCIceServer[]): boolean {
  return servers.some((server) => {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    return urls.some((url) => /^turns?:/i.test(url));
  });
}

function fallbackWarning(status: string, code?: string): string {
  if (code === "TURN_RATE_LIMIT") return "Muitas solicitações ICE. Aguarde um minuto para tentar novamente; conexão direta em teste.";
  if (code === "FORBIDDEN") return "Relay negado: você não participa desta partida. Verifique o convite.";
  if (status === "unauthenticated") return "Sessão expirada: relay indisponível. Entre novamente se a conexão falhar.";
  if (status === "conflict" || status === "invalid") {
    return `Credenciais ICE recusadas (${code ?? status}). Tentando conexão direta.`;
  }
  return "Serviço ICE/TURN indisponível. Tentando conexão direta por STUN.";
}

/** A falha da rota autenticada permanece visível mesmo quando o STUN salva a conexão. */
export async function loadIceConfiguration(serverUrl?: string, matchId?: string): Promise<IceConfigurationResult> {
  let warning: string | undefined;
  let diagnostic: string | undefined;
  if (matchId) {
    const issued = await MatchService.iceServers(matchId);
    if (issued.status === "ok" && issued.value?.length) {
      if (hasRelay(issued.value)) return { configuration: { iceServers: issued.value }, relayAvailable: true };
      return {
        configuration: { iceServers: issued.value },
        relayAvailable: false,
        warning: "Relay TURN não configurado nesta stack. Redes restritas podem não conectar.",
        diagnostic: "turn-not-configured",
      };
    }
    warning = fallbackWarning(issued.status, issued.code);
    diagnostic = `match-ice:${issued.status}:${issued.code ?? "sem-codigo"}`;
  }

  const published = await CloudSession.iceServers();
  if (published.length) return { configuration: { iceServers: published }, relayAvailable: hasRelay(published), warning, diagnostic };
  if (!serverUrl) return { relayAvailable: false, warning, diagnostic };

  const configurationUrl = new URL(serverUrl);
  configurationUrl.protocol = configurationUrl.protocol === "wss:" ? "https:" : "http:";
  configurationUrl.pathname = "/ice-config";
  configurationUrl.search = "";
  configurationUrl.hash = "";
  const abortController = new AbortController();
  const timeout = window.setTimeout(() => abortController.abort(), 2500);
  try {
    const response = await fetch(configurationUrl, { signal: abortController.signal });
    if (!response.ok) return { relayAvailable: false, warning, diagnostic: `${diagnostic ?? "local-ice"}:http-${response.status}` };
    const value: unknown = await response.json();
    if (typeof value !== "object" || value === null || !("iceServers" in value) || !Array.isArray(value.iceServers)) {
      return { relayAvailable: false, warning, diagnostic: `${diagnostic ?? "local-ice"}:invalid-response` };
    }
    const servers = value.iceServers as RTCIceServer[];
    return { configuration: { iceServers: servers }, relayAvailable: hasRelay(servers), warning, diagnostic };
  } catch (error) {
    return {
      relayAvailable: false,
      warning: warning ?? "Servidor ICE local indisponível. Tentando STUN padrão.",
      diagnostic: `${diagnostic ?? "local-ice"}:${error instanceof Error ? error.name : "network-error"}`,
    };
  } finally {
    window.clearTimeout(timeout);
  }
}
