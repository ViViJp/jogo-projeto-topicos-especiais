# Multiplayer WebRTC: confiança, recuperação e playtest

## Limites de confiança da arquitetura P2P

O multiplayer é cliente-autoritativo: posição, créditos, checkpoint, tempo e
resultado são produzidos pelo navegador de cada jogador e enviados diretamente
aos demais jogadores (mesh WebRTC de até 4 peers). O protocolo rejeita valores malformados ou incompatíveis com a
corrida atual, mas isso **não transforma o outro cliente em uma fonte
confiável**. Um cliente modificado ainda pode simular movimentos possíveis,
omitir mortes ou informar um resultado falso dentro dos limites aceitos.

As proteções atuais têm o objetivo de evitar corrupção acidental, pacotes
atrasados e abusos triviais:

- toda mensagem de jogo informa `protocolVersion`;
- cada largada cria um `raceId`, usado para descartar mensagens de corridas
  anteriores;
- sequências, timestamps, coordenadas, velocidades, créditos e duração têm
  limites explícitos;
- snapshots precisam ser monotônicos em sequência, horário, créditos e
  checkpoint;
- `race-prepare` traz a lista de 2 a 4 participantes (anfitrião primeiro, sem
  repetição) e só é aceito do `hostUserId` do serviço Partidas, com a mesma
  composição registrada no servidor;
- `race-start` só é aceito do anfitrião que preparou a corrida e dentro
  da janela esperada da contagem regressiva;
- snapshots, resultados e DNF só são aceitos de participantes da largada atual;
- `race-finish` precisa ser coerente com o início, o tempo decorrido, o total de
  créditos do mapa e o deadline de 20 segundos;
- SDP, ICE, IDs de sala e peer também são validados antes de chegar ao WebRTC.

O serviço Partidas guarda a composição e a classificação: cada jogador envia o
próprio resultado e o que observou de cada rival (`observed`), e o placar só é
confirmado quando todas as observações concordam; divergências ficam em
`disputed`. Quem sai depois de terminar mantém o resultado observado por todos.

Uma modalidade competitiva com premiação ou ranking exige servidor
autoritativo (ou validação/replay no servidor). O servidor de sinalização atual
apenas encaminha presença, SDP e ICE e não pode certificar o resultado.

## Largada em duas fases

Cada jogador no lobby envia `peer-state` a cada segundo com o nome exibido e os
peers com quem tem DataChannel aberto (`connectedPeers`). O anfitrião é quem
criou a sala (`hostUserId`). Ele só pede a largada quando todos os
participantes do servidor estão prontos e cada um está conectado a todos os
outros; com 4 a largada é automática. O pedido (`POST /matches/{id}/ready` com
`start: true`) é recusado para convidados e quando alguém não está pronto;
convidados sem presença recente saem da sala. Com a partida em `running`, o
anfitrião envia `race-prepare` com a composição do servidor. Cada participante
confere anfitrião, composição e conexões e responde `race-ready`; só quando
todos confirmam é enviado `race-start` com quatro segundos de antecedência.
Quem não voltar à malha em oito segundos larga como ausente (SAIU). A `protocolVersion` passou a 3: clientes antigos (1v1) não entram
na mesma corrida. Preparação e confirmação precisam ter o mesmo
`raceId`. Se qualquer etapa não for concluída em oito segundos, a tentativa é
cancelada, o lobby mostra a falha e uma nova tentativa só pode começar depois de
um pequeno intervalo.

## Reconexão

A reconexão do WebSocket não reaproveita automaticamente os DataChannels:

1. a fila antiga de SDP e ICE é descartada;
2. os `RTCPeerConnection` antigos são fechados sem declarar derrota imediata;
3. uma nova presença dispara negociação completa e cria novos DataChannels;
4. o peer tem dez segundos para se recuperar;
5. após a recuperação, o cliente reenvia largada, snapshot e eventual
   resultado/DNF da corrida atual;
6. se o prazo expirar, a desconexão é definitiva: o jogador aparece como SAIU
   e a corrida segue para os demais; quem já tinha terminado mantém a posição.
   Se todos os adversários saírem antes de alguém terminar, o jogador restante
   vence por abandono depois do lease de presença do servidor. Durante a
   contagem regressiva a corrida é cancelada e ninguém vence; o servidor também
   não concede abandono nos primeiros 15 s após a largada.

O prazo final (20 s) é calculado a partir do **menor** tempo bruto conhecido,
não da ordem de chegada das mensagens, e DNF por prazo é derivado dos tempos:
clientes que recebem os resultados fora de ordem mostram o mesmo placar.

Mensagens antigas que ainda alcancem o cliente são rejeitadas por versão,
`raceId`, sequência e consistência temporal.

## Restauração após morte

O respawn preserva créditos, checkpoint e cronômetro, mas restaura os elementos
mutáveis da pista:

- barricadas destruídas são recriadas por ID;
- o collider antigo é destruído junto da barricada;
- uma restauração repetida nunca cria uma segunda barricada/collider para o
  mesmo ID;
- grupos revelados por scan voltam ao estado oculto;
- barreiras visíveis são letais; quando desativadas por scan, reutilizam as
  zonas existentes, ficam completamente invisíveis e voltam ao estado letal
  visível no respawn, sem recriar corpos físicos;
- ao final da restauração, o runtime verifica quantidade de barricadas,
  colliders ativos, barreiras desativadas e grupos de scan. Uma inconsistência
  gera erro explícito.

## Testes automatizados

Execute na pasta `flesh-to-chrome`:

```bash
npm run test:multiplayer
npm run typecheck
npm run build
npm run validate:assets
```

`test:multiplayer` cobre mensagens válidas e inválidas, versão, IDs, limites de
snapshot, largada, resultado, SDP/ICE e o descarte da fila obsoleta após a
reconexão do WebSocket. O teste também simula a reabertura da sinalização e
confirma que o `RTCPeerConnection` antigo é fechado e substituído por uma nova
negociação.

## Evidência de integração local

Em 5 de novembro de 2026 foi executado um teste com dois Firefox 158 headless,
em perfis isolados, conectados por WebRTC ao servidor local:

| Cenário | Resultado |
| --- | --- |
| Entrada de dois peers na mesma sala | aprovado |
| Handshake `prepare → ready → start` | aprovado |
| Diferença observada entre HUDs após a largada | aproximadamente 70 ms |
| Snapshots, progresso e créditos remotos | aprovado |
| Coleta independente de crédito | aprovado |
| Mortes e respawns repetidos com cronômetro contínuo | aprovado |
| Invariantes de barricadas/colliders/scan após respawn | aprovado |
| Saída abrupta de um peer | aprovado; vitória após a tolerância de 10 s |

Esse teste valida a integração entre dois processos, mas não substitui o teste
em dois dispositivos físicos e redes/NATs distintos.

## Roteiro de aceite de 2 a 4 jogadores

Use dois a quatro dispositivos reais e marque cada item no comentário do PR:

- [ ] todos entram pelo mesmo convite e veem IDs distintos e `JOGADORES n/4`;
- [ ] com 1 jogador não é possível largar; com 2 ou 3 só o anfitrião (★) larga com ENTER / A;
- [ ] o anfitrião não consegue largar enquanto algum jogador ainda está "conectando";
- [ ] um convidado que sai do lobby libera a vaga e outro pode entrar pelo mesmo convite;
- [ ] com 4 jogadores a largada é automática e um 5º recebe "sala cheia";
- [ ] a contagem regressiva só aparece depois de todos confirmarem;
- [ ] todos os cronômetros iniciam juntos;
- [ ] posição, animação, progresso e créditos de cada rival são atualizados (uma cor e uma linha de HUD por rival);
- [ ] cada jogador coleta créditos de forma independente;
- [ ] cada um dos três checkpoints muda o local de respawn;
- [ ] antes e depois de cada checkpoint, destruir/revelar obstáculos e morrer os
      restaura sem objetos sobrepostos nem colisão invisível;
- [ ] tocar uma barreira visível mata; cada scan torna invisível e desativa
      somente a próxima barreira local, e todas voltam após o respawn;
- [ ] interromper a sinalização por menos de dez segundos renegocia os
      DataChannels e mantém a corrida;
- [ ] desconectar um dispositivo por mais de dez segundos marca SAIU e a corrida continua;
      com todos os rivais fora, o restante vence;
- [ ] todos concluem a pista e exibem o mesmo placar (posições, tempos e créditos);
- [ ] quem termina e depois fecha o jogo continua com a posição no placar de todos;
- [ ] fechar todos os rivais durante a contagem mostra "CORRIDA CANCELADA", sem vitória;
- [ ] nomes e cores de cada jogador são os mesmos em todas as telas;
- [ ] revanche: o anfitrião abre, cada rival aceita ou recusa, e a nova sala larga com 2 ou mais;
- [ ] quem passa do limite de 20 segundos após o primeiro a terminar recebe DNF.

Registre navegador, sistema, tipo de rede, uso de STUN/TURN e, se possível,
vídeo ou screenshots dos dois HUDs. Para testar redes diferentes, configure TURN
conforme o README.
