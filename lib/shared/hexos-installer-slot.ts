/*
 * The slot for the installer code in a HexOS installer image.
 *
 * The image is an ISO9660 disc with one file in its root directory,
 * `hexos-installer.slot`: 4096 bytes in one piece. Empty, it names the deck
 * the image was built for and is padded with dots. HexOS Imager writes the
 * installer code over those same bytes as it flashes.
 *
 * Pure Node, no electron and no etcher-sdk, so the renderer, the sidecar and
 * the tests can all use it.
 */

import { promises as fs } from 'fs';

export const INSTALLER_SLOT_NAME = 'hexos-installer.slot';
export const INSTALLER_SLOT_LENGTH = 4096;

const EMPTY_HEADER = Buffer.from('HEXOS-INSTALLER-SLOT-V1\n', 'latin1');
const FILLED_HEADER = Buffer.from('HEXOS-INSTALLER-CODE-V1\n', 'latin1');
const DECK_PREFIX = 'deck=';
// A host name, with a port when the deck has one: the shape the image
// builder writes. Nothing in it can end the line or change the link.
const DECK_RE =
	/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?::[0-9]{1,5})?$/;
const MAX_DECK_LENGTH = 259;
const CODE_RE =
	/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

const SECTOR = 2048;
const FIRST_DESCRIPTOR = 16;
const MAX_DESCRIPTORS = 64;
const MAX_DIRECTORY_BYTES = 4 * 1024 * 1024;
const MAX_CONTINUATIONS = 8;
const MIN_RECORD_LENGTH = 34;
const FLAG_DIRECTORY = 0x02;
const FLAG_MULTI_EXTENT = 0x80;
const DOT = 0x2e;
const NEWLINE = 0x0a;

export interface InstallerSlot {
	/** Where the slot starts in the image file, in bytes. */
	offset: number;
	length: number;
	/** Host of the deck the image was built for, from the slot itself. */
	deck: string;
}

export type SlotContent =
	{ state: 'empty'; deck: string } | { state: 'filled' } | { state: 'invalid' };

export type SlotSearch =
	| { state: 'empty'; slot: InstallerSlot }
	/** The image already carries a code; it is flashed as an ordinary image. */
	| { state: 'filled' }
	| { state: 'none'; reason: string };

/** Returns up to `length` bytes from `offset`; fewer at the end of the file. */
export type ReadAt = (offset: number, length: number) => Promise<Buffer>;

export function isInstallerDeck(value: unknown): value is string {
	return typeof value === 'string' && DECK_RE.test(value);
}

/**
 * The decks a release build links to. The deck's name is read from the image,
 * and an image picked with "Flash from file" has had no signature checked, so
 * a release build writes a code and shows a link for these names only. Any
 * other image is flashed as an ordinary image.
 */
export const RELEASE_DECKS: readonly string[] = ['deck.hexos.com'];

/** Whether an image whose slot names `deck` is an installer image for this build. */
export function isDeckOffered(
	deck: unknown,
	mode: 'release' | 'development',
): deck is string {
	return (
		isInstallerDeck(deck) &&
		(mode === 'development' || RELEASE_DECKS.includes(deck.toLowerCase()))
	);
}

export function isInstallerCode(value: unknown): value is string {
	return typeof value === 'string' && CODE_RE.test(value);
}

/**
 * What 4096 bytes read from the slot hold. Only the exact empty layout counts
 * as empty: the header line, a valid deck line, then nothing but dots.
 */
export function describeSlotContent(bytes: Buffer): SlotContent {
	if (bytes.length !== INSTALLER_SLOT_LENGTH) {
		return { state: 'invalid' };
	}
	if (bytes.subarray(0, FILLED_HEADER.length).equals(FILLED_HEADER)) {
		return { state: 'filled' };
	}
	if (!bytes.subarray(0, EMPTY_HEADER.length).equals(EMPTY_HEADER)) {
		return { state: 'invalid' };
	}
	const lineStart = EMPTY_HEADER.length;
	const lineEnd = bytes.indexOf(NEWLINE, lineStart);
	if (
		lineEnd === -1 ||
		lineEnd - lineStart > DECK_PREFIX.length + MAX_DECK_LENGTH
	) {
		return { state: 'invalid' };
	}
	const line = bytes.toString('latin1', lineStart, lineEnd);
	const deck = line.slice(DECK_PREFIX.length);
	if (!line.startsWith(DECK_PREFIX) || !isInstallerDeck(deck)) {
		return { state: 'invalid' };
	}
	for (let index = lineEnd + 1; index < bytes.length; index++) {
		if (bytes[index] !== DOT) {
			return { state: 'invalid' };
		}
	}
	return { state: 'empty', deck };
}

/** The bytes a slot holds once it carries `code`. */
export function filledSlotContent(code: string): Buffer {
	if (!isInstallerCode(code)) {
		throw new Error('That is not an installer code.');
	}
	const content = Buffer.alloc(INSTALLER_SLOT_LENGTH);
	FILLED_HEADER.copy(content);
	content.write(`${code}\n`, FILLED_HEADER.length, 'latin1');
	return content;
}

const none = (reason: string): SlotSearch => ({ state: 'none', reason });

/** ISO9660 writes numbers in both byte orders; a real one agrees with itself. */
export function bothEndian32(bytes: Buffer, at: number): number | undefined {
	const value = bytes.readUInt32LE(at);
	return bytes.readUInt32BE(at + 4) === value ? value : undefined;
}

function* directoryRecords(directory: Buffer): Generator<Buffer> {
	let at = 0;
	while (at < directory.length) {
		const length = directory[at];
		if (length === 0) {
			// No record crosses a sector, so zeros run to the start of the next
			at = (Math.floor(at / SECTOR) + 1) * SECTOR;
			continue;
		}
		if (
			length < MIN_RECORD_LENGTH ||
			(at % SECTOR) + length > SECTOR ||
			at + length > directory.length
		) {
			return;
		}
		yield directory.subarray(at, at + length);
		at += length;
	}
}

/** The name Linux shows for a record, from its Rock Ridge NM entries. */
async function rockRidgeName(
	read: ReadAt,
	record: Buffer,
): Promise<string | undefined> {
	const identifierLength = record[32];
	let area = record.subarray(
		33 + identifierLength + (identifierLength % 2 === 0 ? 1 : 0),
	);
	const parts: Buffer[] = [];
	for (let hop = 0; hop <= MAX_CONTINUATIONS; hop++) {
		let further: { block: number; offset: number; length: number } | undefined;
		let at = 0;
		while (at + 4 <= area.length) {
			const signature = area.toString('latin1', at, at + 2);
			const length = area[at + 2];
			if (length < 4 || at + length > area.length || signature === 'ST') {
				break;
			}
			if (signature === 'NM' && length >= 5) {
				parts.push(area.subarray(at + 5, at + length));
			} else if (signature === 'CE' && length >= 28) {
				further = {
					block: area.readUInt32LE(at + 4),
					offset: area.readUInt32LE(at + 12),
					length: area.readUInt32LE(at + 20),
				};
			}
			at += length;
		}
		if (further === undefined) {
			break;
		}
		area = await read(
			further.block * SECTOR + further.offset,
			Math.min(further.length, SECTOR),
		);
	}
	return parts.length > 0 ? Buffer.concat(parts).toString('utf8') : undefined;
}

function iso9660Name(record: Buffer): string | undefined {
	const length = record[32];
	if (33 + length > record.length) {
		return undefined;
	}
	return record.toString('latin1', 33, 33 + length).replace(/;\d+$/, '');
}

/** The root directory's records, or why the image has none to read. */
export async function readRootDirectory(
	read: ReadAt,
): Promise<Buffer | { reason: string }> {
	let descriptor: Buffer | undefined;
	for (let index = 0; index < MAX_DESCRIPTORS; index++) {
		const candidate = await read((FIRST_DESCRIPTOR + index) * SECTOR, SECTOR);
		if (
			candidate.length < SECTOR ||
			candidate.toString('latin1', 1, 6) !== 'CD001'
		) {
			return { reason: 'the file is not an ISO9660 image' };
		}
		if (candidate[0] === 1) {
			descriptor = candidate;
			break;
		}
		if (candidate[0] === 255) {
			break;
		}
	}
	if (descriptor === undefined) {
		return { reason: 'the image has no primary volume descriptor' };
	}
	if (descriptor.readUInt16LE(128) !== SECTOR) {
		return { reason: 'the image does not use 2048-byte blocks' };
	}
	const root = descriptor.subarray(156, 190);
	const rootSector = bothEndian32(root, 2);
	const rootLength = bothEndian32(root, 10);
	if (
		rootSector === undefined ||
		rootLength === undefined ||
		rootLength === 0 ||
		rootLength > MAX_DIRECTORY_BYTES
	) {
		return { reason: 'the image has no readable root directory' };
	}
	const directory = await read(rootSector * SECTOR, rootLength);
	if (directory.length < rootLength) {
		return { reason: 'the image ends before its root directory does' };
	}
	return directory;
}

/** The records in a directory that name `name`. */
export async function recordsNamed(
	read: ReadAt,
	directory: Buffer,
	name: string,
): Promise<Buffer[]> {
	// The Rock Ridge name is the one Linux shows and the image build matches,
	// so it decides whenever a record has one: real images carry mangled
	// plain names. A record without one is matched by its plain name, in
	// either case. Either way the content check below is what makes it a slot.
	const matches: Buffer[] = [];
	for (const record of directoryRecords(directory)) {
		const shown = await rockRidgeName(read, record);
		if (
			shown !== undefined
				? shown === name
				: iso9660Name(record)?.toLowerCase() === name.toLowerCase()
		) {
			matches.push(record);
		}
	}
	return matches;
}

async function search(read: ReadAt): Promise<SlotSearch> {
	const directory = await readRootDirectory(read);
	if (!Buffer.isBuffer(directory)) {
		return none(directory.reason);
	}
	const matches = await recordsNamed(read, directory, INSTALLER_SLOT_NAME);
	if (matches.length !== 1) {
		return none(
			matches.length === 0
				? `the image has no ${INSTALLER_SLOT_NAME} in its root directory`
				: `the image has more than one ${INSTALLER_SLOT_NAME}`,
		);
	}
	const [slotRecord] = matches;
	const sector = bothEndian32(slotRecord, 2);
	const length = bothEndian32(slotRecord, 10);
	// eslint-disable-next-line no-bitwise
	const notPlain = slotRecord[25] & (FLAG_DIRECTORY | FLAG_MULTI_EXTENT);
	if (
		sector === undefined ||
		sector <= FIRST_DESCRIPTOR ||
		// extended attributes, interleaving, a directory or a file in pieces
		slotRecord[1] !== 0 ||
		slotRecord[26] !== 0 ||
		slotRecord[27] !== 0 ||
		notPlain !== 0
	) {
		return none(`${INSTALLER_SLOT_NAME} is not one plain file`);
	}
	if (length !== INSTALLER_SLOT_LENGTH) {
		return none(
			`${INSTALLER_SLOT_NAME} is not ${INSTALLER_SLOT_LENGTH} bytes long`,
		);
	}
	const offset = sector * SECTOR;
	const content = describeSlotContent(await read(offset, length));
	if (content.state === 'filled') {
		return { state: 'filled' };
	}
	if (content.state !== 'empty') {
		return none(`${INSTALLER_SLOT_NAME} does not hold the empty slot`);
	}
	return { state: 'empty', slot: { offset, length, deck: content.deck } };
}

async function readFromFile(path: string, read: (at: ReadAt) => Promise<any>) {
	const handle = await fs.open(path, 'r');
	try {
		return await read(async (offset, length) => {
			const buffer = Buffer.alloc(length);
			let total = 0;
			while (total < length) {
				const { bytesRead } = await handle.read(
					buffer,
					total,
					length - total,
					offset + total,
				);
				if (bytesRead === 0) {
					break;
				}
				total += bytesRead;
			}
			return buffer.subarray(0, total);
		});
	} finally {
		await handle.close();
	}
}

/**
 * Look for the installer code slot in an image, given its path or a function
 * that reads from it. Never throws: a file that is not an ISO, cannot be read
 * or is cut short simply has no usable slot.
 */
export async function findInstallerSlot(
	source: string | ReadAt,
): Promise<SlotSearch> {
	try {
		return typeof source === 'string'
			? await readFromFile(source, search)
			: await search(source);
	} catch {
		return none('the file could not be read as an ISO9660 image');
	}
}
