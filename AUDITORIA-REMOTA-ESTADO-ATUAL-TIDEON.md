# AUDITORIA-REMOTA-ESTADO-ATUAL-TIDEON

**Data da coleta remota:** 22 de dezembro de 2026, aproximadamente 01:23–01:24 UTC  
**Host remoto:** `srv2248591`  
**Acesso utilizado:** `ssh -i ~/.ssh/alves_glass_vps tideonadmin@187.127.57.142`  
**Escopo:** auditoria remota read-only. Nenhum arquivo, serviço, permissão, usuário, container ou recurso foi alterado.

## 1. Resumo executivo

A conexão SSH foi estabelecida com sucesso usando exatamente o acesso autorizado. O host remoto é `srv2248591`, executando Ubuntu 24.04.5 LTS, com Docker ativo como serviço e Docker Compose v5.8.1 instalado.

O executor central foi parcialmente confirmado. O entrypoint real é:

```text
/usr/local/bin/tideon-deploy-entry
```

Seu conteúdo foi lido diretamente na VPS e mostra um dispatcher restrito a `ping` e `deploy ci-smoke sha256:<64 hexadecimais>`.

O handler real apontado pelo dispatcher é:

```text
/usr/local/sbin/tideon-ci-smoke-deploy
```

Esse arquivo existe, mas está protegido como `0700 root:root`. O usuário `tideonadmin` não conseguiu lê-lo porque não possui acesso Docker e `sudo -n` exigiu senha. A leitura do handler não foi contornada.

### Resposta objetiva

**O executor atual ainda é específico do `ci-smoke`.**

Evidências:

- o dispatcher contém uma regex hardcoded somente para `ci-smoke`;
- não há caso `alves-glass` ou `braga-imob`;
- não há allowlist multi-app visível no entrypoint;
- o handler de `ci-smoke` é específico e protegido;
- `/etc/tideon/ci-smoke-image-repo` não foi encontrado;
- não foi possível ler o handler para avaliar possíveis abstrações internas.

O que é reutilizável hoje é o padrão de entrypoint SSH restrito, validação de digest, encaminhamento a handler root e separação de diretório/estado. O suporte multi-app ainda precisaria ser projetado e instalado pelo responsável da VPS.

## 2. Acesso remoto

### CONFIRMADO NA VPS

Sessão estabelecida com:

```bash
ssh -i ~/.ssh/alves_glass_vps tideonadmin@187.127.57.142
```

Identidade remota:

```text
uid=1000(tideonadmin) gid=1000(tideonadmin)
groups=1000(tideonadmin),27(sudo),100(users)
```

Hostname:

```text
srv2248591
```

O usuário `tideondeploy` também existe:

```text
uid=1001(tideondeploy) gid=1001(tideondeploy) groups=1001(tideondeploy),100(users)
```

O grupo Docker existe, mas `tideonadmin` e `tideondeploy` não pertencem a ele. `sudo -n` foi tentado somente para leitura e exigiu senha. Nenhuma senha foi solicitada ou tentada.

### NÃO FOI POSSÍVEL VERIFICAR

- regras sudo completas;
- acesso efetivo de `tideondeploy` ao Docker;
- restrições `ForceCommand` do SSH;
- conteúdo de `authorized_keys` de `tideondeploy`.

## 3. Estado do sistema

### CONFIRMADO NA VPS

```text
Sistema: Ubuntu 24.04.5 LTS (Noble Numbat)
Kernel: 6.8.0-155-generic
Arquitetura: x86_64
Uptime: 8 days, 15:06 no momento da coleta
CPU: 2 vCPUs AMD EPYC 9355P
RAM: 7.8 GiB total, 7.0 GiB disponível
Swap: 2.0 GiB, 0 B utilizada
Disco raiz: 96 GiB, 6.2 GiB usados, 7% utilizado
```

Serviços systemd relevantes ativos:

- `docker.service`;
- `containerd.service`;
- `ssh.service`;
- `fail2ban.service`;
- `monarx-agent.service`;
- `rsyslog.service`;
- `cron.service`;
- `unattended-upgrades.service`;
- `ufw.service` habilitado.

### NÃO FOI POSSÍVEL VERIFICAR

O inventário completo de containers, imagens, volumes, networks, labels, mounts e projetos Compose não pôde ser obtido porque o usuário remoto não tem acesso à API Docker e `sudo -n` exige senha.

## 4. Executor central e dispatcher

### CONFIRMADO NA VPS — entrypoint

Arquivo:

```text
/usr/local/bin/tideon-deploy-entry
```

Metadados:

```text
tipo: script Bash UTF-8
modo: 0755
proprietário: root
grupo: root
tamanho: 469 bytes
modificação: 2026-12-09 05:37:59 UTC
sha256: 8a2a016a0ca7b026afcab7d6e558694db9f332501c15f2ec5061f59c61f173ea
```

Conteúdo funcional confirmado:

```bash
COMMAND="${SSH_ORIGINAL_COMMAND:-}"

case "$COMMAND" in
  ping)
    echo "TIDEON_DEPLOY_OK"
    exit 0
    ;;
esac

if [[ "$COMMAND" =~ ^deploy[[:space:]]ci-smoke[[:space:]](sha256:[a-f0-9]{64})$ ]]; then
  DIGEST="${BASH_REMATCH[1]}"
  exec sudo -n /usr/local/sbin/tideon-ci-smoke-deploy "$DIGEST"
fi

echo "Comando de deploy não autorizado." >&2
exit 1
```

O dispatcher usa `SSH_ORIGINAL_COMMAND`, aceita somente `ping` ou o deploy exato de `ci-smoke`, captura somente `sha256:<64 hexadecimais minúsculos>` e encaminha o digest ao handler por `sudo -n`.

Para comandos recusados, retorna `Comando de deploy não autorizado.` e exit code `1`.

### CONFIRMADO NA VPS — handler

Arquivo:

```text
/usr/local/sbin/tideon-ci-smoke-deploy
```

Metadados:

```text
tipo: arquivo regular
modo: 0700
proprietário: root
grupo: root
tamanho: 3171 bytes
modificação: 2026-12-09 18:36:38 UTC
```

### NÃO FOI POSSÍVEL VERIFICAR — handler

O conteúdo e o SHA-256 do handler não puderam ser obtidos por ausência de permissão. Permanecem desconhecidos:

- validação do repositório GHCR;
- seleção do Compose;
- uso de `CI_SMOKE_IMAGE`;
- política de pull;
- controle de concorrência;
- estado anterior;
- healthcheck;
- rollback;
- proteção de volumes/networks;
- logs e tratamento de falhas.

Não foi tentado nenhum contorno.

### NÃO ENCONTRADO

```text
/usr/local/bin/deploy-entry
/etc/tideon/ci-smoke-image-repo
```

### CONFIRMADO NA VPS — diretórios

```text
/etc/tideon
modo 0700, root:root

/var/lib/tideon-deploy
modo 0755, root:root

/var/lib/tideon-deploy/ci-smoke
modo 0700, root:root

/opt/tideon/apps
modo 0755, tideonadmin:tideonadmin

/opt/tideon/apps/ci-smoke
modo 0755, root:root
```

## 5. Aplicação `ci-smoke`

### CONFIRMADO NA VPS

Arquivo:

```text
/opt/tideon/apps/ci-smoke/compose.yaml
```

Metadados:

```text
modo: 0644
proprietário: root
grupo: root
tamanho: 327 bytes
sha256: dfacb1805aad0db5ebcbd3444b4a37324838098af34d087fa520a57f054c2287
```

Conteúdo funcional:

```yaml
name: tideon-ci-smoke

services:
  app:
    image: ${CI_SMOKE_IMAGE:?Imagem Docker nao configurada}
    restart: unless-stopped
    security_opt:
      - no-new-privileges:true
    read_only: true
    tmpfs:
      - /tmp:size=16m
    networks:
      - internal

networks:
  internal:
    driver: bridge
    internal: true
```

O Compose define projeto `tideon-ci-smoke`, serviço `app`, imagem por `CI_SMOKE_IMAGE`, `restart: unless-stopped`, `no-new-privileges`, filesystem read-only, tmpfs de 16 MiB e network `internal: true`.

### NÃO FOI POSSÍVEL VERIFICAR

Não foi possível consultar pela API Docker:

- container associado;
- imagem efetivamente instalada;
- digest atual;
- estado e healthcheck;
- networks efetivas;
- mounts;
- portas publicadas;
- labels;
- logs recentes.

Isso não prova que o container esteja ausente.

## 6. Infraestrutura compartilhada

### CONFIRMADO NA VPS

Sockets escutando no host durante a coleta:

```text
0.0.0.0:80
0.0.0.0:443
0.0.0.0:22
172.24.0.1:9100
127.0.0.1:3300
127.0.0.1:65529
127.0.0.1:9443
```

A coleta não associou os sockets a containers por falta de acesso à API Docker.

Serviços de host relevantes ativos incluem Docker, containerd, SSH, Fail2ban, UFW, Monarx Agent e unattended-upgrades.

### NÃO FOI POSSÍVEL VERIFICAR

Não foi possível confirmar individualmente via Docker:

- Traefik;
- Portainer;
- Prometheus;
- Node Exporter;
- Grafana;
- Redis;
- n8n;
- PostgreSQL;
- MongoDB;
- RabbitMQ;
- MinIO;
- outros containers;
- volumes e networks compartilhados.

## 7. Backups

### CONFIRMADO NA VPS

Binários:

```text
/usr/bin/restic
/usr/bin/rclone
```

Timers:

```text
tideon-backup.timer
  última execução registrada: 2026-12-21 06:00:11 UTC
  próxima execução: 2026-12-22 06:00:00 UTC

tideon-retention.timer
  última execução registrada: 2026-12-20 06:00:17 UTC
  próxima execução: 2026-12-27 07:00:00 UTC
```

Services relacionados:

```text
tideon-backup.service
tideon-retention.service
tideon-alert@.service
```

### NÃO FOI POSSÍVEL VERIFICAR

- configuração do Restic;
- configuração do rclone;
- repositório `Backups/VPS-Tideon/restic-tideon-v2`;
- último snapshot;
- retenção efetiva;
- inclusões/exclusões;
- logs detalhados.

Nenhum backup, restore, check ou prune foi executado.

## 8. Segurança e isolamento

### CONFIRMADO NA VPS

- `tideonadmin` pertence ao grupo `sudo`.
- `tideonadmin` e `tideondeploy` não pertencem ao grupo Docker.
- O dispatcher é root-owned e `0755`.
- O handler é root-owned e `0700`.
- `/etc/tideon` é root-owned e `0700`.
- O estado de `ci-smoke` é root-owned e `0700`.
- O Compose usa `no-new-privileges:true`.
- O Compose usa filesystem read-only.
- A network declarada é `internal: true`.
- O dispatcher recusa comandos diferentes de `ping` e do deploy exato de `ci-smoke`.

### NÃO FOI POSSÍVEL VERIFICAR

- regra sudo específica do handler;
- restrições SSH;
- acesso real de `tideondeploy` ao Docker;
- isolamento entre projetos Docker;
- volumes/networks compartilhados;
- mounts;
- política efetiva de firewall;
- exposição efetiva dos containers.

## 9. Capacidade multi-app

| Pergunta | Classificação | Resposta |
|---|---|---|
| O dispatcher aceita nomes diferentes de `ci-smoke`? | CONFIRMADO NA VPS | Não. A regex aceita somente `ci-smoke`. |
| Existe allowlist de aplicações? | CONFIRMADO NA VPS | Existe uma restrição efetiva hardcoded; não foi encontrada allowlist configurável. |
| O handler é genérico? | NÃO FOI POSSÍVEL VERIFICAR | O caminho é específico de `ci-smoke`; o conteúdo não pôde ser lido. |
| Os caminhos são isolados por aplicação? | PARCIALMENTE CONFIRMADO | `ci-smoke` possui diretório e estado próprios; não há cadastro multi-app confirmado. |
| Cada aplicação possui Compose próprio? | PARCIALMENTE CONFIRMADO | `ci-smoke` possui `compose.yaml`; outras aplicações não foram encontradas nesta coleta. |
| Estados e locks são independentes? | NÃO FOI POSSÍVEL VERIFICAR | O estado existe, mas o handler não foi lido. |
| Repositórios GHCR diferentes são suportados? | NÃO FOI POSSÍVEL VERIFICAR | O dispatcher recebe somente digest; o handler não pôde ser lido. |
| Como impedir impacto em outra aplicação? | PARCIALMENTE CONFIRMADO | O dispatcher limita o comando a `ci-smoke`; isolamento Docker não pôde ser confirmado. |
| O que é reutilizável? | CONFIRMADO NA VPS | Entrypoint SSH restrito, regex de digest, encaminhamento a handler root e separação de diretório/estado. |
| O que precisa ser adaptado? | RECOMENDAÇÃO | Dispatcher multi-app, allowlist, handler/manifesto, paths fixos, repositórios permitidos, locks e rollback. |

### Conclusão multi-app

O executor **não está pronto para receber outras aplicações**. O estado atual é um dispatcher dedicado a:

```text
deploy ci-smoke <digest>
```

## 10. Alves Glass

### NÃO ENCONTRADO

Na busca realizada nos caminhos acessíveis, não apareceram referências a `alves` ou `glass` em `/opt/tideon/apps`, `/etc/tideon` ou `/var/lib/tideon-deploy`, nem em nomes de containers, imagens, volumes ou networks acessíveis.

### NÃO FOI POSSÍVEL VERIFICAR

Como a API Docker não estava acessível e parte dos diretórios é protegida, essa ausência não prova que não exista nenhum vestígio remoto.

Não foi criado diretório, container, volume, network ou configuração Alves Glass.

## 11. Divergências em relação ao contrato histórico

### DOCUMENTADO HISTORICAMENTE

O contrato histórico previa:

```text
ping
deploy ci-smoke <digest>
```

e os caminhos do entrypoint, handler, estado e aplicação.

### CONFIRMADO NA VPS

Foram confirmados o entrypoint, handler, diretório da aplicação, diretório de estado, `ping`, `deploy ci-smoke <digest>` e a validação do digest no dispatcher.

### NÃO ENCONTRADO

```text
/etc/tideon/ci-smoke-image-repo
```

### NÃO FOI POSSÍVEL VERIFICAR

Não foi possível confirmar se o handler implementa controle de concorrência, atualização, healthcheck, rollback, registro de estado ou validação do repositório GHCR.

## 12. Pendências e recomendações

### R0 — preservar o `ci-smoke`

Não alterar o caso atual do dispatcher. Registrar antes de qualquer mudança futura o SHA-256, conteúdo, permissões, proprietário e regra sudo do dispatcher e do handler.

### R1 — obter leitura autorizada do handler

Um operador autorizado deve ler `/usr/local/sbin/tideon-ci-smoke-deploy` sem executar o script. Isso é necessário para concluir a auditoria do executor.

### R2 — definir dispatcher multi-app

A extensão futura deve preservar `ci-smoke`, adicionar allowlist explícita, validar nomes sem paths arbitrários, validar repositórios GHCR por aplicação, fixar diretório/projeto Compose, manter estado e locks separados, recusar `down -v`/prune e definir rollback por aplicação.

### R3 — decidir digest simples ou manifesto

O contrato atual é suficiente para `ci-smoke`. O Alves Glass possui runtime, migrations e bootstrap MinIO; recomenda-se manifesto versionado ou handler específico, em vez de sobrecarregar um digest único com uma convenção implícita.

### R4 — não instalar Alves Glass ainda

Não publicar, instalar ou habilitar o workflow Alves Glass até concluir a leitura autorizada do handler, definir o contrato central, validar isolamento Docker e aprovar a extensão.

## 13. Classificação consolidada

### CONFIRMADO NA VPS

- Acesso SSH com `tideonadmin` funcionou.
- Host `srv2248591`.
- Ubuntu 24.04.5 LTS.
- Kernel 6.8.0-155-generic.
- Arquitetura x86_64.
- 2 CPUs, 7.8 GiB RAM e 2 GiB swap.
- Docker service ativo.
- Docker Compose v5.8.1.
- Entrypoint real `/usr/local/bin/tideon-deploy-entry`.
- Dispatcher hardcoded para `ping` e `deploy ci-smoke <digest>`.
- Handler em `/usr/local/sbin/tideon-ci-smoke-deploy`.
- Handler `0700 root:root`.
- `/opt/tideon/apps/ci-smoke/compose.yaml`.
- Compose com network interna, filesystem read-only e `no-new-privileges`.
- Estado `/var/lib/tideon-deploy/ci-smoke`.
- Restic e rclone instalados.
- Timers `tideon-backup.timer` e `tideon-retention.timer`.
- Ausência de caso `alves-glass` no dispatcher.

### DOCUMENTADO HISTORICAMENTE

- Fluxo `testes → GHCR → SSH → deploy ci-smoke <digest>`.
- Contrato histórico `ping` e `deploy ci-smoke <digest>`.
- Alves Glass como futura aplicação de homologação.

### NÃO ENCONTRADO

- `/usr/local/bin/deploy-entry`.
- `/etc/tideon/ci-smoke-image-repo`.
- Referências acessíveis a Alves Glass.

### NÃO FOI POSSÍVEL VERIFICAR

- conteúdo do handler;
- digest atualmente instalado;
- containers, imagens, volumes e networks Docker;
- regras sudo completas;
- configuração Restic/rclone;
- rollback, healthcheck e locks;
- isolamento efetivo entre aplicações.

### RECOMENDAÇÃO

Tratar o executor como específico de `ci-smoke` até obter leitura autorizada do handler e definir formalmente o contrato multi-app.

## 14. Encerramento

Relatório salvo localmente em:

```text
/home/wpossidonio/Documentos/Freelancer/Back-end/api-alves-glass-clone-feature007-devops-homologacao-tideon/AUDITORIA-REMOTA-ESTADO-ATUAL-TIDEON.md
```

Nenhuma alteração foi realizada na VPS.

Não foram executados `deploy`, Docker Compose, Docker pull/push/build, start/stop/restart, backup/restore/check/prune, migrations, bootstrap ou alterações de arquivos, permissões, usuários, grupos, SSH, firewall ou Traefik.

A única ação local foi a criação deste relatório.
