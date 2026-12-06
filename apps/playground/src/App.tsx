import {
	REALTIME_CHANNEL,
	SUBSCRIBE_EVENT,
	UNSUBSCRIBE_EVENT,
	type ClientEvent,
	type SubscribePayload,
} from "@realtime-events/contracts";
import { useEffect, useState } from "react";
import { io } from "socket.io-client";

const SERVER_URL = import.meta.env["VITE_SERVER_URL"] ?? "http://localhost:4000";
const DEMO_ORDER_ID = 123;

type Status = "connecting" | "connected" | "reconnecting" | "disconnected" | "error";

/**
 * Em produção isto é um fetch para o endpoint do PHP
 * (`/api/realtime/token`). Aqui ele bate no middleware de dev definido em
 * vite.config.ts, que assina o mesmo formato de JWT.
 */
async function getToken(): Promise<string> {
	const response = await fetch("/api/realtime/token");
	if (!response.ok) {
		throw new Error(`failed to fetch realtime token: ${response.status}`);
	}
	const data = (await response.json()) as { token: string };

	return data.token;
}

/**
 * Implementação de referência de um consumidor, usando `socket.io-client`
 * diretamente — cada parceiro faz a própria integração com a lib que
 * preferir. Os pontos que todo consumidor precisa respeitar:
 * - `auth` como função: busca um token novo a cada (re)conexão;
 * - um listener em `REALTIME_CHANNEL`, filtrando por `event.type`;
 * - reassinar as salas de entidade a cada `connect`, porque salas não
 *   sobrevivem à reconexão.
 */
export function App() {
	const [status, setStatus] = useState<Status>("connecting");
	const [events, setEvents] = useState<ClientEvent[]>([]);

	useEffect(() => {
		const subscription: SubscribePayload = { entityType: "order", entityId: DEMO_ORDER_ID };

		const socket = io(SERVER_URL, {
			transports: ["websocket", "polling"],
			auth: callback => {
				const fetchToken = async () => {
					try {
						callback({ token: await getToken() });
					} catch {
						// Token vazio: o servidor rejeita como TOKEN_INVALID e o
						// `connect_error` abaixo reflete o erro no status.
						callback({ token: "" });
					}
				};
				void fetchToken();
			},
		});

		socket.on("connect", () => {
			setStatus("connected");
			socket.emit(SUBSCRIBE_EVENT, subscription);
		});
		socket.on("disconnect", () => setStatus("disconnected"));
		socket.on("connect_error", () => setStatus("error"));
		socket.io.on("reconnect_attempt", () => setStatus("reconnecting"));
		socket.on(REALTIME_CHANNEL, (event: ClientEvent) => {
			if (event.type !== "order.updated") return;
			setEvents(prev => [event, ...prev].slice(0, 20));
		});

		return () => {
			socket.emit(UNSUBSCRIBE_EVENT, subscription);
			socket.close();
		};
	}, []);

	return (
		<main style={{ fontFamily: "system-ui, sans-serif", padding: "2rem", maxWidth: 640 }}>
			<h1>Realtime Events — Playground</h1>
			<p>
				Demonstra o pipeline completo: webhook PHP (simulado por <code>pnpm emit</code>) → servidor
				Socket.IO → este front.
			</p>
			<section>
				<h2>Notificações recebidas</h2>
				<p>
					Conexão: <span data-status={status}>{status}</span>
				</p>
				<p>
					Simule uma notificação do webhook PHP rodando, em outro terminal:
					<br />
					<code>pnpm emit --type order.updated --orderId {DEMO_ORDER_ID}</code>
				</p>
				{events.length === 0 ? (
					<p>
						<em>Nenhuma notificação recebida ainda.</em>
					</p>
				) : (
					<ul>
						{events.map(event => (
							<li key={event.id}>
								<strong>{event.type}</strong> — {event.occurredAt}
								<pre>{JSON.stringify(event.payload, null, 2)}</pre>
							</li>
						))}
					</ul>
				)}
			</section>
		</main>
	);
}
