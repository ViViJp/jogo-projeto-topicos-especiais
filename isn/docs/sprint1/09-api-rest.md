# Contrato REST inicial — proposta para ISN

Este documento é o contrato REST. Transporte HTTPS e JSON. As rotas publicadas na HTTP API ficam na raiz, sem o prefixo `/api/v1` que chegou a ser proposto: o handler compara `rawPath` com caminhos como `/me` e `/matches`, e o domínio personalizado não acrescenta prefixo. Rotas ainda descritas como proposta, como cosméticos e ticket de conexão, não estão publicadas. A base usa API Gateway HTTP com integração por microsserviço Lambda. O login publicado é o redirect Cognito com Google quando o provedor está configurado; sem essa configuração, `GET /auth/google/start` responde 503. As outras rotas exigem o JWT authorizer. D03/D07 estão aprovadas; detalhes restantes estão em D04/D06/D08 e no documento 12. Este contrato não especifica o protocolo de sincronização por frame.

## Convenções

- Chamadas privadas usam access token Cognito em `Authorization: Bearer ...`, validado pelo JWT authorizer do HTTP API, com issuer, audiência, expiração e escopo `openid`. ID token não autoriza essas rotas. Cada serviço valida ainda proprietário/participação. Não aceitar identidade declarada no corpo como prova de autenticação. O callback devolve um ticket de uso único; o frontend troca esse ticket por tokens e descarta as credenciais no logout. Não presumir invalidação imediata de todo access token já emitido apenas por limpar sessão local.
- Rotas `/me` operam somente sobre o usuário da sessão; não recebem `userId` arbitrário.
- Erro JSON: `{ "error": { "code": "SAVE_CONFLICT", "message": "A campanha foi alterada em outra sessão.", "requestId": "..." } }`.
- `401`: sessão ausente/expirada; `403`: operação sem permissão; `404`: recurso ausente ou não visível; `409`: conflito de revisão/estado; `422`: dados inválidos; `503`: indisponibilidade. Lista vazia retorna `200` com `items: []`.
- Listagens usam `cursor` e `limit`, com resposta `{items, nextCursor}`; teto de página deve ser fixado na implementação.
- Escritas de campanha enviam `expectedRevision`; criação usa revisão zero. Resposta inclui nova revisão. Reenvio de operação com `operationId` já processado retorna o resultado anterior; reutilização com conteúdo diferente é conflito. Escopo da chave: conta/operação.

## Conta e sessão

| Método e rota | Entrada | Saída / efeitos |
| --- | --- | --- |
| `GET /auth/google/start` | Destino de retorno, aceito só se a origem estiver autorizada no ambiente | Adaptador do serviço Conta: grava um `state` aleatório de uso único e responde `302` para o fluxo Cognito com Google e PKCE. Destino externo é recusado. |
| `GET /auth/google/callback` | Retorno do fluxo Cognito, `state` e cookie da tentativa | Valida `state`, expiração, uso único e a assinatura dos tokens antes de criar a conta. Primeiro cadastro solicita UC07. Responde `302` ao jogo com um ticket, sem token no endereço. |
| `POST /auth/session` | Ticket de uso único | `200` com access token, refresh token e perfil; o ticket não pode ser repetido. |
| `GET /me` | Access token | `200` com `id`, nome e e-mail disponível. |
| `POST /auth/logout` | Sessão | `204`; registra saída e integra encerramento/revogação suportados pelo Cognito; frontend descarta credenciais. Access tokens seguem política de expiração/revogação definida na implementação. |

## Roteamento e responsabilidade

Um HTTP API por ambiente encaminha `/auth/*` e `/me` a Conta; `/me/campaign*` e, se loja implementada, `/me/cosmetics*` a Campanha; `/matches*` e `/me/matches` a Partidas; `/me/notifications*` e `/me/notification-preferences` a Comunicações; `/me/audit-events` a Auditoria. Cada microsserviço possui implantação, IAM e dados próprios. Rotas de início/callback de login não exigem JWT prévio, mas devem validar o fluxo externo. HTTP API é um produto AWS que oferece APIs RESTful; não é obrigação usar o produto comercial REST API.

## Campanha

Todas as rotas de campanha exigem sessão autenticada; sem sessão, responder `401` e não criar registro de campanha. D06: após login, o estado da sessão visitante pode ser vinculado pela rota PUT com `source: guest-import`, respeitando confirmação/conflitos D05. Auditar a importação aceita, sem envio de histórico retroativo de visitante. Antes do login, a campanha existe apenas na sessão do navegador e é perdida ao fechar/recarregar. Cache persistente é exclusivo da conta autenticada; salvar apenas no navegador não confirma gravação na nuvem.

| Método e rota | Entrada | Saída / efeitos |
| --- | --- | --- |
| `GET /me/campaign` | Sessão | `200` com campanha, estado, versão e revisão; `404` sem save. |
| `PUT /me/campaign` | `operationId`, `expectedRevision`, `schemaVersion`, `source`, `state` | Criação `201` ou atualização `200`; validações RN01–RN06 e auditoria da mudança. |
| `POST /me/campaign/reset` | `operationId`, `expectedRevision`, `confirmed: true` | `200` com estado inicial e nova revisão; exige confirmação na UI; preserva cosméticos. |
| `POST /me/campaign/restore-gate` | `operationId`, `expectedRevision` | `200` com o estado pré-Portão, o snapshot preservado e nova revisão; `409` sem snapshot. |

`state` é o objeto definido integralmente em [08-modelagem-de-dados.md](08-modelagem-de-dados.md). `source` distingue `online`, `local-sync` e `guest-import`; não autoriza acesso nem comprova eventos offline. Não enviar créditos transitórios como consolidados. Memória coletada vai para `descent.pendingMemory`; só a conclusão da retirada a transfere para `descent.memories`. Morte, reinício manual ou saída anterior limpam a pendente, sem apagar consolidadas. Ao carregar após saída, normalizar a coleta pendente da sessão anterior antes de retomar/sincronizar; não depender de um pedido enviado durante o fechamento do navegador. Validar a transição conjunta com implantes/corpo. O backend deriva eventos críticos das transições aceitas, em vez de disponibilizar um endpoint público para escrever logs arbitrários.

Exemplo de resposta de uma campanha inicial (identificadores ilustrativos):

```json
{
  "id": "campaign-123",
  "revision": 1,
  "schemaVersion": 1,
  "updatedAt": "2026-09-16T20:00:00Z",
  "state": {
    "phase": "ascent",
    "stageId": "esgoto",
    "resumePoint": { "kind": "start" },
    "checkpointId": null,
    "credits": { "total": 0, "consolidatedIds": [] },
    "implants": [],
    "bodyState": "original-human",
    "gateChoice": null,
    "descent": {
      "step": null,
      "chainStatus": "inactive",
      "memories": [],
      "pendingMemory": null,
      "removals": [],
      "retryUsedByStage": {}
    },
    "ending": null,
    "endings": [],
    "preGateSnapshot": null
  }
}
```

Na atualização, o cliente envia `state` junto de `operationId`, `expectedRevision`, `schemaVersion` e `source`; `id`, `revision` e `updatedAt` da resposta são definidos pelo servidor. IDs/enums acima são uma proposta de serialização; a semântica obrigatória está no modelo. Conflito `409` mantém campanha remota intacta e apresenta resolução ao jogador, conforme D05.

## Cosméticos por conta — escopo opcional, vínculo aprovado D11

Proposta técnica de rotas; aquisição por conta é requisito quando a loja for implementada. Autenticação obrigatória, proprietário derivado da sessão; encaminhar ao serviço Campanha para manter débito/desbloqueio consistentes. Catálogo/preço e origem da compra são validados pelo backend. Não há integração de pagamento real.

| Método e rota | Entrada | Saída / efeitos |
| --- | --- | --- |
| `GET /me/cosmetics` | Sessão | `200`, itens adquiridos pela conta; usados na sincronização entre dispositivos. |
| `POST /me/cosmetics/purchases` | `operationId`, `cosmeticId`; revisão esperada do saldo quando aplicável | `201` após aquisição durável; reenvio idêntico retorna a operação original sem novo débito. Valida saldo/preço e registra débito, item e outbox de forma consistente. |

Sem sessão: `401`; saldo insuficiente ou revisão divergente: erro sem aquisição/débito parcial. Mesma operação com conteúdo diferente: `409`. Falha de rede não confirma compra; consultar propriedade ou repetir a operação original. PUT/reset/restauração de campanha não alteram propriedade dos itens. Conflito entre saves exige respeitar compras já registradas ao reconciliar saldo; nunca importar desbloqueios do cache visitante. Schema de catálogo/saldo e seleção visual serão detalhados na implementação da loja.

## Comunicações e auditoria

| Método e rota | Entrada | Saída / efeitos |
| --- | --- | --- |
| `GET /me/notifications` | Cursor; limite 20 | `200`, notificações próprias não expiradas com categoria, alvo autorizado, data e leitura; D07 define 30 dias. |
| `GET /me/notification-preferences` | Sessão | D07 aprovada: `200`, categorias/canais habilitados. |
| `PATCH /me/notification-preferences` | Preferências e revisão esperada | D07 aprovada: `200`, política atualizada para a própria conta; `409` se revisão divergir. |
| `PATCH /me/notifications/{id}` | `read: true` | `200` com leitura registrada; não altera conteúdo. |
| `GET /me/audit-events` | Paginação; filtro opcional por tipo | `200`, eventos próprios sanitizados. |

Envio de e-mail/notificação é interno e acionado por evento; não há endpoint público para disparo arbitrário. Compra cosmética gera notificação no jogo e não cria entrega de e-mail. Gatilhos, canais, retenção e preferências seguem D07 aprovada no [documento 14](14-salas-e-notificacoes.md); papel administrativo depende de D06.

## Partidas multiplayer — escopo confirmado, contrato técnico proposto

O sistema exige dois usuários autenticados, criação/entrada em salas no backend e resultado/classificação persistidos. As rotas abaixo atendem ao modelo D03 aprovado; D04 cobre a validação da sincronização e autoridade da corrida. Sessão válida é obrigatória em todas as rotas de partida; visitante recebe `401`. D03 define código/link privado no primeiro escopo, sem busca pública de adversários; modelo aprovado no [documento 14](14-salas-e-notificacoes.md).

| Método e rota | Entrada | Saída / efeitos |
| --- | --- | --- |
| `POST /matches` | `operationId` | D03 aprovada: `201`, ID, pista/versão, código/link de convite e expiração do lobby; criador no primeiro slot. |
| `POST /matches/join` | `operationId`, `inviteCode` | D03 aprovada: resolve convite por chave e reserva uma das 3 vagas de convidado (`guestUserIds`); `200` com sala autorizada; sala cheia responde `409 MATCH_FULL`. O convite vale até lotar ou largar; convidado que sai do lobby libera a vaga. Convite inválido/expirado é rejeitado, sem expor detalhes privados. |
| `GET /me/matches` | Cursor; limite 20 | D03 aprovada: `200`, resultados próprios dos últimos 30 dias. |
| `POST /matches/{id}/connection-ticket` | Sessão autenticada; participante autorizado | `201`, ticket de uso único e validade de 2 minutos para abrir o WebSocket. O `$connect` consome o ticket e o vincula ao usuário e à partida. Não registrar o segredo em logs. |
| `POST /matches/{id}/ice-servers` | Sessão de participante; partida em lobby ou corrida | `200`, `iceServers` com STUN e, se a stack tiver TURN, credencial temporária do jogador (TURN REST: usuário `<expira>:<userId>`, HMAC-SHA1). Partida encerrada responde `409`. |
| `POST /matches/{id}/ready` | `operationId`; `start: true` só do anfitrião | `200`, prontidão registrada. Com `start: true`, convidados sem presença recente saem da sala e a corrida inicia somente com 2 a 4 participantes autenticados, prontos e conectados; caso contrário `409 MATCH_NOT_READY` (`403 NOT_HOST` para convidados). |
| `POST /matches/{id}/heartbeat` | `connected` | `200`, renova o lease do participante e informa se o DataChannel está conectado; não inicia a corrida. |
| `POST /matches/{id}/finish` | `operationId`, `result` próprio e `observed` (resultado de cada rival, por `userId`); `observedOpponent` segue aceito no 1v1; ou `disconnect: true` | `200`, armazena uma submissão independente. A classificação só é confirmada quando todas as versões cruzarem; divergências ficam sem vencedor. Tempos abaixo do mínimo da pista são rejeitados. Com `disconnect: true`, a vitória só é gravada depois que o lease de presença do adversário expira. Presença ainda válida responde `409 MATCH_ACTIVE`. Partida já encerrada ou cancelada não é reenviada. |
| `POST /matches/{id}/recover` | `operationId` | Retoma a partida ativa ou encerra com segurança somente quando o lease do adversário expirou. |
| `GET /matches/{id}` | Sessão de participante | `200`, estado e resultado/classificação persistidos se encerrada. |
| `POST /matches/{id}/leave` | `operationId` | `200`; antes da largada, convidado libera a vaga e anfitrião cancela a sala conforme D03. Em corrida 1v1 aplica abandono conforme RN08 (cancelamento nos primeiros 15 s); com 3 ou 4 jogadores quem sai vira DNF e a corrida segue. |

Conforme D03, conhecer o ID não basta: entrada exige convite vigente e sessão; o código é uma credencial compartilhável, não convite nominal. Consumi-lo e reservar vaga/vínculo ativo atomicamente; repetição idempotente não ocupa nova vaga. Rate limit e expiração são validados pelo backend, sem depender da remoção TTL. Somente participantes podem consultar estado privado da partida.

O resultado consultável inclui participantes, tempos bruto/ajustado, créditos, classificação, vencedor ou empate e DNF/abandono, conforme a regra aplicável. Formato dos campos é proposta de contrato; não representa ranking global. No protótipo WebRTC, os clientes participantes relatam as medições observadas, mas não escolhem o vencedor: o serviço valida o vínculo/limites, calcula a classificação e aceita apenas a primeira conclusão transacional. Essa proteção ainda não comprova trajetória legítima nem substitui a autoridade prevista em D04.

REST cobre organização e consulta. WSS é recomendado no [estudo de transportes](13-transporte-multiplayer.md); API Gateway WebSocket é o candidato a hospedagem, condicionado a D04, e cobre largada, entradas/estados sequenciados, checkpoint, coleta, chegada, desconexão e resultado. Cliente não publica unilateralmente vencedor nem tempo final confiável; o mecanismo de validação/autoridade deve ser fechado em D04. Gamepad produz entrada no navegador e usa o mesmo caminho do teclado; não há rota de gamepad no backend.

### Contrato de tempo real proposto — D04

Mensagens têm tipo, versão, partida, geração da conexão e sequência; eventos críticos têm ID para deduplicação. O servidor associa o participante à sessão, valida vínculo/taxa e rejeita eventos antigos. Prever `heartbeat`/`heartbeatAck`, largada com referência temporal, snapshots, marcos, confirmação e resultado. Heartbeat é mensagem de aplicação, não endpoint REST nem prova de legitimidade do gameplay.

Renovar conexão no lobby com novo ticket; confirmar estado/prontidão antes da corrida. Reenvio não duplica chegada/créditos e não reabre resultado. Desconexão confirmada segue RN08; REST permite consultar o resultado após reconectar. Intervalos, schemas, autoridade, mecanismo de verificação de presença e duração máxima estão propostos/pendentes no documento 13.

## Cobertura e limites

Este contrato cobre os recursos nucleares de ISN. Loja opcional tem contrato inicial proposto acima e sincronização por conta aprovada em D11; cronograma e schemas detalhados continuam pendentes. API administrativa depende de D06. A política exata de sessão, limites de payload/taxa, schemas executáveis e transporte multiplayer são detalhamento futuro, não decisões implícitas deste documento.
