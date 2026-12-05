import { config as loadEnvFile } from "dotenv";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { logger } from "./logger.js";
import { createRealtimeServer } from "./realtime-server.js";

// Carrega o .env da raiz do monorepo para desenvolvimento local (`pnpm dev`).
// Em Docker/produção as variáveis já vêm do ambiente do container, e como
// dotenv nunca sobrescreve variáveis já definidas, isto é um no-op seguro
// caso o arquivo não exista ou as chaves já estejam no ambiente.
loadEnvFile({ path: fileURLToPath(new URL("../../../.env", import.meta.url)) });

async function main(): Promise<void> {
	const config = loadConfig();

	const server = await createRealtimeServer({
		hmacSecret: config.INGEST_HMAC_SECRET,
		jwtKey: config.JWT_KEY,
		corsOrigins: config.CORS_ORIGINS,
		timestampToleranceSeconds: config.INGEST_TIMESTAMP_TOLERANCE_SECONDS,
		maxBodyBytes: config.MAX_BODY_BYTES,
		logger,
		...(config.REDIS_URL !== undefined ? { redisUrl: config.REDIS_URL } : {}),
	});

	const port = await server.listen(config.PORT);
	logger.info("server listening", {
		port,
		redisEnabled: Boolean(config.REDIS_URL),
	});

	// `once`: um segundo sinal cai no comportamento padrão do Node e
	// encerra o processo na hora, caso o `close()` demore.
	async function shutdown(signal: NodeJS.Signals): Promise<void> {
		logger.info("shutting down", { signal });

		// `io.close()` hoje não rejeita, mas uma exceção inesperada vira um
		// log JSON do `logger` em vez do stack padrão de rejeição do Node.
		try {
			await server.close();
			process.exit(0);
		} catch (error) {
			logger.error("shutdown error", {
				error: error instanceof Error ? error.message : String(error),
			});
			process.exit(1);
		}
	}

	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		process.once(signal, () => void shutdown(signal));
	}
}

try {
	await main();
} catch (error) {
	logger.error("fatal startup error", {
		error: error instanceof Error ? error.message : String(error),
	});
	process.exit(1);
}
