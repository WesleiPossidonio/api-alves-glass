# Liberação privada Alves Glass — checklist mínimo (não autoriza execução)

## Decisão humana confirmada para T013

- O aprovador da publicação do release GHCR é o próprio usuário/proprietário do projeto.
- Nenhum nome, login, username ou identificador foi inventado ou registrado.
- A aprovação deve ocorrer pelo ambiente protegido do GitHub.
- Nenhuma publicação automática está autorizada.
- O job `publish` de `homologation-release.yml` permanece bloqueado com `if: false` até que as proteções do ambiente sejam configuradas e exista autorização expressa.

### Decisões restantes de T013

1. Configurar e verificar, no GitHub, o ambiente protegido e seus reviewers, sem registrar uma identidade presumida neste repositório.
2. Confirmar a origem e a branch protegida que podem iniciar o release.
3. Confirmar a janela/canal e a referência do registro de aprovação humana.
4. Confirmar a permissão mínima GHCR (`contents: read` e `packages: write` somente no job de publicação) e o teste negativo para PR/fork.
5. Somente após os itens anteriores, fornecer autorização expressa para retirar o bloqueio do job; essa autorização não foi dada nesta rodada.

### Origem recomendada do release

- Usar uma tag versionada protegida no formato `vMAJOR.MINOR.PATCH`, criada pelo proprietário a
  partir do commit aprovado e imutável para o ciclo de release.
- O release deve conferir que a tag aponta exatamente para o commit protegido aprovado; não usar
  branch mutável, `latest`, SHA de PR/fork ou tag não protegida como origem recomendada.
- Configurar no GitHub a proteção de tags `v*` (criação/atualização limitada e sem force-push) e
  registrar a referência da tag no recibo protegido. Nenhuma tag foi criada ou alterada nesta
  rodada porque o checkout está sujo e não houve autorização de ref remota.

- [ ] Responsável e aprovador de release registram origem/commit protegido, janela, gates de testes integrados sem skip, imagem avaliada (Node, qpdf, argon2, advisories), acesso GHCR por `GITHUB_TOKEN` com `packages:write` só no job de publicação; proteger ambiente `alvesglass-homologation-approval` com o usuário/proprietário do projeto como aprovador, sem registrar sua identidade neste repositório. O job de publicação permanece **desabilitado (`if: false`)** até implementar e provar esses gates; não basta configurar variáveis. O workflow de aprovação apenas entrega digests, não acessa a VPS.
- [ ] Para esta homologação, Redis permanece fora da stack Alves Glass: a API usa PostgreSQL para o rate limit de QR e não possui cliente/configuração Redis no runtime. Preservar o Redis compartilhado do n8n sem anexar a rede, volume ou credencial dele ao Compose Alves Glass; não criar serviço Redis duplicado.
- [ ] Custodiante designa arquivos privados separados para PG/admin, runner DDL, API, workers, Mongo, Rabbit e MinIO; comprova identidade, UID/permissões, ausência de valores em inspect/log/provider e rotação; não versiona valores nem entrega secrets ao CI de PR. Não reaproveitar contas root na aplicação.
- [ ] Operador autorizado fornece verificação read-only datada de identidade da VPS, arquitetura, Engine/Compose, capacidade e espaço, portas/firewall, projetos, redes, volumes e `ci-smoke` existente; isso é checagem de compatibilidade e isolamento, não instalação ou bloqueio da infraestrutura Tideon, que já é operacional. Reconciliar com Compose sem alterar Tideon, serviços compartilhados ou Feature 006. A API usa a rede externa existente `tideon-proxy`; somente ela recebe labels Traefik. Não publicar portas nem anexar dependências à rede de borda.
- [ ] Responsáveis aprovam RPO/RTO, cobertura e custódia de backup; verificam conjunto recuperável do alvo e restore isolado **antes** de migration/deploy. Confirmam PG/`public.SequelizeMeta`, extensão `pgcrypto` e privilégios/ownership da role DDL; serializam runner único, status e execução de migration apenas sob M, seguida de novo status. Nunca `db:migrate:undo`.
- [ ] Operador registra digest/plataforma de runtime, migrations e bootstrap; registra digest anterior quando existir e prova compatibilidade de schema antes de qualquer rollback. Após promoção manual por digest: verificar API `ready`, quatro workers, eventos fictícios, métricas/backlog, portas não publicadas e recibo GO/NO-GO. Incompatibilidade ou falha de backup: parar, não reverter schema nem restaurar sobre volume ativo.

### Contrato local de healthcheck e topologia

`live` verifica somente que o processo supervisionado permanece vivo. `ready` carrega os secrets
do papel no processo efêmero do healthcheck e verifica apenas as dependências declaradas para esse
papel. A API também exige uma resposta HTTP `200` em `/health/live`; isso confirma o listener HTTP,
sem alegar progresso de CQRS. Os workers não fazem processamento de mensagens no probe.

Nesta etapa a API participa da rede externa existente `tideon-proxy`, além de suas redes privadas,
sem portas publicadas. Somente a API possui labels Traefik. Bancos, RabbitMQ, MinIO e workers continuam
em redes internas próprias e não podem receber labels ou acesso à rede de borda. O domínio de
homologação, o nome do resolver ACME e a configuração efetiva do Traefik são fornecidos pelo operador
por variáveis protegidas; nenhum valor operacional foi inventado no repositório.

## Pacote para o operador Tideon (solicitação, não inventário recebido)

Sem acesso do agente à VPS: o operador autorizado entrega em canal protegido uma verificação **somente leitura**, datada e identificada por host/responsável, sem senhas, IP privado desnecessário ou payloads. O objetivo é validar a integração, não instalar a infraestrutura Tideon: SO/arquitetura, Engine/Compose, capacidade e espaço, portas/firewall, projetos, redes, volumes e pertencimento dos dados; estado/versões de Traefik, Portainer, Prometheus, Grafana, Node Exporter e `ci-smoke`. Declarar explicitamente divergências do documento histórico `docs/deployment/production-vps.md`; não presumir a rede `edge`. Usar `VPS-INTEGRATION-READONLY-CHECKLIST.md`.

Registrar decisões assinadas: custodiante e suplente do cofre externo, quem provisiona/rotaciona/recupera os arquivos por papel (incluindo runner DDL), acessos ao provider Docker e local protegido dos recibos; responsável por release/GO/deploy/incidente, origem/janela/aprovador e ambiente GitHub protegido, canal de alertas; acesso inicialmente **interno** sem rota/porta pública. O operador descreve backup/restore Restic/rclone existente (data, escopo, destino, cifra, checksums, última prova de restore e duração) **por conjunto** PG17/`public.SequelizeMeta`, Mongo, Rabbit e MinIO, e declara lacunas. Responsáveis aprovam RPO, RTO, frequência, retenção e cobertura por conjunto; replay Mongo/Rabbit só substitui cópia se comprovado. Não implementar backup da aplicação nem presumir recuperação do alvo antes dessas decisões.

### Separação de estados operacionais

1. **Infraestrutura Tideon:** VPS, Docker, Traefik, Portainer, Prometheus, Grafana e demais serviços administrativos já estão operacionais; não serão instalados, reinstalados ou tratados como bloqueio desta Feature.
2. **Extensão do executor:** ainda depende da revisão/instalação autorizada do handler Alves Glass, preservando integralmente o caminho `ci-smoke`.
3. **Preparação da aplicação:** ainda depende do target exclusivo, arquivos Compose, três digests, `.env.homologation`, secrets, volumes e recibo operacional.
4. **Primeira inicialização controlada:** `up`, migration, bootstrap MinIO e smoke tests ainda não foram autorizados nem executados.

Um resultado positivo do checklist `VPS-INTEGRATION-READONLY-CHECKLIST.md` confirma somente compatibilidade e isolamento; não significa que a Alves Glass esteja instalada ou funcionando.

## Liberação manual preparada, ainda sem autorização

`homologation-release.yml` permanece com `publish: if: false` e `deploy-vps: if: false`: GHCR e SSH não executam enquanto T013–T016, verificação de integração/isolamento, backup/restore do alvo e autorização expressa não estiverem demonstrados. A VPS Tideon e sua infraestrutura administrativa são consideradas existentes e operacionais; esta Feature não instala nem altera Docker, Traefik, Portainer, Prometheus ou Grafana. O padrão de Actions foi alinhado ao workflow validado de `tideon-ci-smoke`. O proprietário/operador deve revisar a extensão proposta do executor Alves Glass. O workflow não foi executado; em caso de campo falso/desconhecido, NO-GO.

`operator-release.sh` é roteiro **manual**: sem `HOMOLOGATION_RELEASE_EXECUTE=yes` não chama Docker. Necessita `HOMOLOGATION_RELEASE_RECEIPT` (caminho privado) e variáveis não secretas `HOMOLOGATION_TARGET`, `COMPOSE_PROJECT_NAME` e três `HOMOLOGATION_*_IMAGE` apontando a digests GHCR aprovados. Arquivos de secrets permanecem fora do Git. Primeiro `preflight` identifica os digests/plataforma e consulta o status de migration do banco **já disponível**, depois proteção/restore do alvo verificados pelo operador; `migration` exige M separada, roda status→migrate→status num único job por vez; `deploy` exige recibo atualizado de migration aplicada ou noop verificado e ativa só API/workers; `rollback` exige digest anterior distinto **e compatibilidade comprovada** sem `undo`, `down -v` ou restore em volume ativo. Após cada ação, operador confere identidade, schema, sinais reais e registra recibo; falhas exigem NO-GO/incidente. Primeira instalação sem digest anterior não permite rollback no alvo; ensaio de dois digests em fixture pertence a T020/T040. Não invocar nenhum desses passos nesta rodada.

O roteiro também exige checkout limpo no commit do recibo, imagens já disponíveis localmente (não faz pull implícito), ausência de bind/portas no Compose renderizado e isolamento de redes/arquivos por papel. `preflight` **não é somente leitura**: o `db:migrate:status` da CLI pode criar metadata no banco se ausente; usá-lo apenas após o operador identificar o banco, verificar `public.SequelizeMeta` e autorizar a consulta na janela apropriada. O operador precisa confrontar o resultado da CLI com o inventário protegido antes de atualizar o recibo. Uma recusa do gate não autoriza corrigir o alvo automaticamente.

### Handoff SSH preparado — secrets sem valores

O job `deploy-vps` referencia somente estes secrets do ambiente protegido; nenhum valor deve ser versionado ou impresso:

- `TIDEON_DEPLOY_SSH_KEY_B64`
- `TIDEON_SSH_KNOWN_HOSTS`
- `HOMOLOGATION_TARGET_DIR`
- `HOMOLOGATION_COMPOSE_PROJECT`

O executor Tideon validado usa o destino/usuário configurados no próprio mecanismo (`tideondeploy@187.127.57.142` na referência pública) e recebe a chave Base64/known_hosts já padronizados. O alvo Alves Glass deve fornecer previamente, fora do repositório, `.env.homologation` e o diretório `secrets/` com modo `0700`, contendo os arquivos por papel exigidos pelo Compose. O workflow não cria esses secrets, não provisiona roles, não inicializa o Replica Set e não executa migration. O primeiro passo remoto previsto é somente validar identidade do diretório e renderizar o Compose sem expor configuração, após o contrato do executor multi-imagem ser confirmado.

O handoff local é formalizado por `deploy/homologation/promotion-manifest.mjs`. Ele transporta os três digests
imutáveis, o diretório `/opt/tideon/apps/alves-glass`, o projeto Compose e os dois arquivos Compose. O manifesto não
contém secrets e declara `pull: never`, migration manual `status → migrate → status`, bootstrap manual idempotente
`run --rm`, proibição de `down -v` e proibição de tocar serviços compartilhados. Ele é a menor extensão compatível a
ser consumida pelo dispatcher Tideon, caso o proprietário confirme essa capacidade; não é uma chamada remota nova.

`HOMOLOGATION_MINIO_IMAGE` continua sendo a imagem do serviço MinIO, separada de `HOMOLOGATION_BOOTSTRAP_IMAGE`, que é
somente o job de bootstrap de buckets/identidades. O bootstrap nunca deve ser incluído no `up` padrão.

### Extensão remota proposta — não instalada

O contrato exato proposto para o dispatcher Tideon é:

```text
deploy alves-glass <source-commit> <runtime-ref> <migrations-ref> <bootstrap-ref>
```

O parser local aceita exatamente esses seis argumentos e somente:

- aplicação `alves-glass`;
- commit hexadecimal de 40 caracteres;
- runtime `ghcr.io/wesleipossidonio/alvesglass-homologation-runtime@sha256:<64 hex>`;
- migrations `ghcr.io/wesleipossidonio/alvesglass-homologation-migrations@sha256:<64 hex>`;
- bootstrap `ghcr.io/wesleipossidonio/alvesglass-homologation-bootstrap@sha256:<64 hex>`.

O arquivo `deploy/homologation/tideon-alves-glass-deploy.sh` é a implementação proposta do handler específico. Ele
revalida o contrato, fixa `/opt/tideon/apps/alves-glass` e `alvesglass-homologation`, aplica um lock de diretório e
delegará ao `operator-release.sh` existente. Ele não altera nem chama o handler `ci-smoke`. O proprietário deve revisar
e instalar esse handler e os artefatos da homologação no host; nenhum arquivo remoto foi alterado nesta rodada.

Na instalação, o dispatcher deve remover somente `deploy alves-glass` e invocar o handler com os quatro argumentos de
payload, preservando o handler existente do ci-smoke:

```sh
alves-glass)
  exec /usr/local/sbin/tideon-alves-glass-deploy "$@"
  ;;
```

O handler reconstrói internamente `deploy alves-glass ...` para a validação local; essa regra de dispatch ainda é uma
proposta revisável e não foi instalada na VPS.

### Resultado da inspeção do executor — 18/12/2026

Os caminhos `/usr/local/sbin/tideon-ci-smoke-deploy` e `/usr/local/bin/tideon-deploy-entry` não existem no worktree local. Uma tentativa SSH não interativa, limitada a leitura desses caminhos e metadados de configuração, foi bloqueada antes da execução remota com `Comando de deploy não autorizado.` Não foram executados Docker, Compose, `systemctl`, cópia de arquivos ou comandos de escrita. O contrato completo permanece não confirmado; o relatório detalhado está em `specs/007-devops-homologacao-tideon/tideon-executor-inspection.md`.

Resultado local anterior: `LOCAL-RESULT.md` contém a prova de secrets por papel em fixture e a entrega `unacknowledged` durante SIGTERM; a flag `redelivered` não foi capturada. Revalidar secrets por papel **no alvo** em T032, não repetir a fixture aprovada. T008–T010 não dependem de publicar GHCR nem de inventariar a VPS.

**CI nesta rodada:** `src/operations/test-gate.js` conta resultados TAP e bloqueia execução zero/skips; `homologation-candidate.yml` o executa sem secrets de deploy. A fixture MinIO de 003 foi ensaiada isoladamente, mas não há evidência consolidada das integrações 003–005 completas; 004/005 permanecem pendentes por fixture/autorização. `yarn audit` registrou zero críticos, porém o scan local da imagem/base/OS não produziu relatório utilizável. Nenhuma execução GitHub, login/push GHCR ou digest de registry foi autorizado. Não rodar os scripts históricos com credenciais sentinela nem `test:integration` indiscriminadamente. T014, T015 e T016 permanecem abertas até os respectivos gates I/R e autorização de release. Não duplicar Traefik/Portainer/Prometheus/Grafana/Restic/rclone no Compose: apenas reconciliar os serviços confirmados no inventário do operador em T022–T029.