# Realtime Events

Servidor que entrega ao navegador as notificações que o backend PHP recebe de
um parceiro, para o front atualizar partes da tela sem recarregar a página.

## Language

**Identity**:
A identidade autenticada de uma conexão: o tenant e o usuário, lidos dos
claims do token.
_Avoid_: Principal, sessão, usuário logado
