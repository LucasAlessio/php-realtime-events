import type { EventPublisher } from "./core/publisher.js";
import { createHttpServer } from "./http/server.js";
import type { Logger } from "./logger.js";
import { createGateway } from "./realtime/gateway.js";

export interface RealtimeServerOptions {
	hmacSecret: string;
	jwtKey: Uint8Array;
	corsOrigins: string[];
	timestampToleranceSeconds: number;
	maxBodyBytes: number;
	logger: Logger;
	redisUrl?: string;
}

export interface RealtimeServer {
	/** Começa a escutar e resolve com a porta real (a efêmera, quando `port = 0`). */
	listen(port: number): Promise<number>;
	/** Fecha o Socket.IO (sockets e adapter) e o servidor HTTP. Funciona antes e depois do `listen`. */
	close(): Promise<void>;
}

/**
 * Monta o servidor completo: HTTP de ingestão + gateway Socket.IO na mesma
 * porta. É o único lugar que chama `createHttpServer` e `createGateway`.
 *
 * Não toca em `process` nem escreve logs de ciclo de vida — isso é do
 * chamador (entrypoint, teste, script).
 */
export async function createRealtimeServer(opts: RealtimeServerOptions): Promise<RealtimeServer> {
	// O servidor HTTP precisa de um EventPublisher para a rota de ingestão,
	// mas o publisher real só existe depois que o gateway Socket.IO sobe (ele
	// é criado a partir do próprio httpServer). Resolvemos essa referência
	// circular com um proxy fino, preenchido assim que o gateway estiver
	// pronto. O proxy nunca sai deste módulo.
	const publisherBox: { current?: EventPublisher } = {};
	const publisherProxy: EventPublisher = {
		publish: (rooms, event) => publisherBox.current?.publish(rooms, event),
	};

	const httpServer = createHttpServer({
		publisher: publisherProxy,
		logger: opts.logger,
		hmacSecret: opts.hmacSecret,
		timestampToleranceSeconds: opts.timestampToleranceSeconds,
		maxBodyBytes: opts.maxBodyBytes,
	});

	const gateway = await createGateway({
		httpServer,
		jwtKey: opts.jwtKey,
		corsOrigins: opts.corsOrigins,
		logger: opts.logger,
		...(opts.redisUrl !== undefined ? { redisUrl: opts.redisUrl } : {}),
	});
	publisherBox.current = gateway.publisher;

	let listenCalled = false;

	return {
		listen(port) {
			if (listenCalled) {
				return Promise.reject(new Error("RealtimeServer.listen() já foi chamado"));
			}
			listenCalled = true;

			return new Promise<number>((resolve, reject) => {
				const onError = (err: Error): void => reject(err);
				httpServer.once("error", onError);
				httpServer.listen(port, () => {
					httpServer.off("error", onError);
					const address = httpServer.address();
					if (address === null || typeof address === "string") {
						reject(new Error("endereço inesperado do servidor HTTP"));

						return;
					}
					resolve(address.port);
				});
			});
		},

		// `io.close()` desconecta os sockets, fecha o adapter e depois fecha o
		// `httpServer` anexado — e resolve mesmo se o HTTP ainda não escutava.
		close: () => gateway.io.close(),
	};
}
