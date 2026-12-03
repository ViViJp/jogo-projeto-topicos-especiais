# Flesh to Chrome

Auto-runner 2D cyberpunk (projeto acadêmico). **Há um único jogo** neste repositório.

## Como rodar

A aplicação oficial fica em `flesh-to-chrome/` (TypeScript + Phaser 4 + Parcel).

### Pela raiz do repositório

Os scripts da raiz encaminham os comandos para o projeto principal:

```bash
npm install
npm run dev
```

Outros comandos disponíveis na raiz: `npm run build`, `npm run typecheck`,
`npm run validate:assets`, `npm run test:gameplay`, `npm run test:narrative`, `npm run test:multiplayer`
e `npm start`. Para executar toda a validação automatizada, use:

```bash
npm test
```

### Diretamente na pasta do jogo

```bash
cd flesh-to-chrome
npm install
npm run dev
```

## Papéis do time

| Pessoa | Foco |
| --- | --- |
| **João Pedro** | Arte 2D / UI / áudio → `flesh-to-chrome/src/assets/` |
| **Victor Blum** | Game / level design → mapas Tiled em `flesh-to-chrome/src/assets/maps/` |
| **Vitor Nascimento (Motoca)** | Phaser / integração → código em `flesh-to-chrome/src/` (carregar tilemaps, física, cenas) |

## Assets

- Sprites, tiles, áudio e mapas: [`flesh-to-chrome/src/assets/`](flesh-to-chrome/src/assets/)
- Mapa Fase 1 (blockout Victor): [`flesh-to-chrome/src/assets/maps/esgoto/fase-1.tmj`](flesh-to-chrome/src/assets/maps/esgoto/fase-1.tmj)
- Integração Phaser do mapa: issue [#15](https://github.com/ViViJp/jogo-projeto-topicos-especiais/issues/15) (Motoca)
- Docs: [`gdd.md`](gdd.md), [`levelDesign.md`](levelDesign.md), [`Cyberpunk.md`](Cyberpunk.md)
- Contrato Tiled ↔ Phaser: [`flesh-to-chrome/docs/TILED_PHASER_CONTRACT.md`](flesh-to-chrome/docs/TILED_PHASER_CONTRACT.md)
- Roteiro e resultados de gameplay: [`flesh-to-chrome/docs/GAMEPLAY_HAZARDS_PLAYTEST.md`](flesh-to-chrome/docs/GAMEPLAY_HAZARDS_PLAYTEST.md)
- Roteiro do fluxo narrativo: [`flesh-to-chrome/docs/NARRATIVE_FLOW_PLAYTEST.md`](flesh-to-chrome/docs/NARRATIVE_FLOW_PLAYTEST.md)

## O que **não** é o jogo

A pasta `src/` na raiz (Vite + Phaser 3) foi **removida** — era um segundo protótipo paralelo. Não recriar um app jogável na raiz.

## Referências

Direção: GDD + estética **cyberpunk** (ascensão social / Glitch City). Level design e playtest de pulos usam o mapa do Victor integrado no `flesh-to-chrome` (responsabilidade do Motoca).

## Multiplayer WebRTC (experimental)

O menu já expõe um lobby técnico com topologia WebRTC NxN: cada participante
abre um `RTCPeerConnection` e um DataChannel direto para cada outro participante.
A sinalização usa um servidor WebSocket apenas para presença, SDP e candidatos
ICE; o estado do jogo continua trafegando diretamente entre os dispositivos.

### Teste entre dispositivos na mesma rede

```bash
npm run dev:multiplayer
```

O comando inicia o jogo em `0.0.0.0:1234` e a sinalização em `0.0.0.0:8080`.
O terminal mostra um endereço como `http://192.168.1.10:1234`: abra exatamente
esse endereço nos dois dispositivos, entre em **Multiplayer** no primeiro e use
o botão de copiar convite. As portas 1234 e 8080 precisam estar liberadas no
firewall da máquina que executa o projeto.

O cliente deduz `ws://<host-do-jogo>:8080/ws`. Outro servidor pode ser escolhido
com `?signal=wss%3A%2F%2Fmeu-dominio%2Fws`. Para testar somente entre abas, use
`?signal=local` (o multiplayer continua exigindo login, uma conta por aba/perfil).

### Redes diferentes e TURN

O STUN público configurado atende conexões diretas compatíveis. Para redes com
NAT simétrico ou bloqueio de P2P, configure um relay TURN antes de iniciar:

```bash
TURN_URL=turn:turn.exemplo.com:3478 \
TURN_USERNAME=usuario \
TURN_CREDENTIAL=segredo \
npm run dev:multiplayer
```

O servidor publica essa configuração em `/ice-config`. Na nuvem, o TURN é
configurado na stack e cada jogador recebe credencial temporária (veja
"Especificações para 4 jogadores na mesma sala" abaixo); no servidor local,
exponha jogo e WebSocket com HTTPS/WSS por um proxy reverso. O servidor limita cada sala a 4 jogadores por
padrão; altere com `MAX_PEERS_PER_ROOM` sabendo que um mesh NxN cresce
quadraticamente (o jogo nunca larga com mais de 4).

### Corrida jogável

A pista multiplayer usa o mapa Tiled próprio
`flesh-to-chrome/src/assets/maps/multiplayer/multiplayer-race.tmj`, derivado da
Fase 5 e estendido no lugar do trecho contemplativo/Portão. Ela é independente
da campanha e dura aproximadamente 120 s.
A corrida aceita de 2 a 4 jogadores autenticados: com pelo menos 2 na sala e
todos conectados entre si, o anfitrião (quem criou a sala) larga com ENTER / A;
com 4 a largada é automática. O serviço Partidas registra a composição e
confirma o placar por consenso entre os participantes.
Todos começam com os quatro implantes, têm cópias próprias dos 20
créditos e não colidem entre si. Há um checkpoint central; morrer mantém os
créditos coletados e não interrompe o cronômetro. Quando o primeiro termina, os
demais recebem 20 s antes do DNF; o placar final ordena todos os corredores. O resultado usa `tempo bruto - 0,5 s por crédito`, com
bônus máximo de 10 s, e aplica os desempates de créditos e tempo bruto do GDD.
Direção: GDD + estética **cyberpunk** (ascensão social / Glitch City). Level design e playtest de pulos usam os mapas de referência integrados ao runtime em `flesh-to-chrome/src/assets/`.

### Especificações para 4 jogadores na mesma sala

**Jogadores**

- 2 a 4 pessoas, **cada uma com a própria conta Google** (login pelo Cognito);
  a mesma conta não ocupa duas vagas.
- Quem cria a sala é o anfitrião (★) e envia o convite para até 3 pessoas; o
  5º recebe "sala cheia". O convite vale até lotar ou largar.
- O anfitrião larga com ENTER / A quando todos aparecem como "pronto"; com 4 a
  largada é automática.
- Navegador de desktop atual com WebRTC (Chrome, Edge ou Firefox). Abas abertas
  numa versão antiga do jogo precisam ser recarregadas (protocolo P2P v3).

**Rede**

- A corrida é uma malha P2P: com 4 jogadores cada navegador mantém 3 conexões
  (6 no total), e **a largada exige todas abertas**.
- STUN resolve redes domésticas comuns. Com qualquer jogador em NAT simétrico
  ou rede que bloqueia P2P (4G/5G, empresa, universidade), é preciso **TURN**;
  sem ele, aquele par não conecta e a sala não larga.
- Tráfego por jogador: cerca de 15 snapshots/s para cada rival, perto de
  110 kbit/s de subida e de descida com 4 jogadores. Passando tudo pelo TURN,
  uma sala cheia usa menos de 1 Mbit/s no servidor de relay.

**Infraestrutura**

- Serviço Partidas e sinalização AWS com 4 vagas por sala (`pulumi/services`).
- TURN configurado na stack: `turnUrls` e `turnSecret`, num servidor com
  segredo compartilhado (coturn `use-auth-secret`). Passo a passo em
  [`pulumi/README.md`](pulumi/README.md#turn-do-multiplayer). O segredo nunca
  vai para o `cloud-config.json`: a rota `POST /matches/{id}/ice-servers`
  entrega a cada participante uma credencial temporária (1 h por padrão).
- Sem TURN configurado, o jogo funciona só com STUN, como antes.

**Aceite**

Antes de liberar na produção, rode o roteiro de
[`flesh-to-chrome/docs/MULTIPLAYER_SECURITY_AND_PLAYTEST.md`](flesh-to-chrome/docs/MULTIPLAYER_SECURITY_AND_PLAYTEST.md)
com 2, 3 e 4 jogadores reais, com pelo menos um deles em outra rede.

### Segurança e aceite do multiplayer

O modo WebRTC é cliente-autoritativo. As mensagens são validadas por versão,
identificador da corrida, limites e consistência, mas um cliente modificado ainda
pode falsificar ações plausíveis; o servidor de sinalização não certifica o
resultado. A descrição da largada em duas fases, renegociação dos DataChannels,
restauração após morte e o roteiro de teste em dois dispositivos está em
[`flesh-to-chrome/docs/MULTIPLAYER_SECURITY_AND_PLAYTEST.md`](flesh-to-chrome/docs/MULTIPLAYER_SECURITY_AND_PLAYTEST.md).

Validação automatizada específica:

```bash
cd flesh-to-chrome
npm run test:multiplayer
```

Os mesmos testes podem ser executados pela raiz com `npm test`.

## Nuvem (ISN)

A especificação da disciplina fica em [`isn/`](isn/). O índice da sprint 1 é [`isn/docs/sprint1/README.md`](isn/docs/sprint1/README.md).

A infraestrutura fica em [`pulumi/`](pulumi/): stacks `dev` e `prod`, URL de produção `https://flesh-to-chrome.negoci.online`, cinco tabelas DynamoDB e cinco Lambdas. O cliente do jogo continua em `flesh-to-chrome/`.

```bash
cd pulumi
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
pulumi stack select dev --create
pulumi up
```

Instruções em [`pulumi/README.md`](pulumi/README.md).
