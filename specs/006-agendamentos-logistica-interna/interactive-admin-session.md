# Login interativo isolado para a Feature 006

No terminal local do operador (não compartilhe a senha), execute:

```sh
cd /home/wpossidonio/Documentos/Freelancer/Back-end/api-alves-glass-clone-feature006
node scripts/feature006-check-admin-session.js
```

Este comando apenas verifica a conta existente, a conexão PostgreSQL 17 isolada, autentica via `POST /session/user`, valida `/check-auth` e imediatamente encerra a sessão via `POST /session/logout`. Exige TTY para ler a senha sem eco; não aceita senha na linha de comando, não registra senha nem cookies e não cria agendamentos. A saída informa somente o resultado e o ID do ator. O helper `withFeature006AdminHttpSession` permite a um runner opt-in futuro executar chamadas HTTP oficiais **dentro** da sessão antes do logout, sem retornar cookies ao chamador; ele não é ativado por este comando.

**Gate da campanha real:** antes de qualquer CREATE remoto, disponibilizar localmente a captura administrativa datada da configuração de compartilhamento da agenda Vidraçaria Alves Glass (nome/ID, público, organização e lista de pessoas/grupos); inspecionar a imagem e comparar o ID ao `.env` isolado. Uma descrição verbal não substitui a verificação da imagem quando ela não está acessível. Não colocar dados pessoais ou capturas de credenciais em arquivos versionados. Sem confirmação e sessão interativa disponível no **mesmo processo da campanha**, não ligar as flags remotas nem criar agendamento, Outbox ou operação Google. Uma sessão de verificação já encerrada não pode ser reutilizada.