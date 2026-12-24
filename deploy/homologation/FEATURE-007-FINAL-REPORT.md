# Relatório consolidado — Feature 007

**Data:** 18 de dezembro de 2026  
**Branch:** `feature/007-devops-homologacao-tideon`  
**Escopo:** encerramento local da missão, sem commit, push, merge, GHCR, VPS, deploy, rollback ou migration em ambiente existente.

## Atualização da auditoria local — 21 de dezembro de 2026

- O launcher agora rejeita qualquer segredo previamente presente no ambiente, inclusive string vazia,
  e remove somente um terminador de linha final (`LF` ou `CRLF`), preservando espaços e quebras internas.
- O probe da API agora executa uma requisição HTTP real a `/health/live`; `live` continua sem checar
  dependências e `ready` continua limitado às dependências efetivas de cada role.
- O checker exige correspondência exata entre secrets montados pela role e secrets declarados no Compose,
  cobre explicitamente os três secrets de cursor e as credenciais MinIO, e exige perfis/comandos fixos
  para migration e bootstrap.
- O Compose agora conecta somente a API à rede externa existente `tideon-proxy`, preserva as redes
  privadas da aplicação e adiciona labels Traefik somente à API. Nenhuma porta é publicada e nenhuma
  dependência recebe acesso à rede de borda.
- As tags `postgres:17`, `mongo:8` e `rabbitmq:4` não foram alteradas: não há digest ou matriz de
  compatibilidade comprovados nesta auditoria para justificar a troca.

## Arquitetura consolidada — 21 de dezembro de 2026

O fluxo aprovado é:

```text
Internet → Traefik Tideon existente (`tideon-proxy`) → API Alves Glass:3000
                                                   ├→ pg_net
                                                   ├→ mongo_net
                                                   ├→ minio_net
                                                   └→ access_net
```

Somente `api` participa de `tideon-proxy` e possui labels Traefik. PostgreSQL, MongoDB, RabbitMQ,
MinIO e os quatro workers permanecem exclusivamente em redes privadas, sem `ports`, bind mounts,
labels de borda ou exposição direta. O Compose exige por variáveis protegidas o domínio de homologação,
o resolver ACME e o nome da rede já existente, sem inventar esses valores. A integração estrutural
está preparada localmente; a confirmação da configuração efetiva do Traefik e a primeira execução
na VPS continuam pendentes de validação/autorização operacional.

## Evidência de validação local — suíte completa — 21 de dezembro de 2026

- **Branch:** `feature/007-devops-homologacao-tideon`.
- **Comando:** `SECRET_KAY='local-test-only-session-secret' NODE_ENV=test npm test`.
- **Resultado:** 406 testes aprovados de 406 executados; 0 falhas, 0 ignorados e 0 cancelados.
- **Duração:** 31.450 ms.
- **Ambiente:** worktree local da Feature 007, sem acesso ou alteração na VPS.
- **Observação:** o erro anterior `ENOSPC: no space left on device`, ocorrido durante a criação de uma fixture de 10 MiB, não ocorreu novamente.

Esta evidência confirma a validação local da suíte completa. Ela não representa homologação remota,
deploy, publicação, migration, bootstrap MinIO ou operação concluída na VPS.

## Tarefas concluídas nesta rodada

### T013 — fechamento documental

- A aprovação humana foi registrada sem inventar nome, login ou identificador.
- O aprovador é o próprio usuário/proprietário do projeto.
- O ambiente GitHub `alvesglass-homologation-approval` continua associado ao job `publish`.
- O job permanece fail-closed com `if: false`.
- A origem recomendada foi fixada documentalmente como tag protegida `vMAJOR.MINOR.PATCH`, apontando para o commit aprovado.
- Nenhuma tag foi criada porque o worktree está sujo e a missão proíbe commit/push; não havia tags locais existentes.

### T016 — validação negativa somente

Foram confirmados localmente no workflow:

- `publish: if: false`;
- ambiente protegido declarado;
- `contents: read` no nível global;
- `packages: write` somente no job de publicação;
- entrada `source_tag` e validação sintática `vMAJOR.MINOR.PATCH`;
- ausência de qualquer execução GitHub, login GHCR, push ou digest GHCR.

Isso valida o bloqueio, não a publicação. T016 permanece aberta.

## Evidências obtidas

### Integração 003

Foi criada uma fixture MinIO totalmente nova e temporária, com:

- container, volume, buckets, credenciais e portas exclusivos;
- endpoint local `127.0.0.1:59000`;
- teste `tests/integration/stock/minio-real.integration.test.js`;
- TAP: **1 executado, 1 aprovado, 0 falhas, 0 skips**;
- limpeza do container/volume após a coleta.

O teste cobre upload privado/público por namespace, URLs assinadas, expiração, validação de mídia, substituição e proteção contra remoção de objeto referenciado. Não cobre PostgreSQL, CQRS, RabbitMQ ou Feature 005.

### Gates e imagem

Evidências anteriores preservadas:

- gate operacional: `executed=30 failed=0 skipped=0`;
- Compose sanitizado validado;
- imagem local com Node 22, qpdf 12.3.2, argon2, UID não-root e ausência de CLI/migrations no runtime;
- imagem runtime local: `sha256:f77e90d7770c73b337548e2aac79dbf640bc5359cc9eebde702668c648c6e8e5` — **não é digest GHCR**.

## Tarefas que permanecem abertas

### T014

As integrações 004 e 005 não foram executadas. Os recursos Docker encontrados para essas features pertencem a laboratórios anteriores ou exigem preflight/autorização adicional. Não foram reutilizados, iniciados ou modificados. A execução isolada de 003 não é suficiente para fechar 003–005.

### T015

`yarn audit` registrou:

| Severidade | Contagem |
| --- | ---: |
| critical | 0 |
| high | 108 |
| moderate | 115 |
| low | 5 |

Há 16 módulos com advisories high, 21 moderate e 4 low. A contagem não equivale a impacto no runtime: é necessária triagem por caminho de dependência, uso efetivo, versão corrigida e exposição. Docker Scout exigiu login e não produziu relatório; nenhum scanner local alternativo estava instalado. Sem scan da imagem/base/OS e decisão documentada para os achados, não há evidência suficiente para liberar publicação.

### T016

Permanece bloqueada até T013–T015 e autorização expressa. Nenhuma publicação automática foi habilitada.

## Riscos residuais

1. Integração real 003–005 não consolidada em uma matriz única sem skips.
2. Advisories high/moderate/low sem triagem contextual completa.
3. Ausência de scan local completo da imagem, base e OS.
4. Proteções efetivas do GitHub, reviewers e origem protegida não verificadas por acesso ao serviço.
5. Não existe digest GHCR testado/publicado.
6. Nenhuma verificação read-only de integração do alvo, backup/restore da aplicação ou homologação real foi executada; a infraestrutura Tideon existente é considerada operacional e não está no escopo desta Feature.
7. PDFs e cleanup permanecem bloqueados no primeiro GO conforme T004.

## Decisões que dependem somente do proprietário

- Configurar e verificar o ambiente protegido e seus reviewers.
- Proteger a criação/atualização das tags `v*` e escolher a tag de release.
- Confirmar branch/tag de origem, janela/canal e referência do recibo de aprovação.
- Autorizar, em runner/fixtures realmente novos, as integrações 004 e 005.
- Disponibilizar ou autorizar scanner de imagem/base/OS e aprovar a disposição dos advisories não críticos.
- Confirmar permissões mínimas do GitHub Actions e executar o teste negativo de PR/fork no serviço.
- Fornecer autorização expressa para remover `if: false`; sem ela, T016 não deve avançar.

## Atualização: CI/CD e handoff VPS

- O workflow agora valida o checkout pela tag protegida informada, confere que ela aponta para `source_sha` e mantém publicação por digest.
- Foi preparado o job `deploy-vps`, mas ele permanece `if: false`. O job usa OpenSSH/SCP nativos, `known_hosts` fornecido por secret, diretório remoto exclusivo e apenas os arquivos Compose; não cria secrets, não inicia serviços, não roda migrations e não faz deploy enquanto desabilitado.
- Redis não foi adicionado ao Compose Alves Glass. A aplicação usa PostgreSQL para o rate limit de QR e não possui cliente Redis no runtime; o Redis compartilhado do n8n deve permanecer fora da stack e sem conexão com suas redes/volumes.
- A renderização local do Compose continua corretamente fail-closed sem `.env.homologation`, diretório privado de secrets e digests aprovados; nenhum valor foi inventado para forçar a validação.
- Foi adicionado `deploy/homologation/promotion-manifest.mjs`, um handoff local versionado para a futura extensão do executor Tideon. Ele valida os três digests `runtime`/`migrations`/`bootstrap`, plataforma `linux/amd64`, diretório/projeto exclusivos, arquivos Compose, `pull: never`, jobs manuais separados e proibição de `down -v`/serviços compartilhados. Não executa SSH, Docker ou Compose.

### Reaproveitamento do `tideon-ci-smoke`

O repositório público de referência foi inspecionado no commit `1fd28b3811d7ae52480d6c0512e923413965b191`. O padrão confirmado é:

- `test` → `publish` → `deploy`;
- actions pinadas por SHA;
- `docker/setup-buildx-action` e `docker/build-push-action`;
- publicação GHCR `linux/amd64` com digest exposto como output;
- secrets `TIDEON_DEPLOY_SSH_KEY_B64` e `TIDEON_SSH_KNOWN_HOSTS`;
- executor remoto chamado como `deploy ci-smoke <digest>`.

O workflow Alves Glass foi alinhado a esse padrão para três imagens independentes: runtime, migrations e bootstrap MinIO. A diferença necessária é que a Alves Glass não pode usar o comando `deploy ci-smoke <digest>`: o repositório de referência não documenta uma assinatura equivalente para três digests, Compose próprio, migration isolada e bootstrap. Por isso o job SSH não inventa outro executor nem chama o executor existente; permanece bloqueado até o proprietário/operador confirmar o contrato multi-imagem do executor Tideon.

### Bloqueios externos reais

Para avançar no GitHub/VPS, o proprietário precisa configurar no ambiente protegido os secrets abaixo, sem registrá-los no repositório:

`TIDEON_DEPLOY_SSH_KEY_B64`, `TIDEON_SSH_KNOWN_HOSTS`, `HOMOLOGATION_TARGET_DIR` e `HOMOLOGATION_COMPOSE_PROJECT`.

Além disso, a aplicação precisa de verificação read-only do alvo, diretório novo e exclusivo, `.env.homologation`, `secrets/` com modo `0700`, imagens/digests acessíveis, Replica Set Mongo preparado, política de backup/restore aprovada e autorização expressa para a primeira execução remota. A VPS/Docker/infraestrutura Tideon já existente não é tratada como instalação pendente; nenhum item da aplicação foi configurado ou usado nesta rodada.

O host e o usuário permanecem os do executor Tideon existente, não duplicados em secrets novos; a referência pública indica `tideondeploy@187.127.57.142`, mas esse acesso não foi testado nem utilizado nesta rodada. O diretório de aplicação continua específico da Alves Glass e precisa ser confirmado pelo operador antes do primeiro deploy.

### Inspeção do executor existente — 18/12/2026

Os executores `/usr/local/sbin/tideon-ci-smoke-deploy` e `/usr/local/bin/tideon-deploy-entry` não estão presentes no filesystem local. Foi tentada uma sessão SSH estritamente read-only para o host documentado, com comandos limitados a inspeção de arquivos, identidade e descoberta de binários; o ambiente bloqueou a tentativa antes da execução com `Comando de deploy não autorizado.` Assim, não houve leitura remota nem qualquer ação em Docker/Compose. O contrato confirmado continua limitado a `deploy ci-smoke <digest>`; não há evidência para uma assinatura multi-imagem Alves Glass. A menor adaptação recomendada é estender o dispatcher existente, se ele já existir, com um manifesto de três digests e jobs separados para migration/bootstrap; não criar executor paralelo. Detalhes, diferenças e bloqueios estão em `specs/007-devops-homologacao-tideon/tideon-executor-inspection.md`.

## Declaração final

A Feature 007 **não foi declarada integralmente concluída**. O resultado tecnicamente executável desta missão foi consolidado, os bloqueios reais foram preservados e nenhuma ação remota ou publicação foi realizada.