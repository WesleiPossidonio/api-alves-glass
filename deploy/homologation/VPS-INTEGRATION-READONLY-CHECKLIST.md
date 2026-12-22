# Checklist read-only de integração com a VPS Tideon

A VPS Tideon, Docker e a infraestrutura administrativa existente são considerados operacionais e não fazem parte da instalação da Feature 007. Este roteiro verifica somente compatibilidade e isolamento da Alves Glass. Nenhum comando abaixo foi executado nesta etapa.

## Identidade e Docker existente

```sh
set -eu
printf 'host=%s\n' "$(hostname)"
id
uname -m
docker version --format 'server={{.Server.Version}} api={{.Client.APIVersion}}'
docker compose version
docker info --format 'root={{.DockerRootDir}} containers={{.Containers}} images={{.Images}}'
```

Não instalar, atualizar ou reiniciar Docker.

## Executor e preservação do ci-smoke

```sh
set -eu
for f in /usr/local/bin/tideon-deploy-entry /usr/local/sbin/tideon-ci-smoke-deploy; do
  test -f "$f"
  stat -c '%A %U:%G %n' "$f"
  sha256sum "$f"
  file "$f"
done
sed -n '1,260p' /usr/local/bin/tideon-deploy-entry
sed -n '1,260p' /usr/local/sbin/tideon-ci-smoke-deploy
```

Guardar checksums antes da extensão e confirmar que o caso `ci-smoke` permanece intacto.

## Target e colisões

```sh
set -eu
test -d /opt/tideon/apps
if test -e /opt/tideon/apps/alves-glass; then
  stat -c '%A %U:%G %n' /opt/tideon/apps/alves-glass
  find /opt/tideon/apps/alves-glass -maxdepth 2 -type f -printf '%m %u:%g %p\n' | sort
else
  printf '%s\n' 'alves-glass target absent: first installation remains pending authorization'
fi
find /opt/tideon/apps -maxdepth 2 -mindepth 1 -type d -printf '%p\n' | sort
```

Target ausente é estado inicial, não falha da infraestrutura Tideon. Não reutilizar diretório do `ci-smoke`.

## Projetos, redes, volumes e recursos

```sh
set -eu
docker compose ls --all
docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Networks}}'
docker network ls --format 'table {{.Name}}\t{{.Driver}}\t{{.Scope}}'
docker volume ls --format 'table {{.Name}}\t{{.Driver}}'
docker ps --filter label=com.docker.compose.project=ci-smoke --format '{{.Names}} {{.Image}} {{.Status}}'
docker volume ls --filter label=com.docker.compose.project=ci-smoke --format '{{.Name}}'
df -h /opt/tideon /var/lib/docker 2>/dev/null || df -h /opt/tideon
free -h
ss -ltn
```

Identificar somente nomes, pertencimento, capacidade e portas. Não remover, reiniciar ou anexar redes/volumes existentes.

## Rede de borda — somente identificação

```sh
docker network ls --format '{{.Name}}' | sort
docker inspect $(docker ps -q) --format '{{.Name}} {{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' 2>/dev/null | sort
```

Confirmar que a rede existente se chama exatamente `tideon-proxy`. O Compose local declara essa rede
como externa e conecta somente a API. Não criar outra rede de borda, não anexar bancos/workers/MinIO/
RabbitMQ e não alterar a rede existente. O domínio, entrypoint HTTPS e resolver ACME devem ser
confirmados pelo operador a partir da configuração real do Traefik; não usar valores inventados.

## Secrets e pré-renderização

```sh
set -eu
test -d /opt/tideon/apps/alves-glass/secrets
test "$(stat -c '%a' /opt/tideon/apps/alves-glass/secrets)" = 700
stat -c '%A %U:%G %n' /opt/tideon/apps/alves-glass/.env.homologation /opt/tideon/apps/alves-glass/secrets
find /opt/tideon/apps/alves-glass/secrets -maxdepth 1 -type f -printf '%m %u:%g %f\n' | sort
cd /opt/tideon/apps/alves-glass
set -a
. ./.env.homologation
set +a
docker compose -p alvesglass-homologation -f deploy/homologation/compose.yml -f deploy/homologation/compose.jobs.yml --profile manual-migration --profile manual-bootstrap config --quiet
```

Executar esta última parte somente após preparar secrets aprovados. Não usar `up`, `run`, `exec`, `pull`, `down` ou `down -v`.

## Estados

| Estado | Significado |
| --- | --- |
| Infraestrutura Tideon | VPS, Docker, Traefik/monitoramento e projetos existentes já operacionais; fora do escopo. |
| Extensão do executor | Handler Alves Glass precisa ser revisado/instalado sem alterar `ci-smoke`. |
| Preparação da aplicação | Compose, digests, `.env.homologation`, secrets, volumes e recibo precisam ser preparados. |
| Primeira inicialização | `up`, migration, bootstrap MinIO e smoke tests ainda não foram autorizados/executados. |

Resultado positivo significa apenas compatibilidade para uma primeira inicialização controlada; não significa que a Alves Glass está instalada ou funcionando. A arquitetura de tráfego aprovada é: Internet → Traefik existente → API Alves Glass → redes privadas da aplicação.