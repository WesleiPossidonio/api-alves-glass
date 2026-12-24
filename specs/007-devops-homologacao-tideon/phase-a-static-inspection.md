# Fase A — inspeção estática inicial (T001–T007)

**Base examinada:** `feature/007-devops-homologacao-tideon` em `4ea42230927c15caec89256155f7ded8df6cd5b4`. **Alcance:** leitura dos arquivos versionados neste worktree; sem executar Node, Docker, testes, migrations, CI ou comandos de infraestrutura. Nenhuma evidência abaixo comprova startup, shutdown, segurança efetiva de secrets, saúde do host ou resultado de teste. Não há decisão de GO.

## Estado das tarefas

| Tarefa | Evidência estática e conclusão desta rodada | Estado |
| --- | --- | --- |
| T001 | `package.json` scripts 25–35, `src/server.js`, `src/app.js`, `docker/dockerfile`, `.dockerignore` e os dois Compose raiz; matriz de papéis abaixo. O Compose raiz aponta para `docker/Dockerfile`, mas o arquivo versionado é `docker/dockerfile`. | Inventário documental produzido; execução do runtime não comprovada. |
| T002 | `InventoryOutboxPublisher.js` 51–120: PG Outbox e Rabbit confirm; `start()` repete ciclos e registra erro sem encerrar, `stop()` espera in-flight/fecha conexões, handlers SIGINT/SIGTERM chamam `process.exit(0)`. `InventoryProjectionConsumer.js` 143–220: Rabbit consume + Mongo/PG para gaps; `stop()` cancela consumer/fecha canal e conexões, handlers de sinal chamam `process.exit(0)`. | Checklist estático produzido; sinais, in-flight, erro e continuidade requerem testes I. |
| T003 | `ServiceOrderOutboxPublisher.js` 164–180: `poll()` usa `setTimeout(...).unref()`; sem handlers de sinal, sem fechamento explícito de PG/Rabbit; erro do poll é registrado e `exitCode=1`. `ServiceOrderProjectionConsumer.js` 24–67, 193–202: cria canal, indexes Mongo e consumo; sem handler de sinal/cancelamento/close no entrypoint. | Checklist estático produzido; correção mínima T009 e ensaio I pendentes. |
| T004 | `package.json` 19 → `tests/support/budgets/run.js` 24–29, 133–142 → `worker-cli.js` 1–15: entrada de teste exige `NODE_ENV=test`, opt-in/identidade de fixture, e aprovação específica. `contracts/storage-lifecycle.md` 44–64: substituição/publicação/exclusão deixam `CLEANUP_PENDING`, upload expirado e reconciliação dependem do worker. | **Aberta**: decisão assinada de incluir/excluir, comportamento dos fluxos dependentes e aceite explícito ainda faltam. |
| T005 | `package.json` 16–24, 35; `.github/workflows/ci.yml` 9–30; testes/fixtures 003–005. Matriz de seleção/gates abaixo. | Mapeamento estático inicial; matriz de testes executados/skips, alvo aprovado por suite e evidência de cobertura exigem complementação antes de concluir T005. |
| T006 | `docker-compose.yml`, `docker-compose.persistence.yml`, `deploy/feature003-test/compose*.yml`, `deploy/feature004-test/compose*.yml` e `research.md` R-02: matriz lógica abaixo, sem nomes de recursos externos. | **Aberta**: desenho de redes/volumes/propriedade e diff futuro preservando fixtures ainda não existem. |
| T007 | `src/config/{database.js,sequelize-cli.cjs,cqrs.js,minio.js,auth.js}` e leitores adicionais abaixo: secrets lidos via env, sem ponte `_FILE`; método por papel precisa de decisão e teste sanitizado I, seguido de C/V. | **Aberta**: inventário preliminar, sem método seguro comprovado, sem permissão/rotação ou prova de não exposição. |

As caixas de `tasks.md` permanecem desmarcadas; a presente leitura não satisfaz os gates I/C/V/M nem a decisão humana de T004. T001–T003 têm evidência de **inspeção**, não de operação; T005–T007 não têm todos os entregáveis requeridos pelas próprias tarefas.

## Papéis, dependências e pontos de atenção

| Papel | Comando/entrada existentes | Requisitos estáticos para operar; lacuna |
| --- | --- | --- |
| API | `package.json` `start` → `node -r sucrase/register src/server.js`; `src/server.js` importa `app.js` e escuta 3000 | `app.js` importa `database/index.js`: inicializa Models/Sequelize em import, mas não autentica PG nem executa migrations; MinIO SDK/segredos para fluxos de mídia; autenticação e CORS locais. Sem health/readiness ou fechamento do listener/DB sob sinal. `sucrase` é dependência runtime, mas compatibilidade do `-r` com ESM precisa de smoke. |
| Inventory Outbox | `node src/app/services/InventoryOutboxPublisher.js` | PostgreSQL Outbox e Rabbit confirm; não requer Mongo no ciclo de publish. Loop vivo pode mascarar indisponibilidade; checar progresso, backlog e fechamento in-flight sob SIGTERM, inclusive falha do close. |
| Inventory projection | `node src/app/services/InventoryProjectionConsumer.js` | Rabbit e Mongo RS com transações; PG para carregar eventos canônicos em gaps. Startup estabelece Rabbit; não comprova PRIMARY/conectividade Mongo e PG antes de consumir. Validar ACK/retry/cancelamento e fechamento sob sinal. |
| OS Outbox | `node src/app/services/ServiceOrderOutboxPublisher.js` | PostgreSQL e Rabbit; timer `.unref()` não prova daemon permanente; sem shutdown explícito nem close; erros no poll não equivalem a readiness. |
| OS projection | `node src/app/services/ServiceOrderProjectionConsumer.js` | Rabbit, Mongo/índices; `start()` devolve canal, entrypoint não guarda handle nem fecha conexões ao sinal; checar permanência, in-flight, ACK e falha de conexão. |
| Migrations | `sequelize-cli db:migrate` separado; `.sequelizerc` → `src/config/sequelize-cli.cjs` | `sequelize-cli` está em `devDependencies`; runner one-shot deve incluir CLI sem acoplá-la ao startup nem criar metadados paralelos. PG identificado, backup/restore e M são gates futuros. |
| Cleanup 005 (não incluído no núcleo) | `budgets:cleanup-worker` → runner de testes | Classe `BudgetPdfCleanupWorker.js` existe; a entrada disponível é integration-only, não daemon de homologação. Sem decisão, não afirmar cleanup operacional nem executar os fluxos dependentes como aceitos. |

## Containers e separação de dados (proposta lógica, não Compose pronto)

`docker/dockerfile` usa Node 22 Alpine digest fixado, instala qpdf/qpdf-libs por revisão, instala lockfile e verifica `argon2`, mas termina com `CMD yarn dev`, inclui devDependencies e `COPY . .` (rever contexto); `.dockerignore` exclui `.env*`, não demonstra ausência de outros artefatos sensíveis. O Compose raiz referencia `docker/Dockerfile` (case errado), monta código, publica API 3000, PG 5432 e MinIO 9000/9001, contém credenciais **de exemplo** e libera download anônimo de `uploads`; não inclui Mongo, Rabbit nem os quatro workers. O Compose de persistência usa bind mounts, portas de laboratório e `yarn dev`/`yarn test`. Nenhum deles pode ser promovido à homologação.

| Grupo | Separação exigida no futuro, sem inferir recursos da Tideon |
| --- | --- |
| PG17 | Uma autoridade lógica para API/003/004/005, volume próprio, acesso de API/publishers e runner autorizado; `public.SequelizeMeta` da CLI, nenhuma migration em startup. Credenciais por papel, não por simples cópia do Compose legado. |
| Mongo RS | Volume/identidade RS próprios; consumidores 003/004 e leituras projetadas quando necessárias; PRIMARY/hostname anunciado acessível ao cliente na rede interna. O ping dos fixtures 004 não prova PRIMARY; healthcheck 003 chega a tentar `rs.initiate` e não deve ser transplantado para o alvo. |
| RabbitMQ | Estado durável/vhost e permissões segregados; ambos os domínios definem topologias no código. Nenhuma management UI pública, nem reutilização de filas/volumes de testes. |
| MinIO | Volume/identidades e políticas separados; `StorageService.js` distingue `MINIO_PUBLIC_BUCKET`/`MINIO_PRIVATE_BUCKET` e exige `MINIO_BUCKET` para upload legado; `BudgetPdfStorageService.js` usa bucket privado (`MINIO_PRIVATE_BUCKET` ou `MINIO_BUCKET_PRIVATE`). PDFs nunca anônimos. |
| API/workers | Imagem/digest comum por papel e rede privada; API não ganha `ports`/router externo no primeiro GO. Acesso mínimo específico a PG/Mongo/Rabbit/MinIO, sem presumir que cada worker necessita de todos. Probes diferentes de mero `docker ps` e sem escrita destrutiva. |

Fixtures 003 publicam portas em loopback e usam recursos nomeados; fixture 004 PR5 tem PG/Rabbit sem Mongo. São exemplos **isolados**, não proof of ownership/saúde, nem fonte de nomes externos para o alvo. Redis/n8n e workflows 006 não pertencem à Fase A.

## Secrets: inventário preliminar e desenho a validar

| Leitor | Variáveis observadas / papéis pertinentes | Pendência |
| --- | --- | --- |
| `config/database.js` e `config/sequelize-cli.cjs` | `DB_HOST/PORT/USERNAME/PASSWORD/DATABASE`; API, publishers com PG, recuperação canônica e runner CLI | Ambos usam `process.env.DB_PASSWORD`; CLI separada. Files montados não são lidos automaticamente. |
| `config/cqrs.js` | `MONGODB_URI`, `MONGODB_DATABASE`, `RABBITMQ_URL` e timeouts; workers conforme dependências | URI pode incluir credencial; função `readCqrsConfig` exige ambas URIs quando invocada, inclusive para papel que usa só Rabbit. Não registrar URI em logs/recibos. |
| `config/minio.js`, `StorageService.js`, `BudgetPdfStorageService.js` | `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, endpoint/porta/SSL e buckets; API; cleanup se incluído | `MINIO_CA_CERT_PATH` lê **CA**, não secret `_FILE`. Validar cliente de API e identidade/política bucket privado; não usar conta root. |
| `config/auth.js` e serviços específicos | `SECRET_KAY` para sessão; `PIN_LOOKUP_SECRET` em `pinSecurity.js`; `SERVICE_ORDER_CURSOR_SECRET` nos serviços OS; `GOOGLE_CLIENT_ID`/`CLIENT_ID_LOGIN` na configuração Google | Confirmar necessidade por fluxo/papel, evitar compartilhar segredo entre papéis. `GOOGLE_CLIENT_ID` identifica cliente, não implica autorização para integração 006. |

**Candidato de desenho, não decisão de segurança:** leitor de arquivo privado específico para cada papel/runner ou bootstrap mínimo que prove não expor valores no provider/`inspect`, configuração renderizada, labels, comando, imagem, CI e logs. Não transformar secret em variável de Compose, argumento ou `env_file` por conveniência. Ensaio I com credenciais fictícias e permissões negativas por papel, seguido de revalidação C/V; se não for possível comprovar isolamento, NO-GO. Custodiante, rotação e caminhos do host dependem de decisão humana; nenhum valor é registrado neste relatório.

## Matriz inicial de testes (não executados)

| Gate futuro | Seleção candidata existente | Risco e condição antes de executar |
| --- | --- | --- |
| Unitários gerais | `yarn test` (globs de `package.json`); unitários CQRS/estoque e OS no repositório | O script não seleciona automaticamente todo `tests/unit`/`unit` existente nem prova integrações; listar arquivos efetivamente executados e skips. |
| Contratos 005 | `yarn test:budgets:unit`, `yarn test:budgets:contract` | Runner faz discovery próprio; conferir executed/failed/skipped e ausência de variável de conexão implícita. |
| PG/MinIO e CQRS 003 | `tests/integration/stock/` e `test:integration:cqrs` | Exigem alvos novos e autorização I; suíte PG/MinIO usa cliente default null em `NODE_ENV=test` e requer decisão sobre harness; não alterar globalmente o modo test. Mongo RS, Rabbit e buckets não estão comprovados. |
| OS 004 | `tests/integration/service-orders/*recovery.integration.test.js` e PR5 separado | O script `test:integration:service-orders:recovery` contém identidades/sentinelas de laboratório e glob amplo que também inclui PR5 desabilitado: skip não é gate aprovado. PR5 executa DDL em alvo novo e requer autorização separada. |
| Integração 005 | `yarn test:budgets:integration` e `tests/integration/budgets/` | Exige opt-in explícito, fixture PG17/MinIO exclusiva, preflight e autorização para operações que escrevem e apagam objetos. Não usar o runner worker como daemon. |
| Smoke Fase A | T011 futuro: imagem API/quatro papéis e CLI separada | Build/Node/qpdf/argon2, sinais, readiness, isolamento e não exposição de secrets só após I, em recursos exclusivos e aprovados. Nenhum resultado de teste foi produzido agora. |

## Menor sequência recomendada

1. Completar T005 com lista exata de testes/fixtures e decisões de escopo dos donos, e T007 com método por papel revisado (sem ensaio antes de I). Obter a decisão humana de T004 antes de habilitar fluxos 005 dependentes do cleanup.
2. Concluir o desenho de isolamento T006 sem fixar nomes externos; propor T008 (runtime sem `yarn dev`, CLI separada) a partir de T001, preservando o Dockerfile/Compose de desenvolvimento se mais seguro criar artefato próprio. T009 é elegível **após T001–T003**, apenas para mudanças técnicas mínimas e com ensaio I posterior; não alterar regra de negócio.
3. Somente após T006/T007/T008/T009, iniciar T010 e T011; T012 depende de T010. Testes/fixtures requerem autorização própria I. Nenhum item deste relatório libera B/C/D/E, backup, migration, exposição ou VPS.
