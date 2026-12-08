/*
 * The installer code: a random code HexOS Imager makes for each installer it
 * writes. It goes onto the installer and is shown to the owner, who later
 * types it in the deck to prove the server started from that installer is
 * theirs. Whoever holds the code can set that server up, so it is never
 * logged and never saved.
 *
 * Pure Node: used by the renderer, the sidecar and the tests.
 */

import { randomBytes } from 'crypto';

import type { InstallerSlot } from './hexos-installer-slot';
import { isInstallerCode, isInstallerDeck } from './hexos-installer-slot';

/** Crockford's alphabet: 32 characters, so `byte % 32` has no bias. */
export const INSTALLER_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_CHARACTERS = 12;
const GROUP = 4;
const REDACTED = '[installer code]';

export interface InstallerWriteRequest {
	slot: InstallerSlot;
	code: string;
}

export class InstallerTargetCountError extends Error {
	public code = 'EINSTALLERTARGETS';

	constructor() {
		super('An installer code can be written to one drive at a time.');
		this.name = 'InstallerTargetCountError';
	}
}

/** A new code, shown and written as `XXXX-XXXX-XXXX`. */
export function generateInstallerCode(
	random: (size: number) => Buffer = randomBytes,
): string {
	const characters = [...random(CODE_CHARACTERS)].map(
		(byte) => INSTALLER_CODE_ALPHABET[byte % INSTALLER_CODE_ALPHABET.length],
	);
	const groups: string[] = [];
	for (let index = 0; index < characters.length; index += GROUP) {
		groups.push(characters.slice(index, index + GROUP).join(''));
	}
	return groups.join('-');
}

/** The link the owner opens to use the code, on the deck the image names. */
export function installerLink(deck: string, code: string): string {
	if (!isInstallerDeck(deck) || !isInstallerCode(code)) {
		throw new Error('Cannot build an installer link from that deck and code.');
	}
	return `https://${deck}/i/${code}`;
}

/**
 * What a flash has to carry so the sidecar writes a code: nothing for an
 * ordinary image, and a newly made code for an installer image. One code is
 * for one installer, so more than one target is refused.
 */
export function installerWriteRequest(
	image: { installerSlot?: InstallerSlot },
	targetCount: number,
	makeCode: () => string = generateInstallerCode,
): InstallerWriteRequest | undefined {
	if (image.installerSlot === undefined) {
		return undefined;
	}
	if (targetCount !== 1) {
		throw new InstallerTargetCountError();
	}
	return { slot: image.installerSlot, code: makeCode() };
}

/** A copy of the write options that is safe to log. */
export function loggableWriteOptions<T extends object>(
	options: T & { installer?: any },
): T & { installer?: any } {
	if (options.installer === undefined) {
		return options;
	}
	return { ...options, installer: { ...options.installer, code: REDACTED } };
}

/**
 * Hand a write to the sidecar. The log line the app has always printed here
 * gets the redacted copy; only the socket gets the code.
 */
export function sendWriteRequest<T extends object>(
	emit: (type: string, payload: T) => void,
	log: (...args: any[]) => void,
	options: T & { installer?: any },
): void {
	log('params', loggableWriteOptions(options));
	emit('write', options);
}
