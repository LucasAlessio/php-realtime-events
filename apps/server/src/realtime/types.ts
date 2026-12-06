import type { Identity } from "../core/room-policy.js";

/** Dados anexados a `socket.data` pelo middleware de autenticação
 * (realtime/auth.ts) e usados por todo o resto do gateway. */
export type AuthenticatedSocketData = Identity;
