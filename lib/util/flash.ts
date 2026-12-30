/*
 * The write itself: build the source the request names and flash it to the
 * destinations with verification.
 *
 * Kept apart from child-writer.ts, which talks to the app over the sidecar's
 * socket, so that the tests and scripts/flash-to-file can run exactly this
 * path against a file.
 */

import type {
	OnFailFunction,
	OnProgressFunction,
} from 'etcher-sdk/build/multi-write';
import { decompressThenFlash } from 'etcher-sdk/build/multi-write';
import type { SourceDestination } from 'etcher-sdk/build/source-destination';
import { BlockDevice, File, Http } from 'etcher-sdk/build/source-destination';
import axios from 'axios';
import { omit } from 'lodash';
import { totalmem } from 'os';

import type { MenuPatch } from '../shared/hexos-installer-menu';
import { findMenuPatches } from '../shared/hexos-installer-menu';
import type { InstallerSlot, ReadAt } from '../shared/hexos-installer-slot';
import {
	INSTALLER_SLOT_LENGTH,
	filledSlotContent,
	findInstallerSlot,
	isDeckOffered,
	isInstallerCode,
} from '../shared/hexos-installer-slot';
import type { BuildMode } from '../shared/hexos-build-mode';
import { BUILD_MODE } from '../shared/hexos-build-mode';
import { isJson } from '../shared/utils';
import type { FlashError, WriteOptions, WriteResult } from './types/types';

type InstallerErrorCode =
	| 'EINSTALLERREQUEST'
	| 'EINSTALLERSOURCE'
	| 'EINSTALLERTARGETS'
	| 'EINSTALLERSLOT';

/**
 * The installer code could not be written, so nothing was. The message never
 * holds the code: it travels to the app's log.
 */
export class InstallerCodeError extends Error {
	constructor(
		public code: InstallerErrorCode,
		message: string,
	) {
		super(message);
		this.name = 'InstallerCodeError';
	}
}

type Read = File['read'];

/** Reads up to `length` bytes through `read`; fewer at the end of the file. */
function readAt(read: Read): ReadAt {
	return async (offset, length) => {
		const buffer = Buffer.alloc(length);
		let total = 0;
		while (total < length) {
			const { bytesRead } = await read(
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
	};
}

/** Lay `content`, which belongs at `offset`, over the bytes a read returned. */
function layOver(
	{ offset, content }: { offset: number; content: Buffer },
	buffer: Buffer,
	bufferOffset: number,
	bytesRead: number,
	sourceOffset: number,
) {
	const start = Math.max(sourceOffset, offset);
	const end = Math.min(sourceOffset + bytesRead, offset + content.length);
	if (start < end) {
		content.copy(
			buffer,
			bufferOffset + (start - sourceOffset),
			start - offset,
			end - offset,
		);
	}
}

/**
 * An image file flashed without an installer code. When it is the standard
 * HexOS image, its boot menus are read with the installer's network off (see
 * hexos-installer-menu.ts). Any other image is read as it is.
 *
 * As with InstallerSource below, the file on disk is never changed.
 */
export class ImageSource extends File {
	private patches: MenuPatch[] = [];

	protected async _open(): Promise<void> {
		await super._open();
		try {
			this.patches = await findMenuPatches(
				readAt((...args) => super.read(...args)),
			);
		} catch (error: any) {
			await super._close();
			// With the read's own code, the app would blame the target drive
			throw Object.assign(new Error(error.message), { code: 'EIMAGEREAD' });
		}
	}

	public async read(
		buffer: Buffer,
		bufferOffset: number,
		length: number,
		sourceOffset: number,
	) {
		const result = await super.read(buffer, bufferOffset, length, sourceOffset);
		for (const patch of this.patches) {
			layOver(patch, buffer, bufferOffset, result.bytesRead, sourceOffset);
		}
		return result;
	}
}

/**
 * An installer image read with the installer code in its slot.
 *
 * The file on disk is opened read-only and never changed, and no patched copy
 * is made: every read is answered from the file and the slot's bytes are laid
 * over the answer. etcher-sdk reads a file source only through `read`, on the
 * stream path and on the trimmed (sparse) path alike, and it verifies the
 * drive against the bytes it was given here.
 */
export class InstallerSource extends File {
	private readonly slot: InstallerSlot;
	private readonly content: Buffer;

	constructor(options: { path: string; slot: InstallerSlot; code: string }) {
		super({ path: options.path });
		this.slot = options.slot;
		this.content = filledSlotContent(options.code);
	}

	/**
	 * The slot was found when the image was selected. Find it again in the
	 * file as it is now, through the handle the flash reads from, and require
	 * the same empty slot in the same place.
	 */
	protected async _open(): Promise<void> {
		await super._open();
		const found = await findInstallerSlot(
			readAt((...args) => super.read(...args)),
		);
		if (
			found.state !== 'empty' ||
			found.slot.offset !== this.slot.offset ||
			found.slot.length !== this.slot.length ||
			found.slot.deck !== this.slot.deck
		) {
			await super._close();
			throw new InstallerCodeError(
				'EINSTALLERSLOT',
				'The installer image changed after it was selected, so nothing was written.',
			);
		}
	}

	/**
	 * A compressed or wrapped image would be unpacked from these reads, and
	 * the slot's bytes would land in the middle of the archive. Refuse it.
	 */
	public async getInnerSource(): Promise<SourceDestination> {
		let inner: SourceDestination | undefined;
		try {
			inner = await super.getInnerSource();
		} catch (error: any) {
			// A refusal of ours or a failed read is not an archive
			if (error instanceof InstallerCodeError || error?.syscall) {
				throw error;
			}
		}
		if (inner !== this) {
			throw new InstallerCodeError(
				'EINSTALLERSOURCE',
				'An installer code can only be written from a plain installer image, not a compressed one.',
			);
		}
		return this;
	}

	public async read(
		buffer: Buffer,
		bufferOffset: number,
		length: number,
		sourceOffset: number,
	) {
		const result = await super.read(buffer, bufferOffset, length, sourceOffset);
		layOver(
			{ offset: this.slot.offset, content: this.content },
			buffer,
			bufferOffset,
			result.bytesRead,
			sourceOffset,
		);
		return result;
	}
}

function installerSource(
	options: WriteOptions,
	destinationCount: number,
	mode: BuildMode,
): InstallerSource {
	const installer: any = options.installer;
	const slot = installer?.slot;
	if (
		installer === null ||
		typeof installer !== 'object' ||
		!isInstallerCode(installer.code) ||
		slot === null ||
		typeof slot !== 'object' ||
		!Number.isSafeInteger(slot.offset) ||
		slot.offset < 0 ||
		slot.length !== INSTALLER_SLOT_LENGTH ||
		!isDeckOffered(slot.deck, mode)
	) {
		throw new InstallerCodeError(
			'EINSTALLERREQUEST',
			'The request to write an installer code was not understood.',
		);
	}
	if (options.image.drive || options.SourceType !== File.name) {
		throw new InstallerCodeError(
			'EINSTALLERSOURCE',
			'An installer code can only be written from an installer image file.',
		);
	}
	if (destinationCount !== 1) {
		throw new InstallerCodeError(
			'EINSTALLERTARGETS',
			'An installer code can be written to one drive at a time.',
		);
	}
	return new InstallerSource({
		path: options.image.path,
		slot: { offset: slot.offset, length: slot.length, deck: slot.deck },
		code: installer.code,
	});
}

export function createSource(
	options: WriteOptions,
	destinationCount: number,
	mode: BuildMode = BUILD_MODE,
): SourceDestination {
	if (options.installer !== undefined) {
		return installerSource(options, destinationCount, mode);
	}
	const imagePath = options.image.path;
	if (options.image.drive) {
		return new BlockDevice({
			drive: options.image.drive,
			direct: !options.autoBlockmapping,
		});
	}
	if (options.SourceType === File.name) {
		return new ImageSource({
			path: imagePath,
		});
	}
	const decodedImagePath = decodeURIComponent(imagePath);
	if (isJson(decodedImagePath)) {
		const imagePathObject = JSON.parse(decodedImagePath);
		return new Http({
			url: imagePathObject.url,
			avoidRandomAccess: true,
			axiosInstance: axios.create(omit(imagePathObject, ['url'])),
			auth: options.image.auth,
		});
	}
	return new Http({
		url: imagePath,
		avoidRandomAccess: true,
		auth: options.image.auth,
	});
}

/**
 * @summary writes the source to the destinations and validates the writes
 * @param {SourceDestination} source - source
 * @param {SourceDestination[]} destinations - destinations
 * @param {Boolean} verify - whether to validate the writes or not
 * @param {Boolean} autoBlockmapping - whether to trim ext partitions before writing
 * @param {Function} onProgress - function to call on progress
 * @param {Function} onFail - function to call on fail
 * @returns {Promise<{ bytesWritten, devices, errors }>}
 */
async function writeAndValidate({
	source,
	destinations,
	verify,
	autoBlockmapping,
	decompressFirst,
	onProgress,
	onFail,
}: {
	source: SourceDestination;
	destinations: SourceDestination[];
	verify: boolean;
	autoBlockmapping: boolean;
	decompressFirst: boolean;
	onProgress: OnProgressFunction;
	onFail: OnFailFunction;
}): Promise<WriteResult> {
	const { sourceMetadata, failures, bytesWritten } = await decompressThenFlash({
		source,
		destinations,
		onFail,
		onProgress,
		verify,
		trim: autoBlockmapping,
		numBuffers: Math.min(
			2 + (destinations.length - 1) * 32,
			256,
			Math.floor(totalmem() / 1024 ** 2 / 8),
		),
		decompressFirst,
	});
	const result: WriteResult = {
		bytesWritten,
		devices: {
			failed: failures.size,
			successful: destinations.length - failures.size,
		},
		errors: [],
		sourceMetadata,
	};
	for (const [destination, error] of failures) {
		const err = error as FlashError;
		const drive = destination as BlockDevice;
		err.device = drive.device;
		err.description = drive.description;
		result.errors.push(err);
	}
	return result;
}

/**
 * Flash the image a write request names to the destinations, with the
 * installer code in its slot when the request carries one, and verify it.
 */
export async function flashImage({
	options,
	destinations,
	onProgress,
	onFail,
	mode = BUILD_MODE,
}: {
	options: WriteOptions;
	destinations: SourceDestination[];
	onProgress: OnProgressFunction;
	onFail: OnFailFunction;
	/** Never taken from a write request. Only a development script passes it. */
	mode?: BuildMode;
}): Promise<WriteResult> {
	const source = createSource(options, destinations.length, mode);
	try {
		return await writeAndValidate({
			source,
			destinations,
			verify: true,
			autoBlockmapping: options.autoBlockmapping,
			decompressFirst: options.decompressFirst,
			onProgress,
			onFail,
		});
	} catch (error) {
		await source.close().catch(() => undefined);
		throw error;
	}
}
