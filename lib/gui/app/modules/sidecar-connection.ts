/*
 * The app's end of the socket to a sidecar: connect, prove the secret both
 * ways, and only then route messages. Kept free of electron and of the
 * window so the tests can run it against a real local socket.
 */

import { WebSocket } from 'ws';

import * as errors from '../../../shared/errors';
import {
	AUTH_TIMEOUT_MS,
	SidecarAuthError,
	requireServerProof,
} from '../../../shared/sidecar-auth';

export type ChildApi = {
	emit: (type: string, payload: any) => void;
	registerHandler: (event: string, handler: any) => void;
	close: () => void;
	failed: false;
};

/**
 * Resolves with the api once the sidecar has proven the secret and has had
 * ours, or with `{ failed: true }` when nothing listens on the port yet.
 * Rejects with a SidecarAuthError when what listens there cannot prove the
 * secret: nothing but the challenge has been sent to it.
 */
export function connectToSidecar(
	etcherServerAddress: string,
	etcherServerPort: string,
	secret: Buffer,
	options: { log?: (...args: any[]) => void; timeoutMs?: number } = {},
): Promise<ChildApi | { failed: true }> {
	const log = options.log ?? console.log;
	return new Promise((resolve, reject) => {
		// TODO: default to IPC connections https://github.com/websockets/ws/blob/master/doc/ws.md#ipc-connections

		const url = `ws://${etcherServerAddress}:${etcherServerPort}`;

		const ws = new WebSocket(url);

		let heartbeat: any;

		const startHeartbeat = (emit: any) => {
			log('start heartbeat');
			heartbeat = setInterval(() => {
				emit('heartbeat', {});
			}, 1000);
		};

		const stopHeartbeat = () => {
			log('stop heartbeat');
			clearInterval(heartbeat);
		};

		ws.on('close', () => clearInterval(heartbeat));

		ws.on('error', (error: any) => {
			if (error.code === 'ECONNREFUSED') {
				resolve({
					failed: true,
				});
			} else {
				stopHeartbeat();
				reject({
					failed: true,
				});
			}
		});

		const route = () => {
			const emit = (type: string, payload: any) => {
				ws.send(JSON.stringify({ type, payload }));
			};

			emit('ready', {});

			// parse and route messages
			const messagesHandler: any = {
				log: (message: any) => {
					log(`CHILD LOG: ${message}`);
				},

				error: (error: any) => {
					const errorObject = errors.fromJSON(error);
					console.error('CHILD ERROR', errorObject);
					stopHeartbeat();
				},

				// once api is ready (means child process is connected) we pass the emit function to the caller
				ready: () => {
					log('CHILD READY');

					startHeartbeat(emit);

					resolve({
						failed: false,
						emit,
						registerHandler,
						close: () => ws.close(),
					});
				},
			};

			ws.on('message', (jsonData: any) => {
				const data = JSON.parse(jsonData);
				const message = messagesHandler[data.type];
				if (message) {
					message(data.payload);
				} else {
					throw new Error(`Unknown message type: ${data.type}`);
				}
			});

			// api to register more handlers with callbacks
			const registerHandler = (event: string, handler: any) => {
				messagesHandler[event] = handler;
			};
		};

		ws.on('open', () => {
			// Nothing else is sent until the sidecar has proven the secret
			requireServerProof(
				ws,
				secret,
				route,
				(reason) => reject(new SidecarAuthError(reason)),
				options.timeoutMs ?? AUTH_TIMEOUT_MS,
			);
		});
	});
}
