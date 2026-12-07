# Realtime Events

Servidor que entrega ao navegador as notificações que o backend PHP recebe de
um parceiro, para o front atualizar partes da tela sem recarregar a página.

## Language

**Identity**:
A identidade autenticada de uma conexão: o tenant e o usuário, lidos dos
claims do token.
_Avoid_: Principal, sessão, usuário logado

**Envelope**:
Uma notificação como o PHP a envia ao servidor, com tipo, versão, audiência e
payload.
_Avoid_: mensagem, request

**Batch**:
Um conjunto de envelopes em uma requisição, aceito ou rejeitado por inteiro.
_Avoid_: lote, lista de eventos
