# Feature 006 — resultado do núcleo local em 25/11/2026

## Alvo e preservação

- Worktree existente `/home/wpossidonio/Documentos/Freelancer/Back-end/api-alves-glass-clone-feature006`, branch `feature/006-agendamentos-logistica-interna`; sem commit, push ou criação de worktree.
- PostgreSQL 17.11 isolado `feature006-pg17-ephemeral`, `127.0.0.1:55417`, banco `feature006_test`, tmpfs. As 29 migrations anteriores e a migration 006 já constavam em `public."SequelizeMeta"` antes desta implementação. Nenhuma migration anterior foi alterada; nenhum `sync()` foi usado.
- Testes HTTP de integração deixam histórico no banco descartável para preservar a trilha append-only/RESTRICT; não apontar o runner a outro banco. Reiniciar/remover o container tmpfs apaga os dados; não aplicar essa estratégia em produção.

## Entregue neste incremento

- Nove Models do schema local registrados no Sequelize, repositório transacional, autorização setorial com reconsulta e locks, serviços de visitas/manutenções, controller e rotas sob `/schedule`.
- Criar, consultar e listar compromissos; editar, reagendar e cancelar por versão/`If-Match` com comando idempotente; reservas locais, consulta de disponibilidade, bloqueios e cadastro/estado de veículo. Ator deriva da sessão HTTP existente; Origin/CSRF e `requireUser`/`requireAdmin` continuam aplicados.
- Guarda transacional por recurso com ordenação, inclusive primeira reserva; bloqueio e alteração de veículo participam do mesmo protocolo. Reserva/compromisso/audit/resultado do comando confirmam ou revertem juntos. Um deadlock de corrida real foi identificado e corrigido com `FOR NO KEY UPDATE` para usuários.
- `sync.state = DISABLED` indica explicitamente que não existe integração externa ativa; não há promessa de envio pendente ou sincronização Google.

## Verificação

- `npm run test:schedule:unit`: 10 aprovados, 0 falhas.
- `RUN_POSTGRES_SCHEDULE_INTEGRATION=1 NODE_ENV=test DB_HOST=127.0.0.1 DB_PORT=55417 DB_USERNAME=feature006 DB_PASSWORD=<credencial local> DB_DATABASE=feature006_test npm run test:schedule:integration`: 1 teste composto aprovado, 0 falhas, 0 ignorados. Exercita HTTP real, login/cookies/CSRF, setor, revogação, idempotência, bloqueio, veículo, PATCH/reagendamento/cancelamento e corridas com duas sessões distintas, inclusive criação versus bloqueio.
- `SECRET_KAY=<segredo temporário de teste> NODE_ENV=test npm test`: 382 aprovados, 0 falhas no log `/tmp/feature006-unit-secret-results.log`. Sem a variável de segredo, seis testes de budgets falharam por chave HMAC ausente; não foi preciso modificar Features 003–005.
- `git diff --check` passou. O ESLint não pôde iniciar devido ao `eslint.config.mjs` preexistente (`Plugin "" not found`).

## Limites e gates ainda fechados

- **Instalação**: retorna `installationAddressUnavailable` até a Feature 004 oferecer endereço de execução verificável. Endereço cadastral/manual não é usado como fallback.
- **Google, Telegram, lotes/prévias, templates/outbox e integração externa**: não implementados/ativados; não declarar os gates G-004, G-Google ou G-Telegram abertos. Não foi criado segundo broker/worker.
- API local entregue usa somente as rotas implementadas; cursores de lista, consulta remota de sync e administração de template ainda não foram entregues. O relatório de concorrência cobre interleavings exercitados no teste composto, não uma prova exaustiva de todos os interleavings de G-CONC (incluindo revogação/inativação concorrentes em sessão separada).
- A proteção contra sobreposição depende de **todos** os escritores de reservas, impedimentos e estado de veículo usarem este repositório/guarda; não há constraint de exclusão PostgreSQL que proteja escritores SQL externos. Antes de ativar em produção, auditar outros escritores e ampliar os testes reais dos gates restantes.