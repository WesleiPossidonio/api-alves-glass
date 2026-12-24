# Plano revisável — extensão remota Tideon para Alves Glass

Este arquivo descreve a alteração mínima que o operador poderá revisar e aplicar na VPS. **Nada deste plano foi
executado remotamente.** Ele não autoriza publicação, deploy, migration, bootstrap ou alteração de serviços.

## Contrato SSH

```text
deploy alves-glass <source-commit> <runtime-ref> <migrations-ref> <bootstrap-ref>
```

O dispatcher deve continuar encaminhando o contrato existente sem alteração:

```text
deploy ci-smoke <digest>
```

## Alteração mínima do dispatcher

No `/usr/local/bin/tideon-deploy-entry`, depois de validar o primeiro argumento `deploy` e antes do fallback/erro de
aplicação desconhecida, adicionar somente um caso equivalente a:

```sh
alves-glass)
  shift 2
  exec /usr/local/sbin/tideon-alves-glass-deploy "$@"
  ;;
```

O handler receberá exatamente:

```text
<source-commit> <runtime-ref> <migrations-ref> <bootstrap-ref>
```

O caso `ci-smoke` existente não deve ser editado ou redirecionado.

## Instalação proposta do handler

Executar somente após autorização específica e revisão do operador, usando artefatos de um checkout aprovado:

```sh
install -o root -g root -m 0755 \
  deploy/homologation/tideon-alves-glass-deploy.sh \
  /usr/local/sbin/tideon-alves-glass-deploy
```

O diretório `/opt/tideon/apps/alves-glass` deve existir como projeto exclusivo e conter, no mínimo:

- `deploy/homologation/promotion-manifest.mjs`;
- `deploy/homologation/operator-release.sh`;
- `deploy/homologation/compose.yml`;
- `deploy/homologation/compose.jobs.yml`;
- `.env.homologation` fora do Git;
- `secrets/` fora do Git, com modo `0700` e arquivos de papel protegidos.

O handler recusa o target/projeto se não corresponderem às allowlists fixas. O executor deve executar com as permissões
necessárias apenas para esse diretório/projeto e para o Docker já existente; não deve receber acesso administrativo a
outros projetos por meio de argumentos livres.

## Verificações antes da ativação

O operador deve revisar, sem executar ações destrutivas:

1. checksum/identidade dos artefatos instalados;
2. dono/modo do dispatcher e handler;
3. preservação do caso `ci-smoke` anterior;
4. ausência de links simbólicos inesperados;
5. existência do target exclusivo;
6. ausência de volumes compartilhados no Compose;
7. `docker compose config` somente após secrets/env autorizados e sem imprimir o resultado;
8. contrato de backup/restore e autorização M/V.

## Reversão da extensão do executor

Se a instalação do handler for recusada ou falhar antes de qualquer promoção, o operador deve restaurar o backup
protegido do dispatcher e remover somente o handler Alves Glass. Não executar `docker compose down`, `down -v`, prune,
migration, bootstrap ou restart de serviços compartilhados como parte dessa reversão.

## Limites

Este plano não altera `/usr/local/bin/tideon-deploy-entry`, `/usr/local/sbin/tideon-ci-smoke-deploy` ou qualquer arquivo
da VPS. A Feature 007 mantém `publish: if: false` e `deploy-vps: if: false` até a aprovação independente dos gates.