# Inspeção do executor Tideon — Feature 007

**Data:** 18 de dezembro de 2026  
**Escopo:** inspeção somente leitura, sem deploy, publicação GHCR, migration, alteração remota, commit ou push.

## Resultado executivo

O contrato completo dos executores `/usr/local/sbin/tideon-ci-smoke-deploy` e
`/usr/local/bin/tideon-deploy-entry` **não pôde ser confirmado nesta rodada**.

### Evidências locais

- Os dois caminhos não existem no filesystem local do worktree.
- Não há `Host` configurado em `/home/wpossidonio/.ssh/config`.
- Os secrets `TIDEON_DEPLOY_SSH_KEY_B64` e `TIDEON_SSH_KNOWN_HOSTS` não estão expostos neste processo.
- Existem chaves locais em `/home/wpossidonio/.ssh/`, inclusive
  `/home/wpossidonio/.ssh/tideon_github_deploy`, mas isso não prova autorização nem contrato do executor.
- Os arquivos locais do Compose Alves Glass continuam somente candidatos: não foram enviados nem executados.

### Tentativa remota

Foi preparada uma sessão SSH não interativa e somente leitura para o destino documentado na referência,
`tideondeploy@187.127.57.142`, usando `StrictHostKeyChecking=yes`, `BatchMode=yes`, timeout e comandos limitados a
`stat`, `file`, `readlink`, `sed`, busca limitada por arquivos relacionados, `id`, `uname` e `command -v`.

O ambiente bloqueou a tentativa antes da execução remota com:

```text
Comando de deploy não autorizado.
```

Não há evidência de que qualquer comando remoto tenha sido executado. Não foram chamados Docker, Docker Compose,
`systemctl`, `scp`, `rsync` ou comandos de escrita.

## Contrato confirmado

O único contrato confirmado é o documentado no repositório público `tideon-ci-smoke`:

```text
deploy ci-smoke <digest>
```

Também foram confirmados o encadeamento `test → publish → deploy`, imagens `linux/amd64`, publicação GHCR por digest,
actions pinadas por SHA e os secrets SSH padronizados. Isso não revela a implementação dos binários Tideon nem permite
inferir argumentos adicionais.

## Contrato não confirmado

Permanecem desconhecidos:

1. validação sintática e semântica do nome da aplicação;
2. formato aceito para o digest e validação de plataforma/manifest;
3. diretório de destino e usuário efetivo;
4. se o executor copia arquivos, busca a imagem ou somente chama um entrypoint;
5. assinatura para Compose próprio e múltiplas imagens;
6. execução separada de migrations e bootstrap MinIO;
7. preservação de projetos, serviços, redes e volumes existentes;
8. rollback, retenção do digest anterior e tratamento de schema incompatível;
9. permissões de arquivos, Docker socket, Compose e secrets;
10. política de falha parcial e limpeza.

## Comparação com Alves Glass

| Requisito | `ci-smoke` confirmado | Alves Glass | Consequência |
| --- | --- | --- | --- |
| Runtime | Um digest | Runtime separado por digest | Não cabe assumir `deploy ci-smoke <digest>`. |
| Migrations | Não documentado | Job manual, serializado, status → migrate → status | Deve permanecer fora do startup e do rollback DDL. |
| Bootstrap MinIO | Não documentado | Job manual separado | Deve ser `run --rm` autorizado, nunca `up` implícito. |
| PostgreSQL | Não documentado | Volume/identidade/backup próprios | Exige preflight de `public.SequelizeMeta`. |
| MongoDB Replica Set | Não documentado | `homologation-rs`, PRIMARY e keyfile | Exige bootstrap explícito e verificação de identidade. |
| RabbitMQ | Não documentado | Volume e credenciais próprios | Não pode tocar RabbitMQ compartilhado. |
| MinIO | Não documentado | Volume, buckets e credenciais próprios | Bootstrap deve ser separado da vida do serviço. |
| Serviços existentes | Desconhecido | Devem permanecer intactos | O executor precisa provar escopo por projeto/Compose/volume. |

## Menor adaptação recomendada

Não criar um executor novo neste momento. A menor adaptação é estender o contrato existente, caso o código remoto
confirme que ele já possui um dispatcher/entrypoint reutilizável:

1. manter autenticação, validação de aplicação, diretório-base e política de falha já usadas por `ci-smoke`;
2. adicionar um identificador de aplicação previamente permitido para Alves Glass;
3. aceitar um manifesto versionado contendo exatamente os três digests: `runtime`, `migrations` e `bootstrap`;
4. validar cada digest como referência imutável, plataforma `linux/amd64` e compatibilidade do Compose;
5. executar somente o Compose do diretório exclusivo Alves Glass;
6. executar migrations e bootstrap como operações manuais separadas, nunca como efeito colateral de `up`;
7. preservar serviços/volumes fora do projeto e recusar `down -v`, remoção ampla ou rollback de schema;
8. registrar o digest anterior e permitir retorno apenas para digest compatível previamente comprovado.

Se o executor aceitar somente `deploy ci-smoke <digest>` e não possuir dispatcher/configuração de apps, a adaptação mínima
será um novo modo implementado no executor Tideon pelo seu proprietário. Isso não autoriza criar um executor paralelo
neste repositório.

## Contrato local proposto para revisão do operador

Sem afirmar que o executor remoto já o aceita, a extensão mínima preparada localmente é:

```text
deploy alves-glass <source-commit> <runtime-ref> <migrations-ref> <bootstrap-ref>
```

O parser exige seis argumentos totais e as seguintes referências exatas:

```text
ghcr.io/wesleipossidonio/alvesglass-homologation-runtime@sha256:<64 hex>
ghcr.io/wesleipossidonio/alvesglass-homologation-migrations@sha256:<64 hex>
ghcr.io/wesleipossidonio/alvesglass-homologation-bootstrap@sha256:<64 hex>
```

O handler revisável está em `deploy/homologation/tideon-alves-glass-deploy.sh`. Ele usa o manifesto local, restringe
target/projeto, impede promoção concorrente por lock de diretório e delega ao `operator-release.sh`; não executa pull,
migration ou bootstrap por conta própria e não modifica o caminho `ci-smoke`. A instalação no dispatcher e no host ainda
depende de revisão e autorização do proprietário da VPS.

## Bloqueios efetivos

- Código e documentação dos dois executores não estão disponíveis localmente.
- A inspeção SSH read-only foi bloqueada pelo ambiente antes da execução.
- Não existe contrato confirmado para três imagens, Compose próprio, migrations ou bootstrap MinIO.
- O diretório exclusivo, `.env.homologation`, secrets `0700`, projeto Compose e permissões do host não foram verificados.
- Não há verificação read-only de integração do alvo, evidência de preservação de serviços/volumes, backup/restore ou Mongo PRIMARY; isso é pré-condição da aplicação, não instalação da infraestrutura Tideon.
- GHCR, migration, bootstrap, deploy e smoke tests permanecem não executados.

## Decisão operacional

Manter `publish: if: false` e `deploy-vps: if: false`. A próxima ação necessária é obter do proprietário do executor a
revisão da extensão proposta e uma verificação read-only de integração contendo dispatcher, scripts, diretório-alvo,
projeto, permissões, redes/volumes e política de Compose/rollback. A infraestrutura Tideon existente é um pressuposto
operacional confirmado pelo contexto do operador; a aplicação ainda não está instalada nem funcionando.