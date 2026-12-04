# Flesh to Chrome — nuvem

Infraestrutura das sprints de nuvem. O cliente do jogo continua em `flesh-to-chrome/`. A stack dev não abre zona DNS. A URL oficial de produção é `https://flesh-to-chrome.negoci.online`.

## O que a stack cria

Nas stacks `dev` e `prod`, em `sa-east-1`:

- tabelas DynamoDB `accounts`, `campaigns`, `matches`, `communications` e `audit`, uma por serviço
- Lambdas Node `conta`, `campanha`, `partidas`, `comunicacoes` e `auditoria`, cada uma com papel próprio e acesso só à sua tabela

Nas duas stacks, também:

- bucket S3 privado com o build Parcel de `flesh-to-chrome/` e distribuição CloudFront com Origin Access Control
- HTTP API com as rotas já implementadas pelas Lambdas: Conta, Campanha, Partidas, Comunicações e Auditoria
- User Pool Cognito, cliente e authorizer JWT nas rotas privadas; o provedor Google só entra se `googleClientId` e `googleClientSecret` estiverem configurados
- permissão para o API Gateway invocar cada função, no formato de evento HTTP API v2
- permissão da Conta para invocar Comunicações, e da Comunicações para enviar e-mail pelo SES

Na stack `prod`, também:

- zona pública Route 53 de `flesh-to-chrome.negoci.online`, com NS e SOA exportados em `nameservers`
- CORS limitado a `https://flesh-to-chrome.negoci.online` e `https://www.flesh-to-chrome.negoci.online`

Com `flesh-to-chrome:publishDomain` em `false`, a prod para aí e publica CloudFront e HTTP API nos hostnames gerados pela AWS. Com `publishDomain` em `true`, depois da delegação do domínio, a mesma stack acrescenta:

- certificado ACM em `us-east-1` para o apex e `www`, usado pela CloudFront
- certificado ACM em `sa-east-1` para `api.flesh-to-chrome.negoci.online`, usado pelo domínio regional da HTTP API
- aliases A e AAAA do apex e de `www` para a CloudFront, e alias A de `api` para o API Gateway
- identidade SES do domínio, com os registros DKIM na zona, e remetente `noreply@flesh-to-chrome.negoci.online`

A stack dev usa o HTTPS dos hostnames gerados pela AWS. O CORS dela aceita qualquer origem, para o teste local. Ela não pede certificado do domínio e não cria zona.

Não há stack com outro nome. AWS SAM não está na especificação da sprint 1; o desenvolvimento em nuvem desta entrega é Pulumi.

## Ambiente

Variáveis no shell ou no Codespace:

- `AWS_ACCESS_KEY_ID`
- `AWS_SECRET_ACCESS_KEY`
- `AWS_DEFAULT_REGION=sa-east-1`
- `PULUMI_ACCESS_TOKEN`

Também é preciso Pulumi CLI, Python 3, Node.js e `pulumi login`.

## Rodar

```bash
cd pulumi
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
pulumi stack select dev --create
pulumi preview
pulumi up
```

Na stack dev, o preview instala e gera o build do jogo antes de mostrar o plano. Se a stack já existir, as tabelas e as Lambdas permanecem. O plano acrescenta o Cognito, o authorizer e os arquivos do build, e atualiza as rotas privadas para exigir JWT. Não deve aparecer zona nova nem remoção da tabela `flesh-to-chrome-campanha`, da Lambda antiga ou da zona de produção `flesh-to-chrome.negoci.online`.

Depois do `pulumi up` da dev, o output `frontend` é o host da CloudFront. Abra `https://` mais esse host: o jogo publicado tem de carregar. O bucket S3 não tem site público. No output `http_api`:

```bash
curl -sS -D - -o /dev/null "$HTTP_API/me"
curl -sS "$HTTP_API/auth/google/start"
```

A primeira resposta é 401 do API Gateway, porque a rota agora tem authorizer. A segunda traz `NOT_READY`, até existirem `googleClientId` e o segredo `googleClientSecret` nesta stack. Sem esses dois valores o login Google não é criado e nenhuma senha é aceita.

Produção segue em quatro passos. Antes do primeiro, confirme no DNS de `negoci.online` que o subdomínio `flesh-to-chrome.negoci.online` pode ser delegado para a zona criada pela stack. O arquivo `Pulumi.prod.yaml` começou com `publishDomain: false` e passou a `true` depois da delegação.

```bash
pulumi stack select prod --create
pulumi preview
pulumi up
pulumi stack output nameservers
```

Esse primeiro `up` cria a zona, a US$ 0,50 por mês, e não pede certificado. Copie os nameservers e crie os registros NS de delegação de `flesh-to-chrome` na zona pai `negoci.online`. Quando a delegação responder, mude `publishDomain` para `true` e rode `pulumi up` de novo. Aí entram os certificados, a validação DNS e os aliases. Não ligue `publishDomain` antes da delegação: o `up` fica esperando o certificado e estoura o tempo. Não crie uma segunda zona para o mesmo subdomínio.

As rotas privadas exigem o access token do Cognito, com escopo `openid`. ID token não passa. O início e o callback do Google, a troca do ticket em `POST /auth/session` e a revogação em `POST /auth/logout` são públicos. O logout exige a posse do refresh token e usa o segredo do cliente somente dentro da Lambda; as rotas `/me`, campanha, partidas, comunicações e auditoria continuam protegidas. O `state` do login é aleatório, expira, só vale uma vez e precisa coincidir com o cookie da tentativa. O destino de retorno tem de ser a origem da CloudFront ou, na dev, `localhost:1234`.

No primeiro cadastro, a Conta grava o pedido de boas-vindas e só enfileira a Lambda de comunicações. O login não espera o SES. A nota do jogo e o e-mail têm estados separados. O envio reserva a tentativa antes de chamar o SES. Se a resposta ficar incerta, não há segundo envio até a reconciliação. Sem remetente, o e-mail fica pendente e o login segue. Na dev, o remetente opcional é `flesh-to-chrome:sesFromEmail`. Na prod, o remetente `noreply@flesh-to-chrome.negoci.online` e a identidade SES só entram com `publishDomain` em `true`, no mesmo passo dos certificados. A permissão de envio aponta só para essa identidade.

O jogo publicado usa só o `cloud-config.json`. O parâmetro `?api=` só vale em `localhost` ou `127.0.0.1`, e só para uma API local ou a origem publicada. O ticket sai da URL antes da troca. Visitante não grava campanha no `localStorage` e não entra no multiplayer. O progresso de cada conta fica numa chave própria, mesmo se o token expirar no meio da fase. Se a sessão, a conta e a nuvem divergem, o menu pede escolha. Conflito 409 não sobrescreve. Se a nuvem não responder, as cópias locais ficam e a sincronização fica pendente.

## Google e remetente

O login Google só sai de `NOT_READY` com os dois valores abaixo. O segredo fica no Pulumi e não entra no Git.

No Google Cloud, crie um cliente OAuth do tipo aplicação web. Em URIs de redirecionamento autorizados, coloque somente:

`https://ftc-<stack>-negoci-<ID_DA_CONTA_AWS>.auth.sa-east-1.amazoncognito.com/oauth2/idpresponse`

O valor exato sai do output `login_domain` da stack (acrescente `https://` na frente e `/oauth2/idpresponse` no fim). O prefixo do domínio do Cognito e o nome do bucket do frontend levam o ID da conta AWS no fim, porque são nomes globais; assim o `pulumi up` de outra conta não bate num nome já usado. `flesh-to-chrome:nameSuffix` troca esse sufixo, se for preciso.

Na pasta `pulumi`, com a stack `dev` selecionada:

```bash
pulumi config set flesh-to-chrome:googleClientId COLE_O_ID
pulumi config set --secret flesh-to-chrome:googleClientSecret
```

O callback da aplicação já é a rota `/auth/google/callback` da HTTP API. Não cole o segredo no chat nem no PR.

Para o e-mail na dev, use um endereço que você possa abrir e confirme o pedido de verificação no SES. O sandbox só entrega para destinatários verificados.

```bash
pulumi config set flesh-to-chrome:sesFromEmail seu-email@exemplo.com
```

## TURN do multiplayer

Com 4 jogadores a largada exige que todos estejam conectados entre si. Um
jogador em rede que bloqueia P2P (4G, empresa, universidade) só conecta por
relay TURN. A stack `dev` agora provisiona automaticamente um coturn numa EC2
`t3.small`, com Elastic IP, Security Group, segredo no Secrets Manager e alarmes
CloudWatch e VPC pública dedicada. `Pulumi.dev.yaml` ativa `managedTurn`; a stack `prod` continua sem
TURN até haver aprovação e infraestrutura própria. O deploy da dev só ocorre
depois que a branch entrar na `main` e o workflow de CI passar.

O bootstrap usa credenciais TURN REST temporárias e busca o segredo pelo perfil
IAM da EC2. O segredo não aparece no user-data nem no Git. A Lambda `partidas`
recebe o mesmo segredo como variável protegida pelo Pulumi. O IP público fica
estável numa substituição de instância; o Security Group abre 3478 UDP/TCP e
49160–49259 UDP. Não há SSH público. Esta primeira implantação oferece TURN
UDP/TCP sem TLS; redes que exigem TURN/TLS na porta 443 ainda precisam de DNS,
certificado e uma configuração adicional.

Para implantar e confirmar na dev, com credenciais AWS e Pulumi disponíveis:

```bash
cd pulumi
pulumi stack select dev
pulumi preview
pulumi up
pulumi stack output turn_enabled       # true
pulumi stack output turn_public_ip
pulumi stack output turn_urls
pulumi stack output turn_instance_id
```

O output `turn_enabled` indica configuração da Lambda; confirme também a saúde
do coturn e uma conexão real. Se o bootstrap falhar, a
Lambda pode emitir credenciais embora o relay não responda. Confira pelo
Session Manager (o perfil IAM já permite SSM):

```bash
INSTANCE=$(pulumi stack output turn_instance_id)
aws ssm start-session --target "$INSTANCE"
```

Na sessão aberta pelo SSM:

```bash
sudo systemctl status coturn
sudo runuser -u turnserver -- test -r /etc/turnserver.conf
sudo ss -H -lun '( sport = :3478 )'
sudo ss -H -ltn '( sport = :3478 )'
sudo python3 /usr/local/bin/turn-health.py --probe-only
sudo journalctl -u coturn --since '-30 min'
sudo journalctl -u turn-health.service --since '-30 min'
sudo tail -n 100 /var/log/cloud-init-output.log
sudo systemctl restart coturn
```

O bootstrap configura `/etc/turnserver.conf` como `root:turnserver` e `640`, testa
a leitura pelo usuário do serviço, confirma a porta 3478 em UDP/TCP e faz uma alocação
TURN com credencial REST temporária. A sonda repete a alocação a cada minuto,
confere o IP de relay retornado e publica `CoturnAllocate` no CloudWatch; o
alarme dispara após três amostras ruins ou ausentes. Essa sonda local não prova
que clientes externos alcançam o Elastic IP: confirme isso no playtest com
`forceRelay=1` em redes diferentes.

O coturn limita oito alocações por usuário, 64 no servidor e 8 MB/s agregados.
A rota autenticada limita cada participante a 12 emissões de credencial por
minuto e devolve `TURN_RATE_LIMIT` (HTTP 429) se excedido. O cliente mostra no
lobby quando o relay não foi configurado, quando a rota ICE falha, quando o
servidor TURN não responde ou quando a sessão expirou; a tentativa direta por
STUN continua disponível. Alarmes
CloudWatch observam o processo coturn, a alocação TURN, falha de status da EC2, CPU acima de
80% e saída de rede acima de 500 MB/h. Configure
`flesh-to-chrome:turnAlertEmail` para receber o
tópico SNS e confirme a inscrição enviada por e-mail. Sem esse valor, o preview
avisa que não há destinatário; `turn_alert_email_configured` permanece `false`
e os alarmes não enviam e-mail. Use a tag `Component=TURN`
no Cost Explorer e crie um orçamento mensal AWS para essa tag após ativá-la
como tag de alocação de custos; o alarme de rede é apenas um indicador de gasto.

Para forçar relay no playtest, acrescente `forceRelay=1` à URL do jogo na dev
e compartilhe o convite gerado mantendo esse parâmetro. O cliente configura
`iceTransportPolicy: relay`; sem TURN, mostra falha em vez de usar conexão
direta. Em `chrome://webrtc-internals`, verifique que o par selecionado tem
candidato `relay`. Repita com dois jogadores diretos, quatro na mesma rede,
quatro em redes diferentes e após desligar temporariamente o coturn. A rota
ICE deve negar um usuário que não participa da partida. Renove a página após
uma hora para pedir novas credenciais; sessões estabelecidas podem continuar
até a próxima negociação ICE.

Para girar o segredo gerenciado, aumente `flesh-to-chrome:turnRotation` na
configuração da stack e aplique. O Pulumi gera outra senha, publica nova versão
no Secrets Manager, atualiza a Lambda e **substitui a EC2** para que o bootstrap
busque a nova versão. Faça isso em janela de manutenção: conexões existentes
caem e os jogadores precisam reentrar. Para recuperar falha da EC2, reinicie o
serviço via SSM; se a instância estiver irrecuperável, substitua-a com Pulumi,
preservando o Elastic IP. Confira novamente `relay` antes de encerrar o incidente.

Para uma stack que usa um servidor TURN externo, deixe `managedTurn` desligado
e configure as URLs e o segredo manualmente:

O servidor precisa aceitar **segredo compartilhado** no formato TURN REST
(coturn `use-auth-secret`, eturnal ou Pion TURN). A Lambda `partidas` assina,
para cada participante, um usuário `<expira>:<userId>` com HMAC-SHA1 desse
segredo. Serviços gerenciados que emitem credenciais pela própria API (Twilio,
Cloudflare) exigem um adaptador na Lambda.

Exemplo mínimo de `/etc/turnserver.conf` (coturn):

```
listening-port=3478
tls-listening-port=5349
use-auth-secret
static-auth-secret=GERE_UM_SEGREDO_LONGO
realm=flesh-to-chrome.negoci.online
min-port=49152
max-port=65535
fingerprint
no-cli
```

Libere 3478 UDP/TCP, 5349 TCP (TLS, para `turns:`) e 49152–65535 UDP. Para
TLS, configure `cert` e `pkey` com um certificado do domínio do TURN.

Na pasta `pulumi`, com a stack desejada selecionada:

```bash
pulumi config set flesh-to-chrome:turnUrls "turn:turn.exemplo.com:3478?transport=udp,turns:turn.exemplo.com:5349?transport=tcp"
pulumi config set --secret flesh-to-chrome:turnSecret   # o mesmo static-auth-secret do coturn
pulumi config set flesh-to-chrome:turnTtlSeconds 3600    # opcional, padrão 1 h
pulumi config set flesh-to-chrome:stunUrls "stun:turn.exemplo.com:3478"  # opcional
```

O `pulumi up` passa esses valores para a Lambda `partidas`, e o output
`turn_enabled` mostra se o TURN entrou. Sem TURN, a rota
`POST /matches/{id}/ice-servers` devolve só STUN. O segredo não vai para o
`cloud-config.json`.

Para conferir: numa corrida, `chrome://webrtc-internals` deve mostrar um par
de candidatos `relay` quando a conexão direta não é possível.

## Integração e deploy contínuos

Dois workflows em `.github/workflows`:

- `ISN` (`isn-ci.yaml`): em todo pull request e em push na `main`, roda `npm ci`, `npm test` e `npm run build`.
- `ISN deploy` (`isn-deploy.yaml`): publica a stack `dev` sozinho depois que o `ISN` passa num push na `main`. Ele usa o commit que o CI validou (`head_sha`). Se o CI falhar, nada é publicado. Só há uma publicação por stack por vez, e um `apply` em andamento nunca é cancelado.

Cada publicação tem dois jobs. O `preview` só lê o estado e mostra o plano no resumo da execução. O `apply` roda `pulumi up` e depois confere `GET /me` sem token (401) e o frontend (200). O `apply` é um job separado para poder usar as proteções do ambiente do GitHub.

O preview roda por `pulumi/preview.sh`, com `bash -eo pipefail`. Falha do Pulumi, saída que não seja um plano em JSON ou erro do `jq` derrubam o job, e o `apply` só roda se `needs.preview.result == 'success'`. `node pulumi/check-deploy-workflow.js`, dentro de `npm test`, simula um preview com erro e confere essa dependência sem precisar da AWS.

Consistência entre preview e apply: na prod, o preview grava o digest do plano canônico. Para cada recurso que muda, o hash cobre `op`, `urn`, os valores de entrada antigos e novos (`oldState.inputs` e `newState.inputs`), `diffReasons`, `replaceReasons` e `detailedDiff`, com as chaves em ordem alfabética e os passos ordenados. Mudar o timeout de uma Lambda de 15 para 60 s muda o digest. Depois da aprovação, `pulumi/verify-plan.sh` refaz o preview e o `apply` só segue se o digest for igual. Se algo mudou, o job para e é preciso rodar um preview novo. O resumo e o log mostram só `op`, `urn` e os nomes das propriedades alteradas, nunca valores. O JSON completo fica num arquivo temporário apagado ao sair, e o Pulumi já troca valores secretos por `[secret]`; por isso, a troca de um valor secreto por outro não aparece no digest. Como o digest cobre valores, uma diferença sem relação com a mudança (por exemplo, uma dependência das Lambdas que mudou entre os dois previews, já que o `npm install` do programa não usa lock) bloqueia o apply por precaução, e basta rodar o preview de novo. Não usei `pulumi preview --save-plan` porque o recurso é experimental e o arquivo do plano pode carregar valores secretos, que não devem virar artefato do GitHub. Na dev, que publica sozinha e não tem revisão humana, o `apply` não faz essa conferência.

| Ambiente do GitHub | Job | Proteção |
| --- | --- | --- |
| `dev-preview` | preview da dev | nenhuma |
| `dev` | apply da dev | nenhuma, é automático |
| `production-preview` | preview da prod | nenhuma |
| `production` | apply da prod | revisores obrigatórios (configurar em Settings → Environments) |

Promoção da dev para a prod, sempre manual: em Actions, `ISN deploy`, `Run workflow` na `main`, stack `prod`. Primeiro rode sem `apply` e leia o preview. Depois rode de novo com `apply` e a confirmação `publicar-prod`; o job espera a aprovação dos revisores de `production`. A prod só aceita um commit que já foi publicado com sucesso na dev, e o disparo manual roda a suíte e o build outra vez. Não dispare a prod antes da delegação do domínio descrita acima.

Configuração no GitHub, uma vez: o segredo `PULUMI_ACCESS_TOKEN`, a variável `AWS_ROLE_ARN` (role com OIDC, sem chave de acesso no repositório), os quatro ambientes da tabela e os revisores de `production`. A confiança da role precisa aceitar o `sub` dos quatro ambientes.

## O que esta entrega não publica

- Autoridade de simulação da corrida. O ticket de conexão já sai em `POST /matches/{id}/connection-ticket` e é consumido no `$connect` do WebSocket. A desconexão durante a corrida só vira vitória em `POST /matches/{id}/finish` com `disconnect: true`, depois que o lease de presença do adversário expira. Posição, física e snapshots continuam no WebRTC e condicionados à decisão D04. O `cloud-config.json` publica a URL WSS e um STUN público; credenciais TURN não entram nesse arquivo.
- Loja e rotas `/me/cosmetics`. O cronograma da loja segue pendente.
- Feedback técnico SES → SNS → SQS e a reconciliação automática de itens de outbox além da janela do Stream. O transporte principal já usa outbox transacional, DynamoDB Streams, publicador, filas separadas com DLQ e consumidores idempotentes de Auditoria e Comunicações. Itens da outbox permanecem preservados para recuperação operacional.

## Cobertura parcial declarada

- UC13/RF-J14: criação, convite, até 3 convidados (2 a 4 jogadores), largada pelo anfitrião, WSS, presença, prontidão após DataChannel, retomada, abandono, classificação por consenso entre todos os participantes e histórico estão integrados. O backend exige confirmação independente e rejeita tempos impossíveis, mas ainda não é autoridade sobre cada frame; essa validação permanece em D04.
- RF-ISN-08/RF-ISN-09: eventos de Conta, Campanha e Partidas chegam automaticamente a Auditoria e Comunicações sem bloquear a operação principal. A central no jogo, preferências, marcos, finais e resultados estão conectados. Feedback SES por SNS e reconciliação agendada da outbox ainda são pendências, portanto os requisitos não devem ser considerados integralmente encerrados.
