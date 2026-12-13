# Feature 006 ↔ Feature 004 — contrato interno de endereço de execução (G-004)

**Autoridade**: somente Feature 004 persiste e fornece endereço de **execução da OS** a consumidor interno autorizado; Feature 006 não o cria/modifica, não lê `OrderAddress` legado como substituto e não aceita endereço digitado para instalação. O produtor é `ServiceOrderService.resolveInstallationServiceOrder` e o consumidor é `InstallationAddressAdapter.resolveInstallationAddress`, ambos na mesma transação PostgreSQL da agenda.

## Leitura interna mínima

`resolveInstallationServiceOrder({serviceOrderId,actorId,sectorId,transactionContext})` → `{serviceOrderId,clientId,sectorId,executionAddress:{cep,rua,number_house,bairro,cidade,uf,complemento?},addressVersionOrFingerprint}`. `service_orders.execution_address` é cópia JSONB independente, inicialmente opcional para compatibilidade com OS antigas; somente endereço completo torna instalação elegível. `execution_address_revision` começa em 1 e aumenta por alteração; o fingerprint SHA-256 inclui revisão e endereço. A cópia do cliente só ocorre por `copyClientAddress: true` no cadastro ou na atualização, persistida na OS. O ator deve estar ativo, no setor (salvo admin) e ter permissão **READ_INTERNAL da OS** (admin conforme ACL da 004). O produtor obtém `FOR UPDATE` da OS dentro da transação recebida, depois de verificar grant e permissão. O consumidor também confirma correspondência entre `clientId` enviado e o cliente da OS. Aceita apenas OS `ACTIVE` com `REGISTERED`, `AWAITING_SUPPLIER`, `IN_PRODUCTION` ou `AWAITING_DELIVERY`; agendar não conclui produção nem encerra OS. `COMPLETED`, `CANCELLED` e demais estados administrativos são inelegíveis. O prazo `due_at` permanece independente do horário da agenda.

## Semântica de falha

- OS não localizada/inacessível, setor divergente ou cliente incoerente: 404 sem revelar existência/cliente de outro setor; usuário sem permissão aplicável: 404 sem vazamento após autorização de agenda (403 na autorização de agenda).
- Contrato indisponível/sem transação: 503; OS inelegível ou sem endereço utilizável: 409. **Instalação não é confirmada** em nenhum destes casos; prévia pode informar bloqueio, nunca prometer aceite.
- Após aceite, gravar `address_snapshot` histórico e origem OS; mudanças posteriores na OS não reescrevem agenda. Alteração do compromisso requer novo comando autorizado, revalidação, auditoria e sincronização.
- Visita/manutenção: cliente informado e endereço próprio obrigatório; OS opcional apenas como referência informativa autorizada/coerente com cliente, sem trocar endereço do compromisso nem escrever na OS.

**Ordem de aceite**: validar migration completa e produtor 004 em PostgreSQL isolado → validar consumidor e lotes 006 com concorrência real → verificar T019/T020/T037 individualmente. Não bloquear visitas/manutenções; não alterar `ServiceOrderService.complete`.
