# Feature 006 ↔ Feature 004 — contrato mínimo de endereço (dependência, não implementado)

**Autoridade**: somente Feature 004 fornece endereço de **execução da OS** a consumidor interno autorizado; Feature 006 não o cria/modifica, não lê `OrderAddress` legado como substituto e não aceita endereço digitado para instalação. Este documento propõe a interface consumidora; entrega do produtor requer evolução separada e autorização própria de 004.

## Leitura interna mínima

`resolveInstallationServiceOrder({serviceOrderId,actorId,sectorId,transactionContext})` → `{serviceOrderId,clientId,sectorId,executionAddress:{...},addressVersionOrFingerprint}`. O endereço estruturado e não vazio precisa identificar o local efetivo de execução; esquema/identidade de versão definidos em acordo com 004, sem presumir coluna ou FK existente. Produzir somente se OS existir, não estiver inadequada à consulta aprovada, cliente/setor correspondam e ator possuir permissão **do domínio OS** para esta leitura. Acesso à agenda não concede permissão de OS. Na mesma operação de aceitação, verificar novamente setor, cliente, vínculo e endereço estável/versão; se a interface de 004 não puder participar da transação local, implementar verificação de versão sob protocolo consistente ou negar confirmação até existir contrato que elimine a corrida entre consulta e aceitação.

## Semântica de falha

- OS não localizada/inacessível: 404 sem revelar existência/cliente de outro setor; setor divergente/cliente incoerente: 409; usuário sem permissão aplicável: 403 ou 404 sem vazamento.
- Contrato ainda não implementado/indisponível: 503; OS sem endereço utilizável: 409. **Instalação não é confirmada** em nenhum destes casos; prévia pode informar bloqueio, nunca prometer aceite.
- Após aceite, gravar `address_snapshot` histórico e origem OS; mudanças posteriores na OS não reescrevem agenda. Alteração do compromisso requer novo comando autorizado, revalidação, auditoria e sincronização.
- Visita/manutenção: cliente informado e endereço próprio obrigatório; OS opcional apenas como referência informativa autorizada/coerente com cliente, sem trocar endereço do compromisso nem escrever na OS.

**Ordem de entrega**: especificar/aprovar contrato 004 → implementar/testar 004 separadamente → validar integração 006 em PostgreSQL isolado → liberar confirmação de instalação. Não bloquear núcleo de visitas/manutenções nem alterar Feature 004 nesta rodada.
