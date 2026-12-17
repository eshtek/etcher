import { expect } from 'chai';
import { createHash, randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import * as http from 'http';
import * as https from 'https';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import * as openpgp from 'openpgp';
import * as selfsigned from 'selfsigned';

import type { HexOSImageEntry } from '../../lib/shared/hexos-image-core';
import {
	ChecksumMismatchError,
	SignatureUnavailableError,
	SignatureVerificationError,
	ensureImageAt,
	fetchManifestFrom,
} from '../../lib/shared/hexos-image-core';
import { BUILD_MODE, buildModeFrom } from '../../lib/shared/hexos-build-mode';
import { BUILD_SETTING } from '../../lib/shared/hexos-build-setting';
import type { SignaturePolicy } from '../../lib/shared/hexos-signature';
import {
	DEFAULT_SIGNATURE_POLICY,
	ignoredDevelopmentKeyNotice,
	loadTrustedKeys,
	selectCandidates,
	signaturePolicyFor,
	startSignatureCheck,
} from '../../lib/shared/hexos-signature';
import type {
	ImageKind,
	TrustedSigningKey,
} from '../../lib/shared/hexos-signing-keys';
import {
	OLDEST_ACCEPTED_SIGNATURE,
	TRUSTED_SIGNING_KEYS,
} from '../../lib/shared/hexos-signing-keys';
import {
	buildSettingFor,
	writeBuildSetting,
} from '../../sidecar-build-setting';

const IX_FINGERPRINT = 'C8D62DEF767C1DB0DFF4E6EC358EAA9112CF7946';
const ISO_NAME = 'HexOS-test.iso';

interface Route {
	status?: number;
	body?: Buffer | string;
	location?: string;
}

interface TestKey {
	privateKey: openpgp.PrivateKey;
	trusted: TrustedSigningKey;
}

async function makeKey(
	options: object = {},
	scope: ImageKind = 'standard',
): Promise<TestKey> {
	const generated = (await openpgp.generateKey({
		userIDs: [{ name: 'Test Signer', email: 'signer@example.invalid' }],
		format: 'object',
		...options,
	} as any)) as unknown as {
		privateKey: openpgp.PrivateKey;
		publicKey: openpgp.PublicKey;
	};
	return {
		privateKey: generated.privateKey,
		trusted: {
			owner: 'Test Signer',
			fingerprint: generated.publicKey.getFingerprint().toUpperCase(),
			armoredKey: generated.publicKey.armor(),
			scope,
		},
	};
}

async function sign(
	data: Buffer,
	key: TestKey,
	format: 'binary' | 'armored',
	date?: Date,
): Promise<Buffer> {
	const signature = await openpgp.sign({
		message: await openpgp.createMessage({ binary: new Uint8Array(data) }),
		signingKeys: key.privateKey,
		detached: true,
		format: format as any,
		date,
	});
	return Buffer.from(signature as any);
}

async function failureOf(promise: Promise<unknown>): Promise<Error> {
	try {
		await promise;
	} catch (error: any) {
		return error;
	}
	throw new Error('Expected a rejection');
}

describe('Shared: HexOS image core', function () {
	this.timeout(60000);

	const iso = randomBytes(3 * 1024 * 1024 + 17);
	const otherIso = Buffer.concat([
		iso.subarray(0, iso.length - 1),
		Buffer.from([0]),
	]);
	const routes = new Map<string, Route>();
	const hits: string[] = [];
	const savedCa = https.globalAgent.options.ca;

	let secure: https.Server;
	let plain: http.Server;
	let secureBase: string;
	let plainBase: string;
	let signer: TestKey;
	let stranger: TestKey;
	let goodSignature: Buffer;
	let dir: string;
	let dest: string;

	const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
		const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
		hits.push(pathname);
		const route = routes.get(pathname);
		if (route === undefined) {
			res.writeHead(404).end();
			return;
		}
		res.writeHead(
			route.status ?? 200,
			route.location ? { location: route.location } : {},
		);
		res.end(route.body);
	};

	const entryFor = (
		data: Buffer,
		extra: Partial<HexOSImageEntry> = {},
	): HexOSImageEntry => ({
		version: '1.0.0',
		name: ISO_NAME,
		url: `${secureBase}/${ISO_NAME}`,
		sha256: createHash('sha256').update(data).digest('hex'),
		size: data.length,
		...extra,
	});

	const ensure = (
		entry: HexOSImageEntry,
		trustedKeys = [signer.trusted],
		notBefore = new Date(0),
	) =>
		ensureImageAt(entry, dest, () => undefined, undefined, {
			trustedKeys,
			notBefore,
		});

	const exists = (file: string) =>
		fs.stat(file).then(
			() => true,
			() => false,
		);

	const expectNothingKept = async () => {
		expect(await exists(dest)).to.equal(false);
		expect(await exists(`${dest}.part`)).to.equal(false);
	};

	before(async function () {
		const cert = selfsigned.generate(
			[{ name: 'commonName', value: '127.0.0.1' }],
			{
				keySize: 2048,
				extensions: [
					{ name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }] },
				],
			},
		);
		secure = https.createServer(
			{ key: cert.private, cert: cert.cert },
			handler,
		);
		plain = http.createServer(handler);
		await new Promise<void>((resolve) =>
			secure.listen(0, '127.0.0.1', resolve),
		);
		await new Promise<void>((resolve) => plain.listen(0, '127.0.0.1', resolve));
		secureBase = `https://127.0.0.1:${(secure.address() as AddressInfo).port}`;
		plainBase = `http://127.0.0.1:${(plain.address() as AddressInfo).port}`;
		https.globalAgent.options.ca = cert.cert;

		signer = await makeKey({ type: 'rsa', rsaBits: 2048 });
		stranger = await makeKey();
		goodSignature = await sign(iso, signer, 'binary');
	});

	after(function () {
		https.globalAgent.options.ca = savedCa;
		secure.close();
		plain.close();
		secure.closeAllConnections();
		plain.closeAllConnections();
	});

	beforeEach(async function () {
		routes.clear();
		hits.length = 0;
		delete process.env.HEXOS_ALLOW_INSECURE_HTTP;
		delete process.env.HEXOS_DEV_INSTALLER_KEY_FILE;
		dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hexos-image-'));
		dest = path.join(dir, ISO_NAME);
	});

	afterEach(async function () {
		delete process.env.HEXOS_ALLOW_INSECURE_HTTP;
		delete process.env.HEXOS_DEV_INSTALLER_KEY_FILE;
		await fs.rm(dir, { recursive: true, force: true });
	});

	describe('embedded signing key', function () {
		it('matches the pinned iX fingerprint', async function () {
			expect(TRUSTED_SIGNING_KEYS.map((key) => key.fingerprint)).to.deep.equal([
				IX_FINGERPRINT,
			]);
			const keys = await loadTrustedKeys();
			expect(
				keys.map((key) => key.getFingerprint().toUpperCase()),
			).to.deep.equal([IX_FINGERPRINT]);
		});

		it('is rejected when it does not hash to its pin', async function () {
			const error = await failureOf(
				loadTrustedKeys([
					{
						...TRUSTED_SIGNING_KEYS[0],
						fingerprint: signer.trusted.fingerprint,
					},
				]),
			);
			expect(error.message).to.match(/does not match fingerprint/);
		});
	});

	describe('download', function () {
		it('accepts a binary signature from a trusted key', async function () {
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set(`/${ISO_NAME}.gpg`, { body: goodSignature });
			const result = await ensure(entryFor(iso));
			expect(result).to.deep.equal({ path: dest, alreadyExisted: false });
			expect((await fs.readFile(dest)).equals(iso)).to.equal(true);
			expect((await fs.readFile(`${dest}.gpg`)).equals(goodSignature)).to.equal(
				true,
			);
			expect(await exists(`${dest}.part`)).to.equal(false);
			expect(hits[0]).to.equal(`/${ISO_NAME}.gpg`);
		});

		it('accepts an armored signature', async function () {
			const armored = await sign(iso, signer, 'armored');
			expect(armored.toString()).to.match(/^-----BEGIN PGP SIGNATURE-----/);
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set(`/${ISO_NAME}.gpg`, { body: armored });
			await ensure(entryFor(iso));
			expect(await exists(dest)).to.equal(true);
		});

		it('accepts a signature from any key in the trusted list', async function () {
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set(`/${ISO_NAME}.gpg`, { body: goodSignature });
			await ensure(entryFor(iso), [stranger.trusted, signer.trusted]);
			expect(await exists(dest)).to.equal(true);
		});

		it('refuses a tampered file whose sha256 matches the manifest', async function () {
			routes.set(`/${ISO_NAME}`, { body: otherIso });
			routes.set(`/${ISO_NAME}.gpg`, { body: goodSignature });
			const error = await failureOf(ensure(entryFor(otherIso)));
			expect(error).to.be.instanceOf(SignatureVerificationError);
			expect(error.name).to.equal('SignatureVerificationError');
			await expectNothingKept();
		});

		it('refuses a signature made by an untrusted key', async function () {
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set(`/${ISO_NAME}.gpg`, {
				body: await sign(iso, stranger, 'binary'),
			});
			const error = await failureOf(ensure(entryFor(iso)));
			expect(error).to.be.instanceOf(SignatureVerificationError);
			expect(hits).to.not.include(`/${ISO_NAME}`);
			await expectNothingKept();
		});

		it('refuses a missing signature before downloading the image', async function () {
			routes.set(`/${ISO_NAME}`, { body: iso });
			const error = await failureOf(ensure(entryFor(iso)));
			expect(error).to.be.instanceOf(SignatureUnavailableError);
			expect(error.name).to.equal('SignatureUnavailableError');
			expect(hits).to.deep.equal([`/${ISO_NAME}.gpg`]);
			await expectNothingKept();
		});

		it('refuses a file that is not a signature', async function () {
			routes.set(`/${ISO_NAME}`, { body: iso });
			for (const body of [
				'<html>not found</html>',
				randomBytes(600),
				signer.trusted.armoredKey,
				randomBytes(200 * 1024),
			]) {
				routes.set(`/${ISO_NAME}.gpg`, { body });
				const error = await failureOf(ensure(entryFor(iso)));
				expect(error).to.be.instanceOf(SignatureVerificationError);
			}
			expect(hits).to.not.include(`/${ISO_NAME}`);
		});

		it('treats a server error fetching the signature as retryable', async function () {
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set(`/${ISO_NAME}.gpg`, { status: 503 });
			const error = await failureOf(ensure(entryFor(iso)));
			expect(error).to.not.be.instanceOf(SignatureVerificationError);
			expect(error.message).to.match(/HTTP 503/);
		});

		it('still reports a checksum mismatch', async function () {
			routes.set(`/${ISO_NAME}`, { body: otherIso });
			routes.set(`/${ISO_NAME}.gpg`, { body: goodSignature });
			const error = await failureOf(ensure(entryFor(iso)));
			expect(error).to.be.instanceOf(ChecksumMismatchError);
			await expectNothingKept();
		});

		it('uses the fallback mirror when the primary lacks the signature', async function () {
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set(`/mirror/${ISO_NAME}`, { body: iso });
			routes.set(`/mirror/${ISO_NAME}.gpg`, { body: goodSignature });
			await ensure(
				entryFor(iso, { fallbackUrl: `${secureBase}/mirror/${ISO_NAME}` }),
			);
			expect(hits).to.not.include(`/${ISO_NAME}`);
			expect(await exists(dest)).to.equal(true);
		});

		it("uses the fallback's signature when the primary's is stale", async function () {
			const fallbackUrl = `${secureBase}/mirror/${ISO_NAME}`;
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set(`/mirror/${ISO_NAME}`, { body: iso });
			routes.set(`/mirror/${ISO_NAME}.gpg`, { body: goodSignature });
			// A trusted key's signature over other bytes is only found out after
			// the download, and the fallback's is then checked against the same
			// bytes. A stranger's is dropped before any download.
			for (const [stale, downloadedFrom] of [
				[await sign(otherIso, signer, 'binary'), `/${ISO_NAME}`],
				[await sign(iso, stranger, 'binary'), `/mirror/${ISO_NAME}`],
			] as const) {
				routes.set(`/${ISO_NAME}.gpg`, { body: stale });
				hits.length = 0;
				const result = await ensure(entryFor(iso, { fallbackUrl }));
				expect(result.alreadyExisted).to.equal(false);
				expect((await fs.readFile(dest)).equals(iso)).to.equal(true);
				expect(
					(await fs.readFile(`${dest}.gpg`)).equals(goodSignature),
				).to.equal(true);
				expect(hits.filter((hit) => !hit.endsWith('.gpg'))).to.deep.equal([
					downloadedFrom,
				]);
				expect(await exists(`${dest}.part`)).to.equal(false);
				await fs.rm(dest);
				await fs.rm(`${dest}.gpg`);
			}
		});

		it('refuses when no mirror has a signature that holds', async function () {
			const fallbackUrl = `${secureBase}/mirror/${ISO_NAME}`;
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set(`/mirror/${ISO_NAME}`, { body: iso });
			routes.set(`/${ISO_NAME}.gpg`, {
				body: await sign(otherIso, signer, 'binary'),
			});
			for (const fallback of [
				undefined,
				await sign(otherIso, signer, 'binary'),
				await sign(iso, stranger, 'binary'),
				'<html>oops</html>',
			]) {
				if (fallback === undefined) {
					routes.delete(`/mirror/${ISO_NAME}.gpg`);
				} else {
					routes.set(`/mirror/${ISO_NAME}.gpg`, { body: fallback });
				}
				const error = await failureOf(ensure(entryFor(iso, { fallbackUrl })));
				expect(error).to.be.instanceOf(SignatureVerificationError);
				expect(hits).to.not.include(`/mirror/${ISO_NAME}`);
				await expectNothingKept();
			}
		});

		it('reports a local failure after the signature holds as itself', async function () {
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set(`/${ISO_NAME}.gpg`, { body: goodSignature });
			routes.set(`/mirror/${ISO_NAME}.gpg`, { body: goodSignature });
			await fs.mkdir(path.join(dest, 'occupied'), { recursive: true });
			const error = await failureOf(
				ensure(
					entryFor(iso, { fallbackUrl: `${secureBase}/mirror/${ISO_NAME}` }),
				),
			);
			expect(error).to.not.be.instanceOf(SignatureVerificationError);
			expect((error as NodeJS.ErrnoException).code).to.be.a('string');
			expect(await exists(`${dest}.part`)).to.equal(false);
			expect(hits).to.not.include(`/mirror/${ISO_NAME}.gpg`);
		});

		it('stays retryable when the fallback signature is unreachable', async function () {
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set(`/${ISO_NAME}.gpg`, {
				body: await sign(otherIso, signer, 'binary'),
			});
			routes.set(`/mirror/${ISO_NAME}.gpg`, { status: 503 });
			const error = await failureOf(
				ensure(
					entryFor(iso, { fallbackUrl: `${secureBase}/mirror/${ISO_NAME}` }),
				),
			);
			expect(error).to.not.be.instanceOf(SignatureVerificationError);
			expect(error.message).to.match(/HTTP 503/);
			await expectNothingKept();
		});

		it('lets signatureUrl add a location', async function () {
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set('/signatures/test.sig', { body: goodSignature });
			await ensure(
				entryFor(iso, { signatureUrl: `${secureBase}/signatures/test.sig` }),
			);
			expect(await exists(dest)).to.equal(true);
		});

		it('gives the manifest no way to turn verification off', async function () {
			routes.set(`/${ISO_NAME}`, { body: iso });
			for (const extra of [
				{ signatureUrl: '' },
				{ signatureUrl: false },
				{ signatureUrl: null },
				{ verify: false, signature: false, skipSignature: true },
			]) {
				const error = await failureOf(ensure(entryFor(iso, extra as any)));
				expect(error).to.be.instanceOf(SignatureUnavailableError);
			}
			await expectNothingKept();
		});

		it('checks every signature in a file, not just the first', async function () {
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set(`/${ISO_NAME}.gpg`, {
				body: Buffer.concat([
					await sign(iso, stranger, 'binary'),
					await sign(otherIso, signer, 'binary'),
					goodSignature,
				]),
			});
			await ensure(entryFor(iso));
			expect(await exists(dest)).to.equal(true);
		});

		it('tries signatureUrl when the adjacent signature is the wrong one', async function () {
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set('/signatures/test.sig', { body: goodSignature });
			for (const body of [
				await sign(iso, stranger, 'binary'),
				await sign(otherIso, signer, 'binary'),
				'<html>oops</html>',
			]) {
				routes.set(`/${ISO_NAME}.gpg`, { body });
				hits.length = 0;
				await ensure(
					entryFor(iso, { signatureUrl: `${secureBase}/signatures/test.sig` }),
				);
				expect(hits.filter((hit) => hit === `/${ISO_NAME}`)).to.have.length(1);
				expect(
					(await fs.readFile(`${dest}.gpg`)).equals(goodSignature),
				).to.equal(true);
				await fs.rm(dest);
				await fs.rm(`${dest}.gpg`);
			}
		});

		it('accepts a signature made by a signing subkey of a trusted key', async function () {
			const withSubkey = await makeKey({ subkeys: [{ sign: true }] });
			const signature = await sign(iso, withSubkey, 'binary');
			const { candidates } = await selectCandidates([signature], {
				trustedKeys: [withSubkey.trusted],
				notBefore: new Date(0),
			});
			expect(candidates).to.have.length(1);
			expect(
				candidates[0].packet.issuerKeyID.equals(
					withSubkey.privateKey.getKeyID(),
				),
			).to.equal(false);
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set(`/${ISO_NAME}.gpg`, { body: signature });
			await ensure(entryFor(iso), [withSubkey.trusted]);
			expect(await exists(dest)).to.equal(true);
		});

		it('refuses a weak or unknown hash algorithm before downloading', async function () {
			routes.set(`/${ISO_NAME}`, { body: iso });
			// byte 6 of a detached RSA-2048 signature is its hash algorithm
			expect([8, 9, 10]).to.include(goodSignature[6]);
			for (const algorithm of [1, 2, 3, 99]) {
				const altered = Buffer.from(goodSignature);
				altered[6] = algorithm;
				routes.set(`/${ISO_NAME}.gpg`, { body: altered });
				const error = await failureOf(ensure(entryFor(iso)));
				expect(error).to.be.instanceOf(SignatureVerificationError);
			}
			expect(hits).to.not.include(`/${ISO_NAME}`);
			await expectNothingKept();
		});

		it('refuses a signature older than the floor before downloading', async function () {
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set(`/${ISO_NAME}.gpg`, { body: goodSignature });
			const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
			const error = await failureOf(
				ensure(entryFor(iso), [signer.trusted], tomorrow),
			);
			expect(error).to.be.instanceOf(SignatureVerificationError);
			expect(error.message).to.match(/older than the oldest supported release/);
			expect(hits).to.not.include(`/${ISO_NAME}`);
			expect(DEFAULT_SIGNATURE_POLICY.notBefore).to.equal(
				OLDEST_ACCEPTED_SIGNATURE,
			);
			expect(OLDEST_ACCEPTED_SIGNATURE.toISOString()).to.equal(
				'2024-11-01T00:00:00.000Z',
			);
		});

		it('stops a download that runs past the size in the manifest', async function () {
			routes.set(`/${ISO_NAME}`, {
				body: Buffer.concat([iso, randomBytes(8 * 1024 * 1024)]),
			});
			routes.set(`/${ISO_NAME}.gpg`, { body: goodSignature });
			const error = await failureOf(ensure(entryFor(iso)));
			expect(error.message).to.match(/sent more than/);
			await expectNothingKept();
		});

		it('refuses an oversized manifest', async function () {
			routes.set('/manifest.json', { body: Buffer.alloc(2 * 1024 * 1024, 32) });
			const error = await failureOf(
				fetchManifestFrom(`${secureBase}/manifest.json`),
			);
			expect(error.message).to.match(/larger than/);
		});
	});

	describe('https only', function () {
		it('refuses an http manifest URL', async function () {
			routes.set('/manifest.json', { body: '{}' });
			const error = await failureOf(
				fetchManifestFrom(`${plainBase}/manifest.json`),
			);
			expect(error.message).to.match(/only https is allowed/);
			expect(hits).to.deep.equal([]);
		});

		it('refuses an http image URL', async function () {
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set(`/${ISO_NAME}.gpg`, { body: goodSignature });
			const error = await failureOf(
				ensure(entryFor(iso, { url: `${plainBase}/${ISO_NAME}` })),
			);
			expect(error.message).to.match(/only https is allowed/);
			expect(hits).to.deep.equal([]);
			await expectNothingKept();
		});

		it('refuses an http signatureUrl', async function () {
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set('/plain.sig', { body: goodSignature });
			const error = await failureOf(
				ensure(entryFor(iso, { signatureUrl: `${plainBase}/plain.sig` })),
			);
			expect(error.message).to.match(/only https is allowed/);
			expect(hits).to.not.include('/plain.sig');
		});

		it('refuses a redirect from https to http', async function () {
			routes.set(`/${ISO_NAME}.gpg`, { body: goodSignature });
			routes.set(`/${ISO_NAME}`, {
				status: 302,
				location: `${plainBase}/redirected.iso`,
			});
			routes.set('/redirected.iso', { body: iso });
			const error = await failureOf(ensure(entryFor(iso)));
			expect(error.message).to.match(/only https is allowed/);
			expect(hits).to.not.include('/redirected.iso');
			await expectNothingKept();

			routes.set('/manifest.json', {
				status: 301,
				location: `${plainBase}/manifest.json`,
			});
			const manifestError = await failureOf(
				fetchManifestFrom(`${secureBase}/manifest.json`),
			);
			expect(manifestError.message).to.match(/only https is allowed/);
		});

		it('follows a redirect that stays on https', async function () {
			routes.set(`/${ISO_NAME}.gpg`, { body: goodSignature });
			routes.set(`/${ISO_NAME}`, { status: 302, location: '/cdn/image' });
			routes.set('/cdn/image', { body: iso });
			await ensure(entryFor(iso));
			expect(await exists(dest)).to.equal(true);
		});

		it('allows http only through the environment, and still verifies', async function () {
			process.env.HEXOS_ALLOW_INSECURE_HTTP = '1';
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set(`/${ISO_NAME}.gpg`, {
				body: await sign(iso, stranger, 'binary'),
			});
			const entry = entryFor(iso, { url: `${plainBase}/${ISO_NAME}` });
			expect(await failureOf(ensure(entry))).to.be.instanceOf(
				SignatureVerificationError,
			);
			routes.set(`/${ISO_NAME}.gpg`, { body: goodSignature });
			await ensure(entry);
			expect(await exists(dest)).to.equal(true);
		});
	});

	describe('existing file', function () {
		it('is reused offline with the signature saved beside it', async function () {
			await fs.writeFile(dest, iso);
			await fs.writeFile(`${dest}.gpg`, goodSignature);
			const result = await ensure(entryFor(iso));
			expect(result.alreadyExisted).to.equal(true);
			expect(hits).to.deep.equal([]);
		});

		it('fetches the signature when none is saved', async function () {
			await fs.writeFile(dest, iso);
			routes.set(`/${ISO_NAME}.gpg`, { body: goodSignature });
			const result = await ensure(entryFor(iso));
			expect(result.alreadyExisted).to.equal(true);
			expect(hits).to.deep.equal([`/${ISO_NAME}.gpg`]);
			expect(await exists(`${dest}.gpg`)).to.equal(true);
		});

		it('falls back to the published signature when the saved one is stale', async function () {
			await fs.writeFile(dest, iso);
			await fs.writeFile(`${dest}.gpg`, await sign(otherIso, signer, 'binary'));
			routes.set(`/${ISO_NAME}.gpg`, { body: goodSignature });
			const result = await ensure(entryFor(iso));
			expect(result.alreadyExisted).to.equal(true);
			expect(hits).to.deep.equal([`/${ISO_NAME}.gpg`]);
		});

		it('never uses a planted file that matches the manifest', async function () {
			await fs.writeFile(dest, otherIso);
			await fs.writeFile(
				`${dest}.gpg`,
				await sign(otherIso, stranger, 'binary'),
			);
			routes.set(`/${ISO_NAME}`, { body: otherIso });
			routes.set(`/${ISO_NAME}.gpg`, { body: goodSignature });
			const error = await failureOf(ensure(entryFor(otherIso)));
			expect(error).to.be.instanceOf(SignatureVerificationError);
			expect(await exists(`${dest}.part`)).to.equal(false);
		});

		it('reports a missing signature for a planted file', async function () {
			await fs.writeFile(dest, otherIso);
			const error = await failureOf(ensure(entryFor(otherIso)));
			expect(error).to.be.instanceOf(SignatureUnavailableError);
			expect(hits).to.not.include(`/${ISO_NAME}`);
		});

		it('is replaced, not blocked on, when its signature does not hold', async function () {
			await fs.writeFile(dest, otherIso);
			await fs.writeFile(`${dest}.gpg`, 'junk');
			const entry = entryFor(iso, {
				fallbackUrl: `${secureBase}/mirror/${ISO_NAME}`,
			});
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set(`/${ISO_NAME}.gpg`, {
				body: await sign(iso, stranger, 'binary'),
			});
			routes.set(`/mirror/${ISO_NAME}`, { body: iso });
			routes.set(`/mirror/${ISO_NAME}.gpg`, { body: goodSignature });
			const result = await ensure(entry);
			expect(result.alreadyExisted).to.equal(false);
			expect((await fs.readFile(dest)).equals(iso)).to.equal(true);
			expect((await fs.readFile(`${dest}.gpg`)).equals(goodSignature)).to.equal(
				true,
			);
		});

		it("is reused with the other mirror's signature", async function () {
			await fs.writeFile(dest, iso);
			routes.set(`/${ISO_NAME}.gpg`, {
				body: await sign(iso, stranger, 'binary'),
			});
			routes.set(`/mirror/${ISO_NAME}.gpg`, { body: goodSignature });
			const result = await ensure(
				entryFor(iso, { fallbackUrl: `${secureBase}/mirror/${ISO_NAME}` }),
			);
			expect(result.alreadyExisted).to.equal(true);
			expect(hits).to.not.include(`/${ISO_NAME}`);
		});

		it('is downloaded again when the signature server is down', async function () {
			await fs.writeFile(dest, iso);
			routes.set(`/${ISO_NAME}.gpg`, { status: 503 });
			const error = await failureOf(ensure(entryFor(iso)));
			expect(error.message).to.match(/HTTP 503/);
			expect((await fs.readFile(dest)).equals(iso)).to.equal(true);
		});

		it('is replaced when its sha256 does not match', async function () {
			await fs.writeFile(dest, otherIso);
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set(`/${ISO_NAME}.gpg`, { body: goodSignature });
			const result = await ensure(entryFor(iso));
			expect(result.alreadyExisted).to.equal(false);
			expect((await fs.readFile(dest)).equals(iso)).to.equal(true);
		});
	});

	describe('key policy', function () {
		const check = async (signature: Buffer, trusted: TrustedSigningKey) => {
			const { candidates, reason } = await selectCandidates([signature], {
				trustedKeys: [trusted],
				notBefore: new Date(0),
			});
			if (candidates.length === 0) {
				return reason;
			}
			const started = await startSignatureCheck(candidates);
			started.sink.end(iso);
			return (await started.result()).failure;
		};

		it('accepts a signature made after the embedded key copy expired', async function () {
			const day = 24 * 60 * 60 * 1000;
			const created = new Date(Date.now() - 10 * day);
			const current = await makeKey({ date: created });
			const stale = await openpgp.reformatKey({
				privateKey: current.privateKey,
				userIDs: [{ name: 'Test Signer', email: 'signer@example.invalid' }],
				keyExpirationTime: 3600,
				date: created,
				format: 'object',
			});
			const embedded = {
				...current.trusted,
				armoredKey: stale.publicKey.armor(),
			};
			const [publicKey] = await loadTrustedKeys([embedded]);
			expect(
				((await publicKey.getExpirationTime()) as Date).getTime(),
			).to.be.below(Date.now());

			const signature = await sign(iso, current, 'binary');
			const strict = await openpgp.verify({
				message: await openpgp.createMessage({ binary: new Uint8Array(iso) }),
				signature: await openpgp.readSignature({
					binarySignature: new Uint8Array(signature),
				}),
				verificationKeys: publicKey,
			});
			expect((await failureOf(strict.signatures[0].verified)).message).to.match(
				/expired/i,
			);

			expect(await check(signature, embedded)).to.equal(undefined);
			expect(
				await check(await sign(otherIso, current, 'binary'), embedded),
			).to.match(/digest did not match/i);
		});

		it('rejects a signature that is not over the file', async function () {
			const [publicKey] = await loadTrustedKeys([signer.trusted]);
			const packets = new openpgp.PacketList<openpgp.SignaturePacket>();
			packets.push(publicKey.users[0].selfCertifications[0]);
			const reason = await check(
				Buffer.from(packets.write() as Uint8Array),
				signer.trusted,
			);
			expect(reason).to.match(/not a binary document signature/);
		});

		it('stops taking data when a signature fails before the end', async function () {
			const { candidates } = await selectCandidates([goodSignature], {
				trustedKeys: [signer.trusted],
				notBefore: new Date(0),
			});
			const failing = {
				...candidates[0],
				packet: {
					verify: () => Promise.reject(new Error('refused early')),
				} as any,
			};
			const started = await startSignatureCheck([failing]);
			const stopped = new Promise<Error>((resolve) =>
				started.sink.once('error', resolve),
			);
			started.sink.write(iso);
			expect((await stopped).message).to.equal('refused early');
			expect(started.sink.destroyed).to.equal(true);
			expect((await started.result()).failure).to.be.a('string');
		});

		it('rejects a signature from a revoked key', async function () {
			const key = await makeKey();
			const signature = await sign(iso, key, 'binary');
			expect(await check(signature, key.trusted)).to.equal(undefined);
			const revoked = await openpgp.revokeKey({
				key: key.privateKey,
				format: 'object',
			});
			const reason = await check(signature, {
				...key.trusted,
				armoredKey: revoked.publicKey.armor(),
			});
			expect(reason).to.match(/revoked/i);
		});
	});

	describe('image kinds', function () {
		let installerSigner: TestKey;

		const ensureAs = (
			kind: ImageKind | undefined,
			trustedKeys: TrustedSigningKey[],
		) =>
			ensureImageAt(entryFor(iso), dest, () => undefined, undefined, {
				kind,
				trustedKeys,
				notBefore: new Date(0),
			});

		const publish = async (key: TestKey) => {
			routes.set(`/${ISO_NAME}`, { body: iso });
			routes.set(`/${ISO_NAME}.gpg`, { body: await sign(iso, key, 'binary') });
		};

		const expectUntrusted = async (promise: Promise<unknown>) => {
			const error = await failureOf(promise);
			expect(error).to.be.instanceOf(SignatureVerificationError);
			expect(error.message).to.match(/not signed by a trusted key/);
			expect(hits).to.not.include(`/${ISO_NAME}`);
			await expectNothingKept();
		};

		before(async function () {
			installerSigner = await makeKey({}, 'installer');
		});

		it('pins the iX key to standard images and ships no installer key', async function () {
			expect(
				TRUSTED_SIGNING_KEYS.map((key) => [key.fingerprint, key.scope]),
			).to.deep.equal([[IX_FINGERPRINT, 'standard']]);
			expect(DEFAULT_SIGNATURE_POLICY.kind).to.equal('standard');
			const standard = await signaturePolicyFor('standard');
			expect(standard.kind).to.equal('standard');
			expect(standard.trustedKeys.map((key) => key.fingerprint)).to.deep.equal([
				IX_FINGERPRINT,
			]);
			const installer = await signaturePolicyFor('installer');
			expect(installer.kind).to.equal('installer');
			expect(installer.trustedKeys).to.deep.equal([]);
		});

		it('refuses every installer image while no installer key is trusted', async function () {
			for (const key of [signer, installerSigner, stranger]) {
				await publish(key);
				hits.length = 0;
				await expectUntrusted(
					ensureImageAt(
						entryFor(iso),
						dest,
						() => undefined,
						undefined,
						await signaturePolicyFor('installer'),
					),
				);
			}
		});

		it('accepts an installer key for an installer image only', async function () {
			await publish(installerSigner);
			await expectUntrusted(ensureAs('standard', [installerSigner.trusted]));
			await expectUntrusted(ensureAs(undefined, [installerSigner.trusted]));
			await expectUntrusted(
				ensureAs('standard', [signer.trusted, installerSigner.trusted]),
			);
			await ensureAs('installer', [installerSigner.trusted]);
			expect(await exists(dest)).to.equal(true);
		});

		it('accepts a standard key for a standard image only', async function () {
			await publish(signer);
			await expectUntrusted(ensureAs('installer', [signer.trusted]));
			await expectUntrusted(
				ensureAs('installer', [signer.trusted, installerSigner.trusted]),
			);
			await expectUntrusted(
				ensureAs('installer', [...TRUSTED_SIGNING_KEYS, { ...signer.trusted }]),
			);
			await ensureAs('standard', [signer.trusted, installerSigner.trusted]);
			expect(await exists(dest)).to.equal(true);
		});

		it('does not reuse a saved file across kinds', async function () {
			await fs.writeFile(dest, iso);
			await fs.writeFile(`${dest}.gpg`, await sign(iso, signer, 'binary'));
			routes.set(`/${ISO_NAME}.gpg`, {
				body: await sign(iso, signer, 'binary'),
			});
			const error = await failureOf(
				ensureAs('installer', [signer.trusted, installerSigner.trusted]),
			);
			expect(error).to.be.instanceOf(SignatureVerificationError);
			expect(hits).to.not.include(`/${ISO_NAME}`);
		});

		describe('development installer key', function () {
			let keyFile: string;

			const ensureWith = async (policy: SignaturePolicy) =>
				ensureImageAt(entryFor(iso), dest, () => undefined, undefined, policy);

			beforeEach(async function () {
				keyFile = path.join(dir, 'dev-installer-key.asc');
				await fs.writeFile(keyFile, stranger.trusted.armoredKey);
			});

			it('is a release build unless the build says development', function () {
				expect(BUILD_SETTING).to.equal('release');
				expect(BUILD_MODE).to.equal('release');
				expect(buildModeFrom('development')).to.equal('development');
				for (const setting of [
					undefined,
					null,
					'',
					'release',
					'Development',
					'development ',
					'dev',
					'debug',
					true,
					1,
					{},
				]) {
					expect(buildModeFrom(setting), String(setting)).to.equal('release');
				}
			});

			it('is written into the compiled sidecar by the build, for npm start only', async function () {
				expect(buildSettingFor('start')).to.equal('development');
				for (const event of ['make', 'package', 'publish', '', undefined]) {
					expect(buildSettingFor(event), String(event)).to.equal('release');
				}
				const shared = path.join(dir, 'shared');
				// without the compiled module there is nothing to set
				expect(() => writeBuildSetting(dir, 'development')).to.throw(
					/hexos-build-setting/,
				);
				await fs.mkdir(shared);
				const compiled = path.join(shared, 'hexos-build-setting.js');
				await fs.writeFile(compiled, 'exports.BUILD_SETTING = "release";');
				for (const setting of ['development', 'release'] as const) {
					writeBuildSetting(dir, setting);
					delete require.cache[require.resolve(compiled)];
					expect(require(compiled)).to.deep.equal({ BUILD_SETTING: setting });
					expect(buildModeFrom(require(compiled).BUILD_SETTING)).to.equal(
						setting,
					);
				}
				expect(() => writeBuildSetting(dir, 'anything' as any)).to.throw();
			});

			it('is ignored in a release build, which still refuses its images', async function () {
				await publish(stranger);
				process.env.HEXOS_DEV_INSTALLER_KEY_FILE = keyFile;
				for (const policy of [
					await signaturePolicyFor('installer'),
					await signaturePolicyFor('installer', 'release'),
					await signaturePolicyFor('installer', buildModeFrom(undefined)),
				]) {
					expect(policy.trustedKeys).to.deep.equal([]);
					hits.length = 0;
					await expectUntrusted(ensureWith(policy));
				}
				// never read at all: a bad file is not even an error
				for (const bad of [path.join(dir, 'missing'), dir]) {
					process.env.HEXOS_DEV_INSTALLER_KEY_FILE = bad;
					expect(
						(await signaturePolicyFor('installer', 'release')).trustedKeys,
					).to.deep.equal([]);
				}
			});

			it('says once at start that a release build ignores it', function () {
				expect(ignoredDevelopmentKeyNotice('release')).to.equal(undefined);
				expect(ignoredDevelopmentKeyNotice('development')).to.equal(undefined);
				process.env.HEXOS_DEV_INSTALLER_KEY_FILE = keyFile;
				expect(ignoredDevelopmentKeyNotice('release')).to.equal(
					'HEXOS_DEV_INSTALLER_KEY_FILE is set but ignored in release builds',
				);
				expect(ignoredDevelopmentKeyNotice()).to.match(
					/ignored in release builds/,
				);
				expect(ignoredDevelopmentKeyNotice('development')).to.equal(undefined);
			});

			it('is trusted for installer images in a development run', async function () {
				await publish(stranger);
				await expectUntrusted(
					ensureWith(await signaturePolicyFor('installer', 'development')),
				);
				process.env.HEXOS_DEV_INSTALLER_KEY_FILE = keyFile;
				const policy = await signaturePolicyFor('installer', 'development');
				expect(
					policy.trustedKeys.map((key) => [key.fingerprint, key.scope]),
				).to.deep.equal([[stranger.trusted.fingerprint, 'installer']]);
				await ensureWith(policy);
				expect(await exists(dest)).to.equal(true);
			});

			it('never widens what a standard image accepts', async function () {
				process.env.HEXOS_DEV_INSTALLER_KEY_FILE = keyFile;
				const policy = await signaturePolicyFor('standard', 'development');
				expect(policy.trustedKeys.map((key) => key.fingerprint)).to.deep.equal([
					IX_FINGERPRINT,
				]);
				await publish(stranger);
				await expectUntrusted(ensureWith(policy));
				// even handed to a standard check directly, its scope keeps it out
				const installer = await signaturePolicyFor('installer', 'development');
				expect(installer.trustedKeys).to.have.length(1);
				await expectUntrusted(ensureAs('standard', installer.trustedKeys));
			});

			it('is refused when the file is not one public key', async function () {
				for (const [content, words] of [
					[stranger.privateKey.armor(), /private key/],
					['not a key', /HEXOS_DEV_INSTALLER_KEY_FILE/],
					[randomBytes(200 * 1024).toString('base64'), /too large/],
				] as Array<[string, RegExp]>) {
					await fs.writeFile(keyFile, content);
					process.env.HEXOS_DEV_INSTALLER_KEY_FILE = keyFile;
					const error = await failureOf(
						signaturePolicyFor('installer', 'development'),
					);
					expect(error.message).to.match(words);
					expect(error).to.not.be.instanceOf(SignatureVerificationError);
				}
				process.env.HEXOS_DEV_INSTALLER_KEY_FILE = path.join(dir, 'missing');
				expect(
					(await failureOf(signaturePolicyFor('installer', 'development')))
						.message,
				).to.match(/HEXOS_DEV_INSTALLER_KEY_FILE/);
				// a standard image never reads the file at all
				expect(
					(await signaturePolicyFor('standard', 'development')).trustedKeys,
				).to.have.length(1);
			});
		});
	});

	describe('installer key rotation', function () {
		const DAY = 24 * 60 * 60 * 1000;

		// An offline primary that only certifies, and the subkey the build signs with
		let primary: TestKey;
		let pinned: TrustedSigningKey;

		const subkeyIds = (key: openpgp.PrivateKey) =>
			key.subkeys.map((subkey) => subkey.getKeyID());

		const signWith = async (
			key: openpgp.PrivateKey,
			subkey: number,
			data: Buffer = iso,
			date?: Date,
		) =>
			Buffer.from(
				(await openpgp.sign({
					message: await openpgp.createMessage({
						binary: new Uint8Array(data),
					}),
					signingKeys: key,
					signingKeyIDs: [subkeyIds(key)[subkey]],
					detached: true,
					format: 'binary',
					date,
				})) as any,
			);

		const published = (key: openpgp.PrivateKey | openpgp.PublicKey) =>
			Buffer.from(key.toPublic().armor());

		/** Verify as the download does, for an installer image unless told otherwise. */
		const verdict = async (
			signature: Buffer,
			options: {
				keys?: Buffer[];
				trusted?: TrustedSigningKey[];
				kind?: ImageKind;
				data?: Buffer;
			} = {},
		) => {
			const { candidates, reason } = await selectCandidates(
				[signature],
				{
					kind: options.kind ?? 'installer',
					trustedKeys: options.trusted ?? [pinned],
					notBefore: new Date(0),
				},
				options.keys,
			);
			if (candidates.length === 0) {
				return reason;
			}
			const started = await startSignatureCheck(candidates);
			started.sink.end(options.data ?? iso);
			const result = await started.result();
			return result.failure ?? 'verified';
		};

		before(async function () {
			primary = await makeKey(
				{ subkeys: [{ sign: true }], date: new Date(Date.now() - 10 * DAY) },
				'installer',
			);
			pinned = primary.trusted;
		});

		it('accepts a signature made by a signing subkey of a pinned primary', async function () {
			const signature = await signWith(primary.privateKey, 0);
			const [packet] = await openpgp
				.readSignature({ binarySignature: new Uint8Array(signature) })
				.then((read) => read.packets);
			expect(packet.issuerKeyID.equals(primary.privateKey.getKeyID())).to.equal(
				false,
			);
			expect(pinned.fingerprint).to.equal(
				primary.privateKey.getFingerprint().toUpperCase(),
			);
			expect(await verdict(signature)).to.equal('verified');
			expect(await verdict(signature, { data: otherIso })).to.match(
				/digest did not match/i,
			);
		});

		it('accepts a new subkey once the published key carries it', async function () {
			// A subkey made after the Imager was built: the pinned copy lacks it
			const rotated = await primary.privateKey.addSubkey({ sign: true });
			expect(rotated.subkeys).to.have.length(2);
			const signature = await signWith(rotated, 1);
			expect(await verdict(signature)).to.equal('not signed by a trusted key');
			expect(await verdict(signature, { keys: [published(rotated)] })).to.equal(
				'verified',
			);
			// binary form of the key too, and beside files that are no use
			expect(
				await verdict(signature, {
					keys: [
						Buffer.from('<html>not found</html>'),
						randomBytes(300),
						Buffer.from(rotated.toPublic().write() as Uint8Array),
					],
				}),
			).to.equal('verified');
			// the old subkey still verifies with the new key published
			expect(
				await verdict(await signWith(rotated, 0), {
					keys: [published(rotated)],
				}),
			).to.equal('verified');
		});

		it('takes a published key only for the primary it pins', async function () {
			const other = await makeKey({ subkeys: [{ sign: true }] }, 'installer');
			const signature = await signWith(other.privateKey, 0);
			expect(
				await verdict(signature, { keys: [published(other.privateKey)] }),
			).to.equal('not signed by a trusted key');

			// another primary's subkey grafted onto the pinned primary
			const own = primary.privateKey.toPublic().toPacketList();
			const foreign = other.privateKey.toPublic().toPacketList();
			const grafted = new openpgp.PacketList<any>();
			for (const packet of own) {
				grafted.push(packet);
			}
			const from = foreign.findIndex(
				(packet: any) =>
					packet.constructor.tag === openpgp.enums.packet.publicSubkey,
			);
			for (const packet of foreign.slice(from)) {
				grafted.push(packet);
			}
			const forged = await openpgp.readKey({
				binaryKey: grafted.write() as Uint8Array,
			});
			expect(forged.getFingerprint().toUpperCase()).to.equal(
				pinned.fingerprint,
			);
			expect(forged.subkeys).to.have.length(2);
			expect(
				await verdict(signature, { keys: [published(forged)] }),
			).to.not.equal('verified');

			// a private key is never taken as a published key
			const rotated = await primary.privateKey.addSubkey({ sign: true });
			expect(
				await verdict(await signWith(rotated, 1), {
					keys: [Buffer.from(rotated.armor())],
				}),
			).to.equal('not signed by a trusted key');
		});

		it('refuses a signature from an expired subkey', async function () {
			const made = new Date(Date.now() - 2 * DAY);
			const rotated = await primary.privateKey.addSubkey({
				sign: true,
				keyExpirationTime: 3600,
				date: made,
			});
			// signed while the subkey was valid, checked after it expired
			const signature = await signWith(
				rotated,
				1,
				iso,
				new Date(made.getTime() + 60000),
			);
			const reason = await verdict(signature, { keys: [published(rotated)] });
			expect(reason).to.not.equal('verified');
			expect(reason).to.match(/expired/i);
		});

		it('refuses a signature from a revoked subkey', async function () {
			const rotated = await primary.privateKey.addSubkey({ sign: true });
			const signature = await signWith(rotated, 1);
			const revoked = await openpgp.readPrivateKey({
				armoredKey: rotated.armor(),
			});
			revoked.subkeys[1] = await rotated.subkeys[1].revoke(
				rotated.keyPacket as any,
			);
			expect(await verdict(signature, { keys: [published(rotated)] })).to.equal(
				'verified',
			);
			// the published key says the subkey is revoked
			expect(await verdict(signature, { keys: [published(revoked)] })).to.match(
				/revoked/i,
			);
			// an Imager built with the revocation keeps it, whatever is published
			const shipped = { ...pinned, armoredKey: revoked.toPublic().armor() };
			for (const keys of [[published(rotated)], [], undefined]) {
				expect(await verdict(signature, { trusted: [shipped], keys })).to.match(
					/revoked/i,
				);
			}
			// and a revoked primary takes every subkey with it
			const dead = await openpgp.revokeKey({
				key: rotated,
				format: 'object',
			});
			expect(
				await verdict(signature, { keys: [published(dead.publicKey)] }),
			).to.match(/revoked/i);
		});

		it('trusts two pinned primaries during a changeover', async function () {
			const next = await makeKey({ subkeys: [{ sign: true }] }, 'installer');
			const stray = await makeKey({ subkeys: [{ sign: true }] }, 'installer');
			const both = [pinned, next.trusted];
			expect(
				await verdict(await signWith(primary.privateKey, 0), { trusted: both }),
			).to.equal('verified');
			expect(
				await verdict(await signWith(next.privateKey, 0), { trusted: both }),
			).to.equal('verified');
			expect(
				await verdict(await signWith(stray.privateKey, 0), {
					trusted: both,
					keys: [published(stray.privateKey)],
				}),
			).to.equal('not signed by a trusted key');
			// each takes its own published key
			const rotated = await next.privateKey.addSubkey({ sign: true });
			expect(
				await verdict(await signWith(rotated, 1), {
					trusted: both,
					keys: [published(primary.privateKey), published(rotated)],
				}),
			).to.equal('verified');
		});

		it('never reads a published key for a standard image', async function () {
			const standard = await makeKey({ subkeys: [{ sign: true }] });
			const rotated = await standard.privateKey.addSubkey({ sign: true });
			const signature = await signWith(rotated, 1);
			expect(
				await verdict(signature, {
					kind: 'standard',
					trusted: [standard.trusted],
					keys: [published(rotated)],
				}),
			).to.equal('not signed by a trusted key');
		});

		describe('download', function () {
			let rotated: openpgp.PrivateKey;

			const ensureInstaller = () =>
				ensureImageAt(entryFor(iso), dest, () => undefined, undefined, {
					kind: 'installer',
					trustedKeys: [pinned],
					notBefore: new Date(0),
				});

			beforeEach(async function () {
				rotated = await primary.privateKey.addSubkey({ sign: true });
				routes.set(`/${ISO_NAME}`, { body: iso });
				routes.set(`/${ISO_NAME}.gpg`, { body: await signWith(rotated, 1) });
			});

			it('fetches the key published beside the image and keeps it', async function () {
				routes.set(`/${ISO_NAME}.key`, { body: published(rotated) });
				const result = await ensureInstaller();
				expect(result.alreadyExisted).to.equal(false);
				expect(hits).to.include(`/${ISO_NAME}.key`);
				expect(
					(await fs.readFile(`${dest}.key`)).equals(published(rotated)),
				).to.equal(true);
				// and uses it again with no network at all
				hits.length = 0;
				routes.clear();
				expect((await ensureInstaller()).alreadyExisted).to.equal(true);
				expect(hits).to.deep.equal([]);
			});

			it('refuses the new subkey when no key is published', async function () {
				const error = await failureOf(ensureInstaller());
				expect(error).to.be.instanceOf(SignatureVerificationError);
				expect(error.message).to.match(/not signed by a trusted key/);
				expect(hits).to.include(`/${ISO_NAME}.key`);
				expect(hits).to.not.include(`/${ISO_NAME}`);
				await expectNothingKept();
				expect(await exists(`${dest}.key`)).to.equal(false);
			});

			it('takes the key from the mirror that has it', async function () {
				routes.set(`/mirror/${ISO_NAME}`, { body: iso });
				routes.set(`/mirror/${ISO_NAME}.gpg`, {
					body: await signWith(rotated, 1),
				});
				routes.set(`/mirror/${ISO_NAME}.key`, { body: published(rotated) });
				await ensureImageAt(
					entryFor(iso, { fallbackUrl: `${secureBase}/mirror/${ISO_NAME}` }),
					dest,
					() => undefined,
					undefined,
					{ kind: 'installer', trustedKeys: [pinned], notBefore: new Date(0) },
				);
				expect(await exists(dest)).to.equal(true);
				expect(hits).to.not.include(`/${ISO_NAME}`);
			});

			it('ignores an oversized or unreachable key file', async function () {
				routes.set(`/${ISO_NAME}.gpg`, {
					body: await signWith(primary.privateKey, 0),
				});
				for (const route of [
					{ body: randomBytes(300 * 1024) },
					{ status: 503 },
					{ body: 'junk' },
				]) {
					routes.set(`/${ISO_NAME}.key`, route);
					await ensureInstaller();
					expect(await exists(dest)).to.equal(true);
					expect(await exists(`${dest}.key`)).to.equal(false);
					await fs.rm(dest);
					await fs.rm(`${dest}.gpg`);
				}
			});

			it('treats a key file that could not be reached as retryable', async function () {
				routes.set(`/${ISO_NAME}.key`, { status: 503 });
				const error = await failureOf(ensureInstaller());
				expect(error).to.not.be.instanceOf(SignatureVerificationError);
				expect(error.message).to.match(/HTTP 503/);
				expect(hits).to.not.include(`/${ISO_NAME}`);
				await expectNothingKept();
			});

			it('asks for no key file for a standard image', async function () {
				routes.set(`/${ISO_NAME}.gpg`, { body: goodSignature });
				routes.set(`/${ISO_NAME}.key`, { body: published(rotated) });
				await ensure(entryFor(iso));
				expect(hits).to.not.include(`/${ISO_NAME}.key`);
				expect(await exists(`${dest}.key`)).to.equal(false);
			});
		});
	});
});
