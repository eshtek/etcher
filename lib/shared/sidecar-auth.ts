/*
 * Authentication of the socket between the app and its sidecar.
 *
 * The sidecar listens on 127.0.0.1, where any local process can connect, or
 * bind the port first and wait for the app. So each sidecar the app starts
 * gets a secret of its own: 32 random bytes in a new file only the current
 * user can read. The sidecar is told the file's path, never the secret, reads
 * it once and deletes it. Before anything else is said on the socket, each
 * end proves to the other that it holds the secret, with an HMAC over two
 * fresh challenges. There is no fallback to an unauthenticated socket.
 *
 * Pure Node: used by the renderer, the sidecar, the scripts and the tests.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import {
	lstatSync,
	promises as fs,
	readFileSync,
	rmSync,
	unlinkSync,
} from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Carries the secret file's path to the sidecar, encoded as one safe word. */
export const SECRET_FILE_ENV = 'ETCHER_SERVER_SECRET_FILE';
export const AUTH_TIMEOUT_MS = 10000;

const SECRET_BYTES = 32;
const CHALLENGE_BYTES = 32;
const HEX_RE = /^[0-9a-f]{64}$/;
const ENCODED_PATH_RE = /^[A-Za-z0-9_-]+$/;
const CONTEXT = 'hexos-imager-helper-v1';
// WebSocket close code for a policy violation
const CLOSE_REFUSED = 1008;

export class SidecarAuthError extends Error {
	public code = 'ESIDECARAUTH';

	constructor(reason: string) {
		super(`The helper could not be authenticated: ${reason}`);
		this.name = 'SidecarAuthError';
	}
}

export interface SidecarSecret {
	secret: Buffer;
	file: string;
	/** The value for SECRET_FILE_ENV: the path, base64url, never the secret. */
	envValue: string;
	/** Delete the file and its folder; safe to call more than once. */
	remove: () => Promise<void>;
}

/** What both ends need of a socket; the `ws` client and server sockets fit. */
export interface AuthSocket {
	send: (data: string) => void;
	close: (code?: number, reason?: string) => void;
	on: (event: 'message' | 'close', listener: (...args: any[]) => void) => any;
	removeListener: (
		event: 'message' | 'close',
		listener: (...args: any[]) => void,
	) => any;
}

const outstanding = new Set<string>();

/**
 * Make a new secret in a new folder only the current user can enter. The
 * system temp folder is used because the path has to survive the elevation
 * prompt on every OS. On Windows the file's protection is the ACL of the
 * user's profile, which the temp folder inherits.
 */
export async function createSecretFile(
	baseDir: string = os.tmpdir(),
): Promise<SidecarSecret> {
	const dir = await fs.mkdtemp(path.join(baseDir, 'hexos-imager-'));
	outstanding.add(dir);
	await fs.chmod(dir, 0o700);
	const file = path.join(dir, 'helper-secret');
	const secret = randomBytes(SECRET_BYTES);
	await fs.writeFile(file, secret, { mode: 0o600, flag: 'wx' });
	return {
		secret,
		file,
		// base64url: no spaces, quotes or shell characters, so it stays one
		// argument through sudo, pkexec and PowerShell
		envValue: Buffer.from(file, 'utf8').toString('base64url'),
		remove: async () => {
			outstanding.delete(dir);
			await fs.rm(dir, { recursive: true, force: true });
		},
	};
}

/** For the app's exit: delete every secret file not yet removed. */
export function removeOutstandingSecretFiles() {
	for (const dir of outstanding) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// nothing more can be done on the way out
		}
	}
	outstanding.clear();
}

/**
 * The sidecar's side: read the secret from the file the app named and delete
 * the file. Throws when there is no usable file, and the sidecar must then
 * refuse to start rather than listen without a secret.
 */
export function readSecretFile(envValue: string | undefined): Buffer {
	if (!envValue || !ENCODED_PATH_RE.test(envValue)) {
		throw new SidecarAuthError(`${SECRET_FILE_ENV} does not name a file`);
	}
	const file = Buffer.from(envValue, 'base64url').toString('utf8');
	let secret: Buffer;
	try {
		const stat = lstatSync(file);
		// eslint-disable-next-line no-bitwise
		const othersCanRead = process.platform !== 'win32' && stat.mode & 0o077;
		if (!stat.isFile() || othersCanRead || stat.size !== SECRET_BYTES) {
			throw new Error('not a secret file');
		}
		secret = readFileSync(file);
	} catch {
		throw new SidecarAuthError('the secret file could not be read');
	}
	if (secret.length !== SECRET_BYTES) {
		throw new SidecarAuthError('the secret file could not be read');
	}
	try {
		unlinkSync(file);
	} catch {
		// the app removes the folder as well
	}
	return secret;
}

function proofOf(
	secret: Buffer,
	role: 'server' | 'client',
	clientChallenge: string,
	serverChallenge: string,
): Buffer {
	return createHmac('sha256', secret)
		.update(`${CONTEXT}\n${role}\n${clientChallenge}\n${serverChallenge}`)
		.digest();
}

function proves(given: unknown, expected: Buffer): boolean {
	return (
		typeof given === 'string' &&
		HEX_RE.test(given) &&
		timingSafeEqual(Buffer.from(given, 'hex'), expected)
	);
}

function parse(data: unknown): { type?: unknown; payload?: any } {
	try {
		const message = JSON.parse(String(data));
		return message !== null && typeof message === 'object' ? message : {};
	} catch {
		return {};
	}
}

const newChallenge = () => randomBytes(CHALLENGE_BYTES).toString('hex');

/**
 * Run one side of the proof on a socket. `step` gets each message until it
 * says the proof is done or refuses; a refusal, a timeout or a closed socket
 * ends it. `proven` runs in the same turn as the last message, so the caller
 * can attach its own listener before the next one is delivered.
 */
function runProof(
	ws: AuthSocket,
	timeoutMs: number,
	step: (message: {
		type?: unknown;
		payload?: any;
	}) => 'more' | 'done' | string,
	proven: () => void,
	refused: (reason: string) => void,
) {
	let over = false;
	const finish = () => {
		over = true;
		clearTimeout(timer);
		ws.removeListener('message', onMessage);
		ws.removeListener('close', onClose);
	};
	const refuse = (reason: string) => {
		if (over) {
			return;
		}
		finish();
		ws.close(CLOSE_REFUSED, 'authentication failed');
		refused(reason);
	};
	const onMessage = (data: unknown) => {
		const outcome = step(parse(data));
		if (outcome === 'done') {
			finish();
			proven();
		} else if (outcome !== 'more') {
			refuse(outcome);
		}
	};
	const onClose = () => refuse('the socket closed before the proof');
	const timer = setTimeout(() => refuse('no proof in time'), timeoutMs);
	ws.on('message', onMessage);
	ws.on('close', onClose);
}

/**
 * The sidecar's side of the proof. Until the client has proven the secret,
 * every message is either part of the proof or the end of the connection:
 * `proven` is the only way to anything else, and nothing is handled before.
 */
export function requireClientProof(
	ws: AuthSocket,
	secret: Buffer,
	proven: () => void,
	refused: (reason: string) => void = () => undefined,
	timeoutMs: number = AUTH_TIMEOUT_MS,
) {
	let clientChallenge: string | undefined;
	const serverChallenge = newChallenge();
	runProof(
		ws,
		timeoutMs,
		({ type, payload }) => {
			if (clientChallenge === undefined) {
				if (type !== 'auth' || !HEX_RE.test(payload?.challenge)) {
					return 'the client did not start with a challenge';
				}
				clientChallenge = payload.challenge as string;
				ws.send(
					JSON.stringify({
						type: 'auth',
						payload: {
							challenge: serverChallenge,
							proof: proofOf(
								secret,
								'server',
								clientChallenge,
								serverChallenge,
							).toString('hex'),
						},
					}),
				);
				return 'more';
			}
			const expected = proofOf(
				secret,
				'client',
				clientChallenge,
				serverChallenge,
			);
			if (type !== 'auth-proof' || !proves(payload?.proof, expected)) {
				return 'the client did not prove the secret';
			}
			return 'done';
		},
		proven,
		refused,
	);
}

/**
 * The app's side of the proof. It sends a challenge and nothing else until
 * the server has answered with a valid proof. A server that cannot, such as
 * another process that took the port, is refused and learns only the
 * challenge.
 */
export function requireServerProof(
	ws: AuthSocket,
	secret: Buffer,
	proven: () => void,
	refused: (reason: string) => void,
	timeoutMs: number = AUTH_TIMEOUT_MS,
) {
	const clientChallenge = newChallenge();
	runProof(
		ws,
		timeoutMs,
		({ type, payload }) => {
			const serverChallenge = payload?.challenge;
			if (
				type !== 'auth' ||
				!HEX_RE.test(serverChallenge) ||
				!proves(
					payload?.proof,
					proofOf(secret, 'server', clientChallenge, serverChallenge),
				)
			) {
				return 'the server did not prove the secret';
			}
			ws.send(
				JSON.stringify({
					type: 'auth-proof',
					payload: {
						proof: proofOf(
							secret,
							'client',
							clientChallenge,
							serverChallenge,
						).toString('hex'),
					},
				}),
			);
			return 'done';
		},
		proven,
		refused,
	);
	ws.send(
		JSON.stringify({ type: 'auth', payload: { challenge: clientChallenge } }),
	);
}
