# Feature 006 — prévias e lotes: resultados de 26/11/2026

## Alvo e escopo

- Worktree já existente `/home/wpossidonio/Documentos/Freelancer/Back-end/api-alves-glass-clone-feature006`; alterações da rodada anterior foram preservadas. Nenhum commit/push ou novo worktree.
- PostgreSQL 17.11 `feature006-pg17-ephemeral`, `feature006_test`, `127.0.0.1:55417`, armazenamento tmpfs. A migration aditiva `20261202000000-create-schedule-batch-previews.cjs` foi aplicada via Sequelize CLI após as 30 migrations precedentes; `db:migrate:status` a indica `up`. Nenhuma migration anterior alterada ou `sync()` usado. Reversão intencionalmente bloqueada para preservar histórico.
- `SCHEDULE_PREVIEW_TTL_SECONDS` é obrigatório; testes usam `900` **apenas como configuração de ensaio**, não política de produção. Sem configuração, POST de prévia devolve 503 e não cria registro. Consulte o contrato HTTP para as três rotas e envelopes.

## Implementado

- Prévia persistida sem reservas ou compromissos; validação de próximo dia civil em São Paulo, entradas/sort/escopo, conflitos internos e externos sanitizados, hash canônico, expiração e acesso pelo mesmo ator.
- Confirmação transacional tudo-ou-nada: lock da prévia, verificação atual dos grants/status, setor/cliente/OS, estado de veículo e guardas ordenadas; compromisso, atribuições, reservas, estado da prévia, audit append-only e receipt de idempotência persistidos juntos. Comando concorrente e replay com mesma chave são serializados pela UNIQUE existente. Conflitos recusados são auditados depois do rollback, sem dados pessoais de outro compromisso.
- Retorno `sync: DISABLED`: Google/Telegram continuam desligados, sem outbox/intent externa. Instalação continua negada sem contrato de endereço de execução da Feature 004. Nenhum código de 003–005 alterado.

## Verificação

- `npm run test:schedule:unit`: 13 aprovados, 0 falhas (inclui fuso/virada de ano, TTL e intervalo semiaberto).
- `NODE_ENV=test DB_HOST=127.0.0.1 DB_PORT=55417 DB_USERNAME=feature006 DB_PASSWORD=<credencial local> DB_DATABASE=feature006_test RUN_POSTGRES_SCHEDULE_INTEGRATION=1 SCHEDULE_PREVIEW_TTL_SECONDS=900 npm run test:schedule:integration`: 2 testes compostos aprovados, 0 falhas/ignorados. Exercitam HTTP real e PostgreSQL: prévia sem reserva; idempotência; duas chaves concorrentes na mesma prévia; duas prévias/atores disputando primeira reserva; mesmo key concorrente; conflito interno/externo posterior; expiração; bloqueio de instalação; revogação; Origin/CSRF; falha injetada no segundo item e rollback integral com retry recuperável.
- `TMPDIR=/home/wpossidonio/Documentos/Freelancer/Back-end SECRET_KAY=<segredo somente de teste> NODE_ENV=test npm test`: 385 aprovados, 0 falhas. Sem redirecionar `TMPDIR`, testes existentes de budgets falham com `ENOSPC` porque a partição de `/tmp` estava 100% ocupada; usar `TMPDIR` dentro do worktree falha em verificações de isolamento dos testes de budgets. Não foi executada limpeza de `/tmp` de outros trabalhos.
- `git diff --check` e `node --check` dos novos arquivos passaram.

## Limites

- Contrato de TTL ainda depende de escolha operacional aprovada antes de produção; não existe política de retenção/expurgo automático de prévias e auditoria.
- O teste de concorrência usa PostgreSQL real e sessões HTTP independentes, mas não cobre exaustivamente todos os interleavings de revogação/status/veículo nem escritores SQL fora do repositório; G-CONC amplo continua sujeito à revisão.
- Google Calendar, Telegram, templates e intents/outbox externa não foram habilitados; a confirmação é **local** e não promete evento remoto. G-004/G-Google/G-Telegram permanecem fechados.