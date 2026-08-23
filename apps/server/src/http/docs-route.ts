import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

export interface DocsRouteDeps {
	/** Diretório absoluto de `docs/api` (gerado por `pnpm docs:generate`, ver
	 * `apps/server/scripts/generate-api-docs.mts`). */
	docsDir: string;
}

// Allowlist de extensão — os únicos tipos de arquivo que `docs/api` contém.
// Qualquer coisa fora disto (inclusive sem extensão) é 404, o que também
// fecha a porta para servir algo além do que o gerador escreveu ali.
const CONTENT_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".yaml": "application/yaml; charset=utf-8",
	".yml": "application/yaml; charset=utf-8",
	// Sem tipo MIME padrão para TypeScript — text/plain garante que o
	// navegador mostra o arquivo em vez de tentar baixá-lo.
	".ts": "text/plain; charset=utf-8",
	// Bundles vendorizados do Scalar/AsyncAPI (docs/api/vendor/, ver
	// generate-api-docs.mts#vendorAssets) — o único motivo de servir .js/.css.
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
};

function sendPlainText(res: ServerResponse, status: number, message: string): void {
	res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
	res.end(message);
}

/**
 * Serve os artefatos estáticos de `docs/api` (OpenAPI, AsyncAPI, JSON
 * Schema, o `.d.ts` sem dependências, e a UI em `index.html`) sob `/docs`.
 * `GET /docs` e `GET /docs/` resolvem para `index.html`; qualquer outro
 * caminho sob `/docs/` é relativo a `docsDir`.
 *
 * Normaliza e confere que o caminho resolvido continua dentro de `docsDir`
 * antes de ler — sem isso, `/docs/../../.env` escaparia do diretório.
 */
export async function handleDocsRequest(
	req: IncomingMessage,
	res: ServerResponse,
	deps: DocsRouteDeps,
): Promise<void> {
	// `req.url` pode trazer querystring (`/docs/openapi.json?x=1`) — só o
	// pathname importa para resolver um arquivo em disco.
	const { pathname } = new URL(req.url ?? "/", "http://localhost");
	const afterPrefix = pathname === "/docs" ? "/" : pathname.slice("/docs".length);
	const subPath = afterPrefix === "/" || afterPrefix === "" ? "/index.html" : afterPrefix;

	const ext = path.extname(subPath);
	const contentType = CONTENT_TYPES[ext];
	if (!contentType) {
		sendPlainText(res, 404, "not_found");

		return;
	}

	const resolved = path.resolve(deps.docsDir, `.${subPath}`);
	if (resolved !== deps.docsDir && !resolved.startsWith(deps.docsDir + path.sep)) {
		sendPlainText(res, 404, "not_found");

		return;
	}

	try {
		const body = await readFile(resolved);
		res.writeHead(200, { "Content-Type": contentType });
		res.end(body);
	} catch {
		sendPlainText(res, 404, "not_found");
	}
}
