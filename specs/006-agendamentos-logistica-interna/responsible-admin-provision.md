# Provisionamento manual do administrador autorizado — Feature 006

No **terminal interativo local** do operador, execute:

```sh
cd /home/wpossidonio/Documentos/Freelancer/Back-end/api-alves-glass-clone-feature006
node scripts/feature006-provision-responsible-admin.js
```

O comando exige `NODE_ENV=test` ou `development`, PostgreSQL `feature006_test` em `127.0.0.1:55417` e entrega `LOCAL` com todas as flags remotas desligadas. Solicita uma frase de confirmação e a senha sem eco; **não** passe a senha como argumento, variável de ambiente ou arquivo, e não compartilhe o terminal durante a digitação. Cancele com Ctrl+C se não desejar prosseguir. O cadastro é restrito ao e-mail expressamente autorizado pelo responsável; contas existentes são recusadas, nunca promovidas nem alteradas. Este comando não modifica nem substitui o bootstrap `@example.test`.

Após cadastrar via `UserService.registerUser` (hash Argon2id do Model), o próprio processo autentica com `POST /session/user` em uma instância HTTP efêmera da API, verifica `/check-auth` e utiliza o ID retornado para chamar `ScheduleSectorCalendarMappingService.put`. Confirma `PREPARED` e auditoria no PostgreSQL, encerra a sessão e para a API. A saída mostra somente códigos de status, IDs e versão; não mostra senha, hash ou JWT. Não há escrita Google nem inicialização de workers.

**Falha parcial:** se o cadastro concluir mas login/mapeamento falhar, a conta e a evidência de falha permanecem para análise. Uma nova execução recusa a duplicidade; **não** redefina senha nem altere role para forçar uma repetição. Privacidade/compartilhamento Google continuam sendo gate independente para qualquer campanha externa.