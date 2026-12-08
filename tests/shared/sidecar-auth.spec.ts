import { expect } from 'chai';
import { createHmac, randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { inspect } from 'util';
import { WebSocket, WebSocketServer } from 'ws';

import { connectToSidecar } from '../../lib/gui/app/modules/sidecar-connection';
import { sendWriteRequest } from '../../lib/shared/hexos-installer';
import { commandWithEnv } from '../../lib/shared/permissions';
import {
	SECRET_FILE_ENV,
	SidecarAuthError,
	createSecretFile,
	readSecretFile,
	removeOutstandingSecretFiles,
	requireClientProof,
} from '../../lib/shared/sidecar-auth';

const CODE = 'K7Q2-M9XD-4TPR';
const WRITE = {
	image: { path: '/tmp/installer.iso' },
	destinations: [{ device: '/dev/disk9' }],
	installer: {
		slot: { offset: 61440, length: 4096, deck: 'deck.hexos.com' },
		code: CODE,
	},
};

const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

async function failureOf(promise: Promise<unknown>): Promise<any> {
	try {
		await promise;
	} catch (error: any) {
		return error;
	}
	throw new Error('Expected a rejection');
}

const forms = (secret: Buffer) => [
	secret.toString('hex'),
	secret.toString('base64'),
	secret.toString('base64url'),
	secret.toString('latin1'),
];

describe('Shared: sidecar socket authentication', function () {
	this.timeout(20000);

	let dir: string;
	const servers: WebSocketServer[] = [];

	/** A helper as lib/util/api.ts runs one: nothing is handled before the proof. */
	const startHelper = async (secret: Buffer) => {
		const handled: any[] = [];
		const refused: string[] = [];
		const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
		servers.push(server);
		await new Promise((resolve) => server.once('listening', resolve));
		server.on('connection', (ws) => {
			requireClientProof(
				ws,
				secret,
				() => {
					ws.on('message', (data) => {
						const message = JSON.parse(String(data));
						handled.push(message);
						if (message.type === 'ready') {
							ws.send(JSON.stringify({ type: 'log', payload: 'Ready ...' }));
						}
					});
					ws.send(JSON.stringify({ type: 'ready', payload: {} }));
				},
				(reason) => refused.push(reason),
				500,
			);
		});
		return { port: (server.address() as AddressInfo).port, handled, refused };
	};

	/** Something else that got to the port first. */
	const startSquatter = async (
		answer: (message: any, ws: WebSocket) => void = () => undefined,
		greet: (ws: WebSocket) => void = () => undefined,
	) => {
		const received: string[] = [];
		const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
		servers.push(server);
		await new Promise((resolve) => server.once('listening', resolve));
		server.on('connection', (ws) => {
			greet(ws);
			ws.on('message', (data) => {
				received.push(String(data));
				try {
					answer(JSON.parse(String(data)), ws);
				} catch {
					// not ours to understand
				}
			});
		});
		return { port: (server.address() as AddressInfo).port, received };
	};

	/** What image-writer does: connect, then hand over the write with the code. */
	const connectAndWrite = async (port: number, secret: Buffer) => {
		const child = await connectToSidecar('127.0.0.1', String(port), secret, {
			log: () => undefined,
			timeoutMs: 500,
		});
		if ('emit' in child) {
			sendWriteRequest(child.emit, () => undefined, WRITE);
		}
		return child;
	};

	const rawClient = async (port: number) => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}`);
		const received: any[] = [];
		let closed = false;
		ws.on('message', (data) => received.push(JSON.parse(String(data))));
		ws.on('close', () => {
			closed = true;
		});
		ws.on('error', () => undefined);
		await new Promise((resolve) => ws.once('open', resolve));
		return {
			ws,
			received,
			send: (type: string, payload: any) =>
				ws.send(JSON.stringify({ type, payload })),
			isClosed: () => closed,
		};
	};

	beforeEach(async function () {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hexos-auth-test-'));
	});

	afterEach(async function () {
		for (const server of servers.splice(0)) {
			for (const client of server.clients) {
				client.terminate();
			}
			server.close();
		}
		await fs.rm(dir, { recursive: true, force: true });
	});

	describe('secret file', function () {
		it('is 32 random bytes in a new file only its owner can read', async function () {
			const first = await createSecretFile(dir);
			const second = await createSecretFile(dir);
			expect(first.secret).to.have.length(32);
			expect(first.secret.equals(second.secret)).to.equal(false);
			expect(first.file).to.not.equal(second.file);
			expect(path.dirname(path.dirname(first.file))).to.equal(dir);
			expect((await fs.readFile(first.file)).equals(first.secret)).to.equal(
				true,
			);
			if (process.platform !== 'win32') {
				// eslint-disable-next-line no-bitwise
				expect((await fs.stat(first.file)).mode & 0o777).to.equal(0o600);
				expect(
					// eslint-disable-next-line no-bitwise
					(await fs.stat(path.dirname(first.file))).mode & 0o777,
				).to.equal(0o700);
			}
			await first.remove();
			await second.remove();
		});

		it('gives the sidecar the path and never the secret', async function () {
			const made = await createSecretFile(dir);
			expect(made.envValue).to.match(/^[A-Za-z0-9_-]+$/);
			expect(Buffer.from(made.envValue, 'base64url').toString('utf8')).to.equal(
				made.file,
			);
			const env = {
				PATH: '/usr/bin',
				HOME: '/home/someone',
				SECRET_THING: 'x',
				ETCHER_SERVER_ADDRESS: '127.0.0.1',
				ETCHER_SERVER_PORT: '3435',
				[SECRET_FILE_ENV]: made.envValue,
			};
			const argv = commandWithEnv(['/opt/app/etcher-util'], env);
			expect(argv).to.deep.equal([
				'/opt/app/etcher-util',
				'--ETCHER_SERVER_ADDRESS=127.0.0.1',
				'--ETCHER_SERVER_PORT=3435',
				`--${SECRET_FILE_ENV}=${made.envValue}`,
			]);
			// one word on a command line, whatever the folder is called
			expect(argv.join(' ').split(' ')).to.have.length(4);
			const everything = JSON.stringify([argv, env, made.envValue, made.file]);
			for (const form of forms(made.secret)) {
				expect(everything).to.not.include(form);
			}
			await made.remove();
		});

		it('is read once by the sidecar and then gone', async function () {
			const made = await createSecretFile(dir);
			const read = readSecretFile(made.envValue);
			expect(read.equals(made.secret)).to.equal(true);
			expect(
				await fs.stat(made.file).then(
					() => true,
					() => false,
				),
			).to.equal(false);
			expect(() => readSecretFile(made.envValue)).to.throw(SidecarAuthError);
			await made.remove();
			expect(
				await fs.stat(path.dirname(made.file)).then(
					() => true,
					() => false,
				),
			).to.equal(false);
			// removing twice, or after the sidecar took the file, is fine
			await made.remove();
		});

		it('is removed with everything else outstanding when the app exits', async function () {
			const first = await createSecretFile(dir);
			const second = await createSecretFile(dir);
			await second.remove();
			removeOutstandingSecretFiles();
			expect(await fs.readdir(dir)).to.deep.equal([]);
			expect(first.file).to.be.a('string');
		});

		it('refuses to start a sidecar without a usable secret file', async function () {
			const encode = (file: string) =>
				Buffer.from(file, 'utf8').toString('base64url');
			const short = path.join(dir, 'short');
			await fs.writeFile(short, randomBytes(31), { mode: 0o600 });
			const empty = path.join(dir, 'empty');
			await fs.writeFile(empty, '', { mode: 0o600 });
			const real = path.join(dir, 'real');
			await fs.writeFile(real, randomBytes(32), { mode: 0o600 });
			const link = path.join(dir, 'link');
			await fs.symlink(real, link);
			const cases: Array<string | undefined> = [
				undefined,
				'',
				'not base64url!',
				real,
				encode(path.join(dir, 'missing')),
				encode(dir),
				encode(short),
				encode(empty),
				encode(link),
			];
			if (process.platform !== 'win32') {
				for (const mode of [0o644, 0o640, 0o604, 0o660]) {
					const open = path.join(dir, `open-${mode.toString(8)}`);
					await fs.writeFile(open, randomBytes(32));
					await fs.chmod(open, mode);
					cases.push(encode(open));
				}
			}
			for (const value of cases) {
				expect(() => readSecretFile(value), String(value)).to.throw(
					SidecarAuthError,
				);
			}
			// a refusal never deletes a file it did not accept
			expect((await fs.readdir(dir)).sort()).to.include.members([
				'empty',
				'link',
				'real',
				'short',
			]);
			expect(readSecretFile(encode(real))).to.have.length(32);
		});
	});

	describe('proof', function () {
		it('succeeds between the app and its sidecar, which then talk as before', async function () {
			const secret = randomBytes(32);
			const helper = await startHelper(secret);
			const logged: string[] = [];
			const child = await connectToSidecar(
				'127.0.0.1',
				String(helper.port),
				secret,
				{ log: (...args: any[]) => logged.push(inspect(args)) },
			);
			expect(child.failed).to.equal(false);
			if (!('emit' in child)) {
				throw new Error('not connected');
			}
			const seen: any[] = [];
			child.registerHandler('log', (message: any) => seen.push(message));
			sendWriteRequest(
				child.emit,
				(...args) => logged.push(inspect(args)),
				WRITE,
			);
			await settle();
			expect(helper.refused).to.deep.equal([]);
			expect(helper.handled.map((message) => message.type)).to.include.members([
				'ready',
				'write',
			]);
			expect(
				helper.handled.find((message) => message.type === 'write').payload
					.installer.code,
			).to.equal(CODE);
			expect(helper.handled[0].type).to.equal('ready');
			// nothing about the proof or the secret is logged
			for (const line of logged) {
				expect(line).to.not.include(CODE);
				for (const form of forms(secret)) {
					expect(line).to.not.include(form);
				}
			}
			child.close();
		});

		it('never puts the secret on the wire', async function () {
			const secret = randomBytes(32);
			const helper = await startHelper(secret);
			const original = WebSocket.prototype.send;
			// every frame either end sends, for one connection
			const record = async () => {
				const sent: string[] = [];
				WebSocket.prototype.send = function (
					this: WebSocket,
					data: any,
					...rest: any[]
				) {
					sent.push(String(data));
					return (original as any).call(this, data, ...rest);
				} as any;
				try {
					await connectAndWrite(helper.port, secret);
					await settle();
				} finally {
					WebSocket.prototype.send = original;
				}
				return sent;
			};
			const frames = await record();
			const again = await record();
			expect(frames.some((frame) => frame.includes(CODE))).to.equal(true);
			for (const frame of [...frames, ...again]) {
				for (const form of forms(secret)) {
					expect(frame).to.not.include(form);
				}
			}
			// two challenges and two proofs, new on every connection
			const authOf = (list: string[]) =>
				list.filter((frame) => JSON.parse(frame).type.startsWith('auth'));
			expect(authOf(frames)).to.have.length(3);
			expect(frames.slice(0, 3)).to.deep.equal(authOf(frames));
			for (const frame of authOf(frames)) {
				expect(authOf(again)).to.not.include(frame);
			}
		});

		it('handles nothing from a client that has not proven the secret', async function () {
			const secret = randomBytes(32);
			const helper = await startHelper(secret);
			const attempts: Array<(client: any) => void> = [
				(client) => client.send('write', WRITE),
				(client) => client.send('ready', {}),
				(client) => client.send('scan', {}),
				(client) => client.send('downloadImage', '{}'),
				(client) => client.ws.send('not json'),
				(client) => client.send('auth', {}),
				(client) => client.send('auth', { challenge: 'short' }),
				(client) => client.send('auth-proof', { proof: 'ab'.repeat(32) }),
				(client) => {
					client.send('auth', { challenge: 'ab'.repeat(32) });
					client.send('write', WRITE);
				},
				(client) => {
					client.send('auth', { challenge: 'ab'.repeat(32) });
					client.send('auth-proof', { proof: 'cd'.repeat(32) });
					client.send('write', WRITE);
				},
				(client) => {
					client.send('auth', { challenge: 'ab'.repeat(32) });
					client.send('auth-proof', { proof: 'zz' });
				},
				(client) => {
					client.send('auth', { challenge: 'ab'.repeat(32) });
					client.send('auth-proof', {});
				},
			];
			for (const attempt of attempts) {
				const client = await rawClient(helper.port);
				attempt(client);
				await settle(120);
				expect(client.isClosed()).to.equal(true);
				expect(
					client.received.filter((message) => message.type !== 'auth'),
				).to.deep.equal([]);
			}
			expect(helper.handled).to.deep.equal([]);
			expect(helper.refused).to.have.length(attempts.length);
		});

		it('closes a silent client after the time allowed', async function () {
			const helper = await startHelper(randomBytes(32));
			const client = await rawClient(helper.port);
			await settle(800);
			expect(client.isClosed()).to.equal(true);
			expect(helper.handled).to.deep.equal([]);
		});

		it('refuses a client that proves a different secret', async function () {
			const helper = await startHelper(randomBytes(32));
			const error = await failureOf(
				connectAndWrite(helper.port, randomBytes(32)),
			);
			expect(error).to.be.instanceOf(SidecarAuthError);
			expect(error.code).to.equal('ESIDECARAUTH');
			await settle();
			expect(helper.handled).to.deep.equal([]);
		});

		it('sends a port squatter the challenge and nothing else, never the code', async function () {
			const secret = randomBytes(32);
			const other = randomBytes(32);
			const wrongProof = (challenge: string, serverChallenge: string) =>
				createHmac('sha256', other)
					.update(
						`hexos-imager-helper-v1\nserver\n${challenge}\n${serverChallenge}`,
					)
					.digest('hex');
			const squatters: Array<
				[
					string,
					Parameters<typeof startSquatter>[0],
					Parameters<typeof startSquatter>[1]?,
				]
			> = [
				['silent', () => undefined],
				[
					'greets like the old helper',
					(_message, ws) =>
						ws.send(JSON.stringify({ type: 'ready', payload: {} })),
					(ws) => ws.send(JSON.stringify({ type: 'ready', payload: {} })),
				],
				['echoes', (message, ws) => ws.send(JSON.stringify(message))],
				[
					'answers with a proof under another secret',
					(message, ws) => {
						const challenge = 'ef'.repeat(32);
						ws.send(
							JSON.stringify({
								type: 'auth',
								payload: {
									challenge,
									proof: wrongProof(message.payload.challenge, challenge),
								},
							}),
						);
					},
				],
				[
					'answers with no proof',
					(_message, ws) =>
						ws.send(
							JSON.stringify({
								type: 'auth',
								payload: { challenge: 'ef'.repeat(32) },
							}),
						),
				],
				[
					'answers with junk',
					(_message, ws) => {
						ws.send('not json');
					},
				],
			];
			for (const [label, answer, greet] of squatters) {
				const squatter = await startSquatter(answer, greet);
				const error = await failureOf(connectAndWrite(squatter.port, secret));
				expect(error, label).to.be.instanceOf(SidecarAuthError);
				expect(error.code, label).to.equal('ESIDECARAUTH');
				await settle();
				expect(squatter.received, label).to.have.length(1);
				const [first] = squatter.received.map((frame) => JSON.parse(frame));
				expect(Object.keys(first), label).to.deep.equal(['type', 'payload']);
				expect(first.type, label).to.equal('auth');
				expect(Object.keys(first.payload), label).to.deep.equal(['challenge']);
				expect(first.payload.challenge, label).to.match(/^[0-9a-f]{64}$/);
				for (const frame of squatter.received) {
					expect(frame, label).to.not.include(CODE);
					expect(frame, label).to.not.include('write');
					expect(frame, label).to.not.include('installer');
					for (const form of forms(secret)) {
						expect(frame, label).to.not.include(form);
					}
				}
			}
		});

		it('still reports a port nobody listens on as not ready yet', async function () {
			const squatter = await startSquatter();
			const { port } = squatter;
			for (const server of servers.splice(0)) {
				server.close();
			}
			await settle(50);
			const child = await connectToSidecar(
				'127.0.0.1',
				String(port),
				randomBytes(32),
				{ log: () => undefined },
			);
			expect(child).to.deep.equal({ failed: true });
		});
	});
});
