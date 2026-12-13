# n8n local — estado e limites

Compose opt-in: `docker-compose.n8n-local.yml`. Não usar `down -v`: o volume
`feature006-n8n-local-data` guarda o SQLite e a chave de criptografia do n8n.

Comandos de operação (a partir da raiz do repositório):

```sh
docker compose -f docker-compose.n8n-local.yml -p feature006-n8n-local up -d
docker network connect feature006-n8n-api-private api-alves-glass-dev # uma vez, se ainda não conectado
docker compose -f docker-compose.n8n-local.yml -p feature006-n8n-local ps
bash scripts/feature006-n8n-editor.sh start # requer socat no host local
# editor: http://127.0.0.1:5678
bash scripts/feature006-n8n-editor.sh stop
```

O container da API é conectado manualmente **sem reinício**, pois seu Compose
existente não foi modificado. Essa conexão não persiste se a API for recriada:
reconectar após recriações, antes de criar qualquer workflow. A rede `internal`
tem apenas API e n8n; o n8n não ingressa na rede do PostgreSQL, não recebe
credenciais do banco, não recebe socket Docker nem bot Telegram. O n8n usa
SQLite no volume próprio. A API mantém sua rede original para o banco.

O encaminhamento do editor roda como processo local separado (não é serviço
Docker nem túnel externo). Após recriar o n8n, executar `stop` e `start`
novamente para atualizar o IP. Não é disponibilizado em outros endereços.

## Verificações locais (03/12/2026)

- n8n respondeu `200` em `/healthz` dentro do container; reinício preservou
  `database.sqlite` e um arquivo de prova no volume próprio.
- n8n recebeu `401` da API por HTTP via `api-alves-glass-dev:3000`:
  conectividade confirmada, sem credencial enviada. API recebeu `200` do
  healthcheck do n8n na rede privada.
- Acesso a `postgres-alves-glass-rebuild:5432` e ao gateway da rede privada
  na porta publicada `5433` expirou a partir do n8n. Isso é um teste de
  conectividade, não uma auditoria completa de todos os caminhos de rede.
- API permaneceu em execução e os dois PostgreSQL existentes permaneceram
  saudáveis. 83 testes unitários e 1 teste de contrato de agendamentos passaram.
  Suite PostgreSQL de agendamentos não foi executada: bloqueio de segurança
  `FEATURE006_ISOLATED_POSTGRES_GATE_CLOSED` sem aprovação de testes isolados.

## Editor local e limite do Docker

Neste daemon, `internal: true` impede publicar uma porta do container mesmo
se configurada no Compose. O Compose não publica portas: o script
`scripts/feature006-n8n-editor.sh` usa `socat` **no host** e aceita conexões
somente em `127.0.0.1:5678`, encaminhando ao IP do n8n na rede privada.
`/healthz` respondeu `200` após o n8n ficar pronto, e `ss` mostrou escuta
somente em `127.0.0.1`. O host também consegue acessar diretamente o IP da
rede privada; não se trata de isolamento absoluto contra processos no host.
Não trocar por bridge com saída indiscriminada: PostgreSQL já publica portas
no host e poderia ser acessível pelo gateway.

## Telegram / HTTPS

`WEBHOOK_URL` não é configurada sem URL HTTPS de desenvolvimento confirmada.
Nenhum túnel, Traefik, webhook ou bot foi iniciado. Para o futuro: definir
HTTPS de desenvolvimento com autorização explícita; separar token do webhook
Telegram e chave n8n→API; validar origem/integridade do update na fronteira
da API e deduplicar `update_id` duravelmente. Manter a ativação em
`409 telegramOriginUnverified` até essa validação. A rede `internal` não
fornece saída para Telegram: qualquer mudança de egress exige nova análise
de isolamento das portas publicadas no host.