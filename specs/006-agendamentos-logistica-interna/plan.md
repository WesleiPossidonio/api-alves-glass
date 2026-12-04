# Implementation Plan: 006 — Agendamentos e Logística Interna

**Branch**: `feature/006-agendamentos-logistica-interna` | **Date**: 2026-11-24 | **Spec**: [spec.md](spec.md)
**Input**: 24 RF, 6 RNF, 12 SC e 25 CA; D-01 a D-09.1 consolidadas. **Status**: fases 0/1 documentais, sem execução ou implementação.

## Summary

PostgreSQL é autoridade de compromissos, reservas e histórico. A API monolítica valida setor, OS, elegibilidade e concorrência; transações persistem estado, idempotência e intenção externa. Integração backend reexecutável publica na agenda Google setorial e reconcilia alterações externas sem importar comandos. Admin habilita Telegram → API registra autorização/convite/intenção Outbox → worker da infraestrutura existente → Evolution API → WhatsApp cadastrado → colaborador inicia bot Telegram; n8n recebe/processa mensagens, callbacks e áudio, interpreta, consulta, apresenta propostas/botões e orquestra fluxos Telegram sem enviar convites. API resolve identidade e confirma comandos autorizados por callback original segregado. Instalação fica bloqueada até a Feature 004 entregar contrato autorizado de endereço de execução.

## Procedimento Spec Kit

Seguido o fluxo de fases 0 (pesquisa) e 1 (modelo, contratos, quickstart) do `plan.md` e `plan-template.md` oficiais instalados no CLI Spec Kit. O checkout não possui `.specify/scripts/*`, `.specify/templates/*` ou `.specify/extensions.yml`; `.specify/feature.json` aponta para a Feature 002. Por isso não executar setup que selecionaria outra feature nem reconstruir/copiar scripts; artefatos equivalentes produzidos diretamente em `specs/006-agendamentos-logistica-interna/`. Sem hooks locais antes/depois, atualização automática de contexto ou `/speckit.tasks`. `spec.md` não rastreado foi preservado sem alteração.

## Technical Context

- **Language/Version**: JavaScript ESM, Node.js 22 previsto no repositório; confirmar imagem/runtime na implementação.
- **Dependencies**: Express 5, Sequelize 6/CLI convencional, pg, Yup, JWT/cookie, amqplib, googleapis existentes. Não adicionar bibliotecas antes de demonstrar necessidade.
- **Storage**: PostgreSQL canônico; migrations aditivas `src/database/migrations/` com `public.SequelizeMeta`. MongoDB existente para projeções de OS/estoque não é fonte de agenda. RabbitMQ existente transporta entregas at-least-once.
- **Testing**: `node:test` unit/contract/integration e CI atuais; PostgreSQL/RabbitMQ reais em ambiente isolado na implementação. Nenhum teste de integração executado nesta etapa.
- **Target**: API Linux monolítica, dois setores iniciais, Google Calendar setorial e interface Telegram/n8n sob ativação condicionada.
- **Performance/scale**: sem SLO ou volume aprovado; dimensionar limites de lista, lote, polling e retries antes de ativar em produção, com medição.
- **Constraints**: `[início,fim)`, `America/Sao_Paulo`, sem expediente/buffer; sessão + Origin/CSRF no browser, identidade de máquina separada; sem acesso transversal; sem banco/worker/Outbox/CI duplicados.

## Constitution Check — antes da pesquisa e após o desenho

| Gate | Verificação após a fase 1 |
| --- | --- |
| I: PostgreSQL, transação, migrations | PASSA no desenho: reservas e intenções na mesma transação, migrations aditivas, nenhum `sync`/metadata paralelo. |
| II: independência OS/estoque | PASSA: leitura autorizada de OS, snapshot histórico; nenhuma mudança automática em OS/estoque/orçamentos. |
| III: sessão, CSRF, ownership | PASSA condicionado à implementação: `requireUser` e proteção Origin/CSRF vigentes no browser; integração máquina autenticada à parte; ator/status/setor revalidados no serviço. |
| IV: idempotência e at-least-once | PASSA no desenho: comando idempotente na transação, deduplicação de entregas separada, reconciliação externa; sem exactly-once distribuído. |
| V: evidência operacional | PASSA no desenho: quickstart e testes reais planejados, alertas para backlog/falha; execução pendente. |
| Camadas e governança | PASSA: Route → Controller → Service → Repository → Model; sem edição de migrations existentes, Constituição ou artefatos de outras features. |

Não há exceções constitucionais aprovadas nem violação necessária. PASSA refere-se somente ao **desenho**, não à implementação ou liberação operacional.

## Project Structure

```text
specs/006-agendamentos-logistica-interna/
  spec.md  plan.md  research.md  data-model.md  quickstart.md
  contracts/http-api.md  contracts/os-address.md  contracts/calendar-delivery.md  contracts/telegram-api.md
src/routes.js
src/app/meddleawares/           # auth.js, authorize.js, integração máquina a delimitar
src/app/controllers/            # novos controllers de agenda/configuração
src/app/services/               # casos de uso, disponibilidade, integração e renderização
src/app/repositories/           # acesso transacional à agenda e infraestrutura existente
src/app/models/                 # Models do domínio sem cadastrar User/Client/Sector novamente
src/database/index.js           # registro explícito de associações
src/database/migrations/        # apenas novas migrations Sequelize CLI
tests/unit/ tests/integration/  # testes futuros; não gerados aqui
```

## Desenho por fase de implementação futura (não tarefas geradas)

1. **Dependências**: verificar esquema atual e ordem de migrations; acordar interface autorizada de endereço com a Feature 004 em evolução separada. Bloquear instalações até o contrato estar entregue; visitas/manutenções independem dele.
2. **Núcleo**: adicionar tabelas/modelos de agenda, veículos, impedimentos, reservas/guardas, histórico, operações idempotentes e prévias; serviço de autorização setorial; transações e testes de concorrência real. Não reutilizar atribuição de OS como escala.
3. **HTTP/lotes**: implementar operações da [API planejada](contracts/http-api.md), prévia sem reserva e confirmação atômica; versão otimista e resposta idempotente.
4. **Projeção externa**: estender padrões de Outbox/RabbitMQ e execução supervisionada já existentes com tratamento de eventos de agenda, entregas e reconciliação; mapear agenda/ACL por setor; não usar n8n para escrita.
5. **Apresentação/canal**: template Calendar persistente versionado com captura durável por operação; habilitação admin para usuário existente, convite individual opaco/temporário/único e número cadastrado validado pela API, sem PII no link. Persistir convite e intenção de envio na Outbox existente; worker chama diretamente Evolution API com timeout, credenciais no servidor e mensagem fixa. Admin consulta estado, pode reenviar sob limites compartilhados de 15 minutos/3 em janela móvel de 24 horas, idempotência e lock duráveis por colaborador; tentativa incerta conta e não é reenviada automaticamente, erro comprovadamente pré-chamada não consome cota. Distinguir aceite técnico de entrega comprovada. WhatsApp não prova identidade. Depois de iniciar o bot, contato próprio (`contact.user_id` = remetente) de ingresso verificável, telefone cadastrado validado/unívoco, convite válido não consumido, usuário ativo, habilitação vigente e Telegram ID livre são exigidos antes do vínculo; consumo atômico, boas-vindas pelo n8n e nova autorização/convite após revogação. n8n processa texto/áudio/IA e mostra propostas; API oferece REST máquina escopada, revalida vínculo/setor e só confirma callback original em ingresso segregado. Reutilizar idempotência, prévia de lote e auditoria quando compatíveis; persistir apenas metadados mínimos de segurança, sem impor `TelegramLink`/`TelegramProposal`, Redis ou histórico de conversa. Ativar apenas após prova do ingresso, retenção e credenciais.

## Rastreabilidade

| Fonte | Desenho / validação |
| --- | --- |
| RF-001–004, RF-014, RF-016, RF-024; CA-01, CA-12–14 | modelo, autorização, contrato OS e HTTP; testes setoriais |
| RF-005–007, RF-017–018; CA-05–08, CA-25 | guardas transacionais, impedimentos, lotes e testes PostgreSQL |
| RF-008–009, RF-013, RF-015; CA-02–04, CA-09–11, CA-16–18 | contrato de entrega/recuperação Calendar e outbox |
| RF-010–012; CA-15 | contrato Telegram e validação de privacidade/identidade |
| RF-019–023; CA-19–24 | template/renderização/captura por operação e testes |
| RNF-001–006; SC-001–012 | gates constitucionais, contratos e matriz de validação em quickstart |

## Riscos e gates

- Feature 004 ainda não expõe endereço de execução: **gate de instalações**, não substituir por `OrderAddress` nem pelo endereço cadastral.
- Middleware atual verifica sessão e role, mas não demonstra checagem uniforme de `status_users` em toda rota: revalidar status e grants no serviço, inclusive admin/Telegram, e testar revogação concorrente.
- Publicadores/consumidores existentes são específicos de OS/estoque; compartilhar infraestrutura e runner supervisionado, porém estender tratamento de agenda sem alegar consumidor Google já implementado. Verificar topologia efetiva antes de alterar código.
- Configuração de agendas/ACL Google, conta técnica, políticas de IA/Telegram/n8n e descarte de execuções/áudio/transcrições são **gates de ativação**. Para convites, Evolution API é o serviço de envio aprovado; versão, modalidade oficial/não oficial, instância, contrato de status, credenciais, configuração de canal, consentimento aplicável e template exigido pelo provedor, TTL, retenção e taxa global da instância seguem pendentes. Confirmar fonte de telefone confiável/unívoca, conciliação de tentativas incertas e topologia que permita n8n receber callbacks sem controlar o ingresso original. Limites internos de 15 min/3 em 24 h não evitam necessariamente bloqueios do WhatsApp. Sem essas decisões e provas, G-Telegram permanece fechado. Eventuais limites de lote/paginação e cronogramas de polling exigem parametrização/teste operacional.
- Exclusão PostgreSQL com ranges/GiST pode precisar extensão `btree_gist` e permissão de DDL: guardas por recurso com locking transacional são a estratégia suficiente escolhida; testar com duas conexões reais e todos os caminhos de escrita antes de liberar. Restore/rollback de migrations com dados requer plano seguro, não `DROP` indiscriminado.
- Instantes passados, se forem exigidos, dependem de aprovação funcional específica; não inventar política nesta etapa.

## Complexity Tracking

Sem violação constitucional. Tabelas de guardas, operação e entrega são necessárias para exclusão mútua entre impedimentos/agendamentos, idempotência e efeito externo recuperável; não se trata de segundo banco, cadastro de colaborador, agendador ou worker independente.

## Prontidão

Desenho apto para decomposição posterior em `/speckit.tasks`, **não** para implementação/deploy automáticos. Gates de instalação e ativação externa estão identificados; nenhum requisito funcional aprovado foi reaberto. Não executar `/speckit.tasks` nesta rodada.
