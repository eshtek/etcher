/*
 * Builds small ISO9660 images in memory for the installer slot tests: a
 * primary volume descriptor at sector 16 and a root directory whose records
 * may carry Rock Ridge names.
 */

export const SECTOR = 2048;
export const SLOT_NAME = 'hexos-installer.slot';
export const SLOT_LENGTH = 4096;
export const EMPTY_HEADER = 'HEXOS-INSTALLER-SLOT-V1\n';
export const FILLED_HEADER = 'HEXOS-INSTALLER-CODE-V1\n';

export interface IsoFile {
	name: string;
	content: Buffer;
	/** ISO9660 identifier; the upper-cased name plus `;1` when left out. */
	isoName?: string;
	/** Overrides the image-wide Rock Ridge setting for this record. */
	rockRidge?: boolean;
	/** File flags byte: 0x02 is a directory, 0x80 a multi-extent file. */
	flags?: number;
	/** Length written in the record, when it should differ from the content. */
	recordedLength?: number;
	/** First sector of the content, when it must sit at a known place. */
	atSector?: number;
}

export interface BuiltIso {
	image: Buffer;
	/** Byte offset of each file's content, by name. */
	offsets: Map<string, number>;
	rootSector: number;
	rootSectors: number;
}

function bothEndian32(value: number): Buffer {
	const field = Buffer.alloc(8);
	field.writeUInt32LE(value, 0);
	field.writeUInt32BE(value, 4);
	return field;
}

function bothEndian16(value: number): Buffer {
	const field = Buffer.alloc(4);
	field.writeUInt16LE(value, 0);
	field.writeUInt16BE(value, 2);
	return field;
}

function rockRidgeEntries(name: string): Buffer {
	// A PX entry first, so a reader has to walk past it to reach NM
	const px = Buffer.alloc(36);
	px.write('PX', 0, 'latin1');
	px[2] = 36;
	px[3] = 1;
	const nm = Buffer.concat([
		Buffer.from('NM', 'latin1'),
		Buffer.from([5 + Buffer.byteLength(name), 1, 0]),
		Buffer.from(name, 'utf8'),
	]);
	return Buffer.concat([px, nm]);
}

export function directoryRecord(options: {
	identifier: Buffer;
	sector: number;
	length: number;
	flags: number;
	systemUse?: Buffer;
}): Buffer {
	const { identifier } = options;
	const padding = identifier.length % 2 === 0 ? 1 : 0;
	const systemUse = options.systemUse ?? Buffer.alloc(0);
	let size = 33 + identifier.length + padding + systemUse.length;
	size += size % 2;
	const record = Buffer.alloc(size);
	record[0] = size;
	bothEndian32(options.sector).copy(record, 2);
	bothEndian32(options.length).copy(record, 10);
	record[25] = options.flags;
	bothEndian16(1).copy(record, 28);
	record[32] = identifier.length;
	identifier.copy(record, 33);
	systemUse.copy(record, 33 + identifier.length + padding);
	return record;
}

export function emptySlot(deck = 'deck.hexos.com'): Buffer {
	const lines = Buffer.from(`${EMPTY_HEADER}deck=${deck}\n`, 'latin1');
	return Buffer.concat([lines, Buffer.alloc(SLOT_LENGTH - lines.length, '.')]);
}

export function filledSlot(code: string): Buffer {
	const lines = Buffer.from(`${FILLED_HEADER}${code}\n`, 'latin1');
	return Buffer.concat([lines, Buffer.alloc(SLOT_LENGTH - lines.length)]);
}

export function buildIso(
	files: IsoFile[],
	options: { rockRidge?: boolean; totalSectors?: number } = {},
): BuiltIso {
	const rockRidge = options.rockRidge ?? true;
	const rootSector = 18;

	// Records never cross a sector: one that does not fit starts the next
	const layout = (sectorOf: number[], rootLength: number) => {
		const records = [
			directoryRecord({
				identifier: Buffer.from([0]),
				sector: rootSector,
				length: rootLength,
				flags: 0x02,
			}),
			directoryRecord({
				identifier: Buffer.from([1]),
				sector: rootSector,
				length: rootLength,
				flags: 0x02,
			}),
			...files.map((file, index) =>
				directoryRecord({
					identifier: Buffer.from(
						file.isoName ?? `${file.name.toUpperCase()};1`,
						'latin1',
					),
					sector: sectorOf[index],
					length: file.recordedLength ?? file.content.length,
					flags: file.flags ?? 0,
					systemUse:
						(file.rockRidge ?? rockRidge)
							? rockRidgeEntries(file.name)
							: undefined,
				}),
			),
		];
		const sectors: Buffer[] = [];
		let current = Buffer.alloc(0);
		for (const record of records) {
			if (current.length + record.length > SECTOR) {
				sectors.push(current);
				current = Buffer.alloc(0);
			}
			current = Buffer.concat([current, record]);
		}
		sectors.push(current);
		return Buffer.concat(
			sectors.map((sector) =>
				Buffer.concat([sector, Buffer.alloc(SECTOR - sector.length)]),
			),
		);
	};

	const rootSectors =
		layout(
			files.map(() => 0),
			0,
		).length / SECTOR;
	const contentSectors: number[] = [];
	let next = rootSector + rootSectors;
	for (const file of files) {
		const sector = file.atSector ?? next;
		if (sector < next) {
			throw new Error(`${file.name} cannot start at sector ${sector}`);
		}
		contentSectors.push(sector);
		next = sector + Math.max(1, Math.ceil(file.content.length / SECTOR));
	}
	const totalSectors = options.totalSectors ?? next;
	const image = Buffer.alloc(totalSectors * SECTOR);

	const descriptor = image.subarray(16 * SECTOR, 17 * SECTOR);
	descriptor[0] = 1;
	descriptor.write('CD001', 1, 'latin1');
	descriptor[6] = 1;
	bothEndian32(totalSectors).copy(descriptor, 80);
	bothEndian16(SECTOR).copy(descriptor, 128);
	const root = layout(contentSectors, rootSectors * SECTOR);
	root.copy(descriptor, 156, 0, 34);
	const terminator = image.subarray(17 * SECTOR, 18 * SECTOR);
	terminator[0] = 255;
	terminator.write('CD001', 1, 'latin1');
	terminator[6] = 1;

	root.copy(image, rootSector * SECTOR);
	const offsets = new Map<string, number>();
	files.forEach((file, index) => {
		const offset = contentSectors[index] * SECTOR;
		file.content.copy(image, offset);
		offsets.set(file.name, offset);
	});
	return { image, offsets, rootSector, rootSectors };
}

/** A handful of ordinary files to sit around the slot in a root directory. */
export function fillerFiles(count: number): IsoFile[] {
	return Array.from({ length: count }, (_unused, index) => ({
		name: `file-${String(index).padStart(3, '0')}.bin`,
		content: Buffer.alloc(1500 + index, index + 1),
	}));
}
