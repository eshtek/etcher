/*
 * Detached OpenPGP signature verification for HexOS installer images.
 *
 * The file is never held in memory: its bytes are piped through `sink` in
 * the same pass that writes or hashes them, and the outcome is read once the
 * stream has ended.
 */

import { promises as fs } from 'fs';
import { Writable } from 'stream';
import * as openpgp from 'openpgp';

import type { BuildMode } from './hexos-build-mode';
import { BUILD_MODE } from './hexos-build-mode';
import type { ImageKind, TrustedSigningKey } from './hexos-signing-keys';
import {
	OLDEST_ACCEPTED_SIGNATURE,
	TRUSTED_SIGNING_KEYS,
} from './hexos-signing-keys';

export type { ImageKind, TrustedSigningKey } from './hexos-signing-keys';

export interface SignaturePolicy {
	/**
	 * The kind of image being verified; a standard image when left out. Only
	 * keys whose scope is this kind count, whatever else `trustedKeys` holds.
	 */
	kind?: ImageKind;
	trustedKeys: TrustedSigningKey[];
	/** Signatures created before this are refused. */
	notBefore: Date;
}

export const DEFAULT_SIGNATURE_POLICY: SignaturePolicy = {
	kind: 'standard',
	trustedKeys: TRUSTED_SIGNING_KEYS,
	notBefore: OLDEST_ACCEPTED_SIGNATURE,
};

export const MAX_SIGNATURE_BYTES = 64 * 1024;
export const MAX_PUBLISHED_KEY_BYTES = 64 * 1024;
const MAX_KEY_FILE_BYTES = 64 * 1024;
const DEV_INSTALLER_KEY_ENV = 'HEXOS_DEV_INSTALLER_KEY_FILE';

const describe = (error: any): string => error?.message ?? String(error);

/**
 * One extra key for installer images, for developers who build their own:
 * a public key in the file the environment names. It adds a trust root, so
 * it exists in a development run only (`npm start`). A release build never
 * calls this, whatever its environment says: see hexos-build-setting.ts.
 * The key's scope is fixed here, so it can never verify a standard image.
 */
async function developmentInstallerKey(): Promise<
	TrustedSigningKey | undefined
> {
	const file = process.env[DEV_INSTALLER_KEY_ENV];
	if (!file) {
		return undefined;
	}
	let key: openpgp.Key;
	let armoredKey: string;
	try {
		if ((await fs.stat(file)).size > MAX_KEY_FILE_BYTES) {
			throw new Error('the file is too large');
		}
		armoredKey = await fs.readFile(file, 'utf8');
		key = await openpgp.readKey({ armoredKey });
	} catch (error) {
		throw new Error(
			`${DEV_INSTALLER_KEY_ENV} does not name a readable public key: ${describe(error)}`,
		);
	}
	if (key.isPrivate()) {
		throw new Error(
			`${DEV_INSTALLER_KEY_ENV} names a private key; it takes the public key`,
		);
	}
	return {
		owner: `Development installer key (${DEV_INSTALLER_KEY_ENV})`,
		fingerprint: key.getFingerprint().toUpperCase(),
		armoredKey,
		scope: 'installer',
	};
}

/**
 * Said once when the sidecar starts, if the variable is set where it does
 * nothing.
 */
export function ignoredDevelopmentKeyNotice(
	mode: BuildMode = BUILD_MODE,
): string | undefined {
	return mode !== 'development' && process.env[DEV_INSTALLER_KEY_ENV]
		? `${DEV_INSTALLER_KEY_ENV} is set but ignored in release builds`
		: undefined;
}

/**
 * The policy an image of this kind is verified with. `mode` is the build
 * constant; it is a parameter only so the tests can exercise both builds.
 */
export async function signaturePolicyFor(
	kind: ImageKind,
	mode: BuildMode = BUILD_MODE,
): Promise<SignaturePolicy> {
	const trustedKeys = TRUSTED_SIGNING_KEYS.filter((key) => key.scope === kind);
	if (kind === 'installer' && mode === 'development') {
		const development = await developmentInstallerKey();
		if (development !== undefined) {
			trustedKeys.push(development);
		}
	}
	return { kind, trustedKeys, notBefore: OLDEST_ACCEPTED_SIGNATURE };
}
const MAX_CANDIDATES = 4;
const ARMOR_HEADER = '-----BEGIN PGP SIGNATURE-----';
const ARMORED_KEY_HEADER = '-----BEGIN PGP PUBLIC KEY BLOCK-----';
const ACCEPTED_HASHES: number[] = [
	openpgp.enums.hash.sha256,
	openpgp.enums.hash.sha384,
	openpgp.enums.hash.sha512,
];

/** One signature that could still verify the file, and the key to check it with. */
export interface SignatureCandidate {
	packet: openpgp.SignaturePacket;
	keyPacket: openpgp.AnyKeyPacket;
	/** The signature file this packet came from. */
	source: Buffer;
	/** The published key file its signing subkey was taken from, if any. */
	keySource?: Buffer;
}

export interface SignatureCheck {
	/** Receives exactly the bytes of the file being verified. */
	sink: Writable;
	/**
	 * `source` is the signature file that verified; without one, `failure`
	 * says why none did.
	 */
	result: () => Promise<{
		source?: Buffer;
		keySource?: Buffer;
		failure?: string;
	}>;
}

/** Accepts both `gpg --detach-sign` (binary) and `--armor` output. */
export async function parseSignature(
	bytes: Buffer,
): Promise<openpgp.SignaturePacket[]> {
	const signature = bytes
		.toString('latin1')
		.trimStart()
		.startsWith(ARMOR_HEADER)
		? await openpgp.readSignature({ armoredSignature: bytes.toString('utf8') })
		: await openpgp.readSignature({ binarySignature: new Uint8Array(bytes) });
	return [...signature.packets];
}

export async function loadTrustedKeys(
	trusted: TrustedSigningKey[] = TRUSTED_SIGNING_KEYS,
): Promise<openpgp.PublicKey[]> {
	return Promise.all(
		trusted.map(async ({ fingerprint, armoredKey }) => {
			const key = await openpgp.readKey({ armoredKey });
			if (
				key.isPrivate() ||
				key.getFingerprint().toUpperCase() !== fingerprint.toUpperCase()
			) {
				throw new Error(
					`Embedded signing key does not match fingerprint ${fingerprint}`,
				);
			}
			return key;
		}),
	);
}

/** A pinned key, and the published key file it was last updated from. */
interface PinnedKey {
	key: openpgp.PublicKey;
	keySource?: Buffer;
}

async function readPublishedKeys(file: Buffer): Promise<openpgp.Key[]> {
	try {
		return file.toString('latin1').trimStart().startsWith(ARMORED_KEY_HEADER)
			? await openpgp.readKeys({ armoredKeys: file.toString('utf8') })
			: await openpgp.readKeys({ binaryKeys: new Uint8Array(file) });
	} catch {
		return [];
	}
}

/**
 * Bring pinned installer keys up to date with the key files published beside
 * an image, so a signing subkey made after this build can be used.
 *
 * Trust stays with the pinned primary key. A published key counts only when
 * its primary fingerprint is a pinned one, and it can only add to that key:
 * a subkey is used only if the pinned primary signed its binding, which is
 * checked when the subkey is picked. Revocations are kept from both copies,
 * so one shipped in the build cannot be dropped by publishing an older key.
 */
async function withPublishedKeys(
	pinned: openpgp.PublicKey[],
	publishedKeys: Buffer[],
): Promise<PinnedKey[]> {
	const keys: PinnedKey[] = pinned.map((key) => ({ key }));
	for (const file of publishedKeys) {
		if (file.length > MAX_PUBLISHED_KEY_BYTES) {
			continue;
		}
		for (const published of await readPublishedKeys(file)) {
			const entry = keys.find(
				(known) => known.key.getFingerprint() === published.getFingerprint(),
			);
			if (entry === undefined || published.isPrivate()) {
				continue;
			}
			try {
				entry.key = await entry.key.update(published);
				entry.keySource = file;
			} catch {
				// not a key this one can be updated from
			}
		}
	}
	return keys;
}

/**
 * Pick, from any number of signature files, the signatures worth hashing the
 * image for. Everything that can be known from the signature alone is
 * decided here, before a byte of the image is read: signer, signature type,
 * hash and key algorithms, and age.
 *
 * Key policy: trust is the pinned fingerprint. The embedded copy of a key
 * cannot be refreshed when its owner extends the expiry, so key validity is
 * checked without a date: a copy that has passed its expiry still verifies,
 * including signatures made after that date. Revoked keys, invalid
 * self-signatures and subkeys without a valid signing binding are rejected.
 * Signatures dated in the future are not rejected either: the date is
 * covered by the signature, so it cannot be forged, and a wrong clock on
 * the user's machine would otherwise fail a good image.
 *
 * Installer images differ in two ways. `publishedKeys`, the key files found
 * beside the image, can bring a pinned key up to date (never read for a
 * standard image). And key validity is checked against the clock, so an
 * expired signing subkey is refused.
 */
export async function selectCandidates(
	files: Buffer[],
	policy: SignaturePolicy = DEFAULT_SIGNATURE_POLICY,
	publishedKeys: Buffer[] = [],
): Promise<{ candidates: SignatureCandidate[]; reason: string }> {
	const kind = policy.kind ?? 'standard';
	const pinned = await loadTrustedKeys(
		policy.trustedKeys.filter((key) => key.scope === kind),
	);
	const keys: PinnedKey[] =
		kind === 'installer'
			? await withPublishedKeys(pinned, publishedKeys)
			: pinned.map((key) => ({ key }));
	// The embedded copy of the iX key cannot be refreshed, so its expiry is
	// not enforced. Installer keys are refreshed from the published key and
	// their subkeys rotate, so an expired key or subkey is refused.
	const validAt = kind === 'installer' ? new Date() : null;
	const candidates: SignatureCandidate[] = [];
	const seen = new Set<string>();
	let reason = 'no signature found';
	for (const source of files) {
		let packets: openpgp.SignaturePacket[];
		try {
			packets = await parseSignature(source);
		} catch {
			reason = 'the signature file is not an OpenPGP signature';
			continue;
		}
		for (const packet of packets) {
			const trusted = keys.find(
				(known) => known.key.getKeys(packet.issuerKeyID).length > 0,
			);
			if (trusted === undefined) {
				reason = 'not signed by a trusted key';
				continue;
			}
			const { key, keySource } = trusted;
			// Only a signature over the file's bytes counts; other types
			// (standalone, certifications) sign something else entirely.
			if (
				packet.signatureType !== openpgp.enums.signature.binary ||
				packet.version !== 4
			) {
				reason = 'not a binary document signature';
				continue;
			}
			if (
				packet.hashAlgorithm === null ||
				!ACCEPTED_HASHES.includes(packet.hashAlgorithm)
			) {
				reason = 'the signature uses an unsupported hash algorithm';
				continue;
			}
			if (!(packet.created instanceof Date)) {
				reason = 'the signature has no creation time';
				continue;
			}
			if (packet.created < policy.notBefore) {
				reason = 'the signature is older than the oldest supported release';
				continue;
			}
			let signingKey;
			try {
				signingKey = await key.getSigningKey(packet.issuerKeyID, validAt);
			} catch (error) {
				reason = describe(error);
				continue;
			}
			if (packet.publicKeyAlgorithm !== signingKey.keyPacket.algorithm) {
				reason = 'the signature does not match its key type';
				continue;
			}
			const id = Buffer.from(packet.write() as Uint8Array).toString('base64');
			if (seen.has(id) || candidates.length >= MAX_CANDIDATES) {
				continue;
			}
			seen.add(id);
			candidates.push({
				packet,
				keyPacket: signingKey.keyPacket,
				source,
				keySource,
			});
		}
	}
	return { candidates, reason };
}

/**
 * Check every candidate against one pass over the file. The file verifies
 * if any candidate does.
 */
export async function startSignatureCheck(
	candidates: SignatureCandidate[],
): Promise<SignatureCheck> {
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const writer = writable.getWriter();
	const message = await openpgp.createMessage({ binary: readable as any });
	const literal = message.packets.filterByTag(
		openpgp.enums.packet.literalData,
	)[0];
	let inputEnded = false;

	const sink = new Writable({
		write(chunk: Buffer, _encoding, callback) {
			writer.write(chunk).then(() => callback(), callback);
		},
		final(callback) {
			inputEnded = true;
			writer.close().then(() => callback(), callback);
		},
		destroy(error, callback) {
			writer.abort(error ?? undefined).catch(() => undefined);
			callback(error);
		},
	});

	// Each packet hashes its own passive clone of the data, taken
	// synchronously here; reading the original below is what drives them.
	const verdicts = candidates.map(({ packet, keyPacket }) =>
		packet
			.verify(
				keyPacket,
				openpgp.enums.signature.binary,
				literal,
				null as any,
				true,
			)
			.then(
				() => undefined,
				(error) => {
					// A clone nobody reads any more would buffer the rest of
					// the file, so a verdict before the end stops the transfer.
					if (!inputEnded) {
						sink.destroy(new Error(describe(error)));
					}
					return describe(error);
				},
			),
	);

	const outcome = (async () => {
		const reader = (
			message.getLiteralData() as unknown as ReadableStream<Uint8Array>
		).getReader();
		for (;;) {
			const { done } = await reader.read();
			if (done) {
				break;
			}
		}
		const failures = await Promise.all(verdicts);
		const verified = failures.indexOf(undefined);
		return verified === -1
			? { failure: failures[0] ?? 'no signature to check' }
			: {
					source: candidates[verified].source,
					keySource: candidates[verified].keySource,
				};
	})().catch((error) => ({ failure: describe(error) }));

	return { sink, result: () => outcome };
}
