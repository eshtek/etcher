import { expect } from 'chai';
import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
	INSTALLER_SLOT_LENGTH,
	describeSlotContent,
	isDeckOffered,
	filledSlotContent,
	findInstallerSlot,
} from '../../lib/shared/hexos-installer-slot';
import type { IsoFile } from './iso9660-fixture';
import {
	SECTOR,
	SLOT_NAME,
	buildIso,
	directoryRecord,
	emptySlot,
	fillerFiles,
	filledSlot,
} from './iso9660-fixture';

const CODE = 'K7Q2-M9XD-4TPR';

const slotFile = (extra: Partial<IsoFile> = {}): IsoFile => ({
	name: SLOT_NAME,
	content: emptySlot(),
	...extra,
});

describe('Shared: HexOS installer slot', function () {
	let dir: string;

	const search = async (image: Buffer) => {
		const file = path.join(dir, `${randomBytes(6).toString('hex')}.iso`);
		await fs.writeFile(file, image);
		return findInstallerSlot(file);
	};

	before(async function () {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hexos-slot-'));
	});

	after(async function () {
		await fs.rm(dir, { recursive: true, force: true });
	});

	describe('slot content', function () {
		it('reads the deck from an empty slot', function () {
			expect(describeSlotContent(emptySlot('deck.hexos.com'))).to.deep.equal({
				state: 'empty',
				deck: 'deck.hexos.com',
			});
			expect(emptySlot()).to.have.length(4096);
			expect(INSTALLER_SLOT_LENGTH).to.equal(4096);
		});

		it('accepts the deck addresses the image builder writes', function () {
			for (const deck of [
				'local-deck.hexos.com',
				'192.168.1.10',
				'192.168.1.10:3000',
				'd',
				'D.Hexos.Test',
			]) {
				expect(describeSlotContent(emptySlot(deck))).to.deep.equal({
					state: 'empty',
					deck,
				});
			}
		});

		it('offers a release build its own deck only, and a development build any deck', function () {
			for (const deck of ['deck.hexos.com', 'Deck.HexOS.com']) {
				expect(isDeckOffered(deck, 'release'), deck).to.equal(true);
			}
			for (const deck of [
				'local-deck.hexos.com',
				'deck.hexos.com:8443',
				'deck.hexos.com.evil.example',
				'evil.example',
				'192.168.1.10',
				'deck.hexos.com/x',
				undefined,
			]) {
				expect(isDeckOffered(deck, 'release'), String(deck)).to.equal(false);
			}
			expect(
				isDeckOffered('local-deck.hexos.com:3000', 'development'),
			).to.equal(true);
			expect(isDeckOffered('deck.hexos.com/x', 'development')).to.equal(false);
		});

		it('refuses a deck line that is not a bare host', function () {
			for (const deck of [
				'',
				'deck hexos',
				'https://deck.hexos.com',
				'deck.hexos.com/',
				'deck.hexos.com/i',
				'deck.hexos.com.',
				'-deck.hexos.com',
				'deck.hexos.com:',
				'deck.hexos.com:999999',
				'user@deck.hexos.com',
				'deck.hexos.com?x',
				'deck.hexos.com#x',
				'déck.hexos.com',
				'd'.repeat(254),
			]) {
				expect(describeSlotContent(emptySlot(deck)).state, deck).to.equal(
					'invalid',
				);
			}
		});

		it('refuses anything else in an empty slot', function () {
			const good = emptySlot();
			const altered = (change: (bytes: Buffer) => void) => {
				const bytes = Buffer.from(good);
				change(bytes);
				return describeSlotContent(bytes).state;
			};
			expect(altered((bytes) => (bytes[4095] = 0))).to.equal('invalid');
			expect(altered((bytes) => (bytes[2000] = 0x0a))).to.equal('invalid');
			expect(altered((bytes) => (bytes[0] = 0x68))).to.equal('invalid');
			expect(altered((bytes) => bytes.write('DECK=', 24, 'latin1'))).to.equal(
				'invalid',
			);
			expect(altered((bytes) => bytes.fill(0x2e, 24))).to.equal('invalid');
			expect(describeSlotContent(good.subarray(0, 4095)).state).to.equal(
				'invalid',
			);
			expect(
				describeSlotContent(Buffer.concat([good, Buffer.from('.')])).state,
			).to.equal('invalid');
			expect(describeSlotContent(Buffer.alloc(4096)).state).to.equal('invalid');
			expect(describeSlotContent(Buffer.alloc(0)).state).to.equal('invalid');
		});

		it('writes a filled slot as the header, the code and zero bytes', function () {
			const filled = filledSlotContent(CODE);
			expect(filled).to.have.length(4096);
			expect(
				filled.equals(
					Buffer.concat([
						Buffer.from(`HEXOS-INSTALLER-CODE-V1\n${CODE}\n`, 'latin1'),
						Buffer.alloc(4096 - 24 - 14 - 1),
					]),
				),
			).to.equal(true);
			expect(filled.equals(filledSlot(CODE))).to.equal(true);
			expect(describeSlotContent(filled)).to.deep.equal({ state: 'filled' });
		});

		it('never builds a filled slot from something that is not a code', function () {
			for (const bad of [
				'',
				'K7Q2M9XD4TPR',
				'k7q2-m9xd-4tpr',
				'K7Q2-M9XD-4TPI',
				'K7Q2-M9XD-4TP',
				`${CODE}\nextra`,
				undefined,
				7,
			]) {
				expect(() => filledSlotContent(bad as any), String(bad)).to.throw(
					/not an installer code/,
				);
			}
		});
	});

	describe('finding the slot', function () {
		it('finds an empty slot among other files by its Rock Ridge name', async function () {
			const files = [...fillerFiles(5), slotFile(), ...fillerFiles(3)];
			const { image, offsets } = buildIso(files);
			expect(await search(image)).to.deep.equal({
				state: 'empty',
				slot: {
					offset: offsets.get(SLOT_NAME),
					length: 4096,
					deck: 'deck.hexos.com',
				},
			});
			expect(offsets.get(SLOT_NAME)! % SECTOR).to.equal(0);
		});

		it('matches the Rock Ridge name when the ISO9660 name is shortened', async function () {
			const { image, offsets } = buildIso([
				...fillerFiles(2),
				slotFile({ isoName: 'HEXOS_IN.SLO;1' }),
			]);
			const found = await search(image);
			expect(found.state).to.equal('empty');
			expect((found as any).slot.offset).to.equal(offsets.get(SLOT_NAME));
		});

		it('matches the ISO9660 name without Rock Ridge, in either case', async function () {
			for (const isoName of [
				'HEXOS-INSTALLER.SLOT;1',
				'hexos-installer.slot;1',
				'Hexos-Installer.Slot',
			]) {
				const { image, offsets } = buildIso(
					[...fillerFiles(2), slotFile({ isoName })],
					{ rockRidge: false },
				);
				const found = await search(image);
				expect(found.state, isoName).to.equal('empty');
				expect((found as any).slot.offset).to.equal(offsets.get(SLOT_NAME));
			}
		});

		it('lets the Rock Ridge name decide when a record has one', async function () {
			// The name Linux shows is the Rock Ridge one, matched exactly
			for (const record of [
				{ name: 'Hexos-Installer.SLOT', isoName: 'X.Y;1' },
				{ name: 'Hexos-Installer.slot' },
				{ name: 'other.bin', isoName: 'HEXOS-INSTALLER.SLOT;1' },
				{ name: 'hexos-installer.slot.bak', isoName: 'HEXOS-INSTALLER.SLOT;1' },
			]) {
				const other = buildIso([
					...fillerFiles(2),
					{ ...slotFile(), ...record },
				]);
				const missed = await search(other.image);
				expect(missed.state, JSON.stringify(record)).to.equal('none');
				expect((missed as any).reason).to.match(/has no hexos-installer.slot/);
			}
			// and a mangled plain name beside the right Rock Ridge name is fine
			const { image, offsets } = buildIso([
				{
					name: 'TrueNAS-SCALE.update',
					content: emptySlot(),
					isoName: 'TRUENAS_.UPD;1',
				},
				slotFile({ isoName: 'HEXOS_IN.SLO;1' }),
			]);
			const found = await search(image);
			expect(found.state).to.equal('empty');
			expect((found as any).slot.offset).to.equal(offsets.get(SLOT_NAME));
		});

		it('reads a Rock Ridge name kept in a continuation area', async function () {
			const { image, offsets, rootSector } = buildIso([
				...fillerFiles(3),
				slotFile({ isoName: 'HEXOS_IN.SLO;1', rockRidge: false }),
				{ name: 'spare.bin', content: Buffer.alloc(SECTOR) },
			]);
			// Give the slot's record a CE entry pointing at an NM entry elsewhere
			const moved = Buffer.from(image);
			const area = offsets.get('spare.bin')!;
			const name = Buffer.from(SLOT_NAME, 'utf8');
			Buffer.concat([
				Buffer.from('NM', 'latin1'),
				Buffer.from([5 + name.length, 1, 0]),
				name,
			]).copy(moved, area + 100);
			const entry = Buffer.alloc(28);
			entry.write('CE', 0, 'latin1');
			entry[2] = 28;
			entry[3] = 1;
			entry.writeUInt32LE(area / SECTOR, 4);
			entry.writeUInt32BE(area / SECTOR, 8);
			entry.writeUInt32LE(100, 12);
			entry.writeUInt32BE(100, 16);
			entry.writeUInt32LE(5 + name.length, 20);
			entry.writeUInt32BE(5 + name.length, 24);
			const directory = moved.subarray(rootSector * SECTOR);
			let at = 0;
			while (
				directory.toString('latin1', at + 33, at + 47) !== 'HEXOS_IN.SLO;1'
			) {
				at += directory[at];
			}
			const grown = directoryRecord({
				identifier: Buffer.from('HEXOS_IN.SLO;1', 'latin1'),
				sector: offsets.get(SLOT_NAME)! / SECTOR,
				length: 4096,
				flags: 0,
				systemUse: entry,
			});
			const rest = Buffer.from(
				directory.subarray(
					at + directory[at],
					SECTOR - grown.length + directory[at],
				),
			);
			grown.copy(directory, at);
			rest.copy(directory, at + grown.length);
			expect((await search(image)).state).to.equal('none');
			const found = await search(moved);
			expect(found.state).to.equal('empty');
			expect((found as any).slot.offset).to.equal(offsets.get(SLOT_NAME));
		});

		it('follows the root directory into further sectors', async function () {
			const { image, offsets, rootSectors } = buildIso([
				...fillerFiles(70),
				slotFile(),
			]);
			expect(rootSectors).to.be.greaterThan(2);
			const found = await search(image);
			expect(found.state).to.equal('empty');
			expect((found as any).slot.offset).to.equal(offsets.get(SLOT_NAME));
		});

		it('accepts a read function in place of a path', async function () {
			const { image, offsets } = buildIso([slotFile()]);
			const found = await findInstallerSlot(async (offset, length) =>
				image.subarray(offset, offset + length),
			);
			expect(found.state).to.equal('empty');
			expect((found as any).slot.offset).to.equal(offsets.get(SLOT_NAME));
		});

		it('reports a filled slot as already carrying a code', async function () {
			const { image } = buildIso([
				...fillerFiles(2),
				slotFile({ content: filledSlot(CODE) }),
			]);
			expect(await search(image)).to.deep.equal({ state: 'filled' });
		});

		it('finds no usable slot when the file is not exactly 4096 bytes', async function () {
			for (const length of [4095, 4097, 2048, 8192]) {
				const content = Buffer.alloc(length, '.');
				emptySlot().copy(content, 0, 0, Math.min(length, 4096));
				const { image } = buildIso([...fillerFiles(2), slotFile({ content })]);
				const wrong = await search(image);
				expect(wrong.state, String(length)).to.equal('none');
				expect((wrong as any).reason).to.match(/is not 4096 bytes long/);
			}
			// 4096 bytes on the disc, but the record says one fewer
			const short = buildIso([slotFile({ recordedLength: 4095 })]);
			const found = await search(short.image);
			expect(found.state).to.equal('none');
			expect((found as any).reason).to.match(/is not 4096 bytes long/);
		});

		it('finds no usable slot when its content is not the empty slot', async function () {
			const badPadding = emptySlot();
			badPadding[4000] = 0x20;
			for (const content of [
				badPadding,
				Buffer.alloc(4096),
				emptySlot('deck.hexos.com/evil'),
				randomBytes(4096),
			]) {
				const { image } = buildIso([slotFile({ content })]);
				expect((await search(image)).state).to.equal('none');
			}
		});

		it('finds no slot in an image without one', async function () {
			const { image } = buildIso([
				...fillerFiles(4),
				{ name: 'hexos-installer.slots', content: emptySlot() },
				{ name: 'xhexos-installer.slot', content: emptySlot() },
			]);
			expect((await search(image)).state).to.equal('none');
		});

		it('ignores a directory or a multi-extent file of that name', async function () {
			for (const flags of [0x02, 0x80]) {
				const { image } = buildIso([slotFile({ flags })]);
				expect((await search(image)).state).to.equal('none');
			}
		});

		it('finds no usable slot when two records carry the name', async function () {
			const { image } = buildIso([slotFile(), slotFile()]);
			expect((await search(image)).state).to.equal('none');
		});

		it('finds nothing in a file that is not an ISO, and does not throw', async function () {
			for (const bytes of [
				Buffer.alloc(0),
				Buffer.from('not an image'),
				randomBytes(40 * SECTOR),
				Buffer.alloc(40 * SECTOR),
				Buffer.concat([Buffer.from('PK\u0003\u0004'), randomBytes(70000)]),
			]) {
				expect((await search(bytes)).state).to.equal('none');
			}
			expect(
				(await findInstallerSlot(path.join(dir, 'missing.iso'))).state,
			).to.equal('none');
			expect((await findInstallerSlot(dir)).state).to.equal('none');
			expect(
				(
					await findInstallerSlot(async () => {
						throw new Error('unreadable');
					})
				).state,
			).to.equal('none');
		});

		it('finds nothing in a truncated image, and does not throw', async function () {
			const { image, offsets, rootSector } = buildIso([
				...fillerFiles(70),
				slotFile(),
			]);
			const slotOffset = offsets.get(SLOT_NAME)!;
			for (const length of [
				16 * SECTOR + 100,
				17 * SECTOR,
				rootSector * SECTOR + 500,
				(rootSector + 1) * SECTOR,
				slotOffset,
				slotOffset + 4095,
			]) {
				expect(
					(await search(image.subarray(0, length))).state,
					String(length),
				).to.equal('none');
			}
			expect((await search(image)).state).to.equal('empty');
		});

		it('finds nothing when the directory points outside the image', async function () {
			const { image, rootSector } = buildIso([slotFile()]);
			const moved = Buffer.from(image);
			// The slot is the third record: `.` and `..` are 34 bytes each
			const record = rootSector * SECTOR + 68;
			moved.writeUInt32LE(0x7fffffff, record + 2);
			moved.writeUInt32BE(0x7fffffff, record + 6);
			expect((await search(moved)).state).to.equal('none');

			const hugeRoot = Buffer.from(image);
			hugeRoot.writeUInt32LE(0x7fffffff, 16 * SECTOR + 156 + 10);
			hugeRoot.writeUInt32BE(0x7fffffff, 16 * SECTOR + 156 + 14);
			expect((await search(hugeRoot)).state).to.equal('none');

			const badBlocks = Buffer.from(image);
			badBlocks.writeUInt16LE(512, 16 * SECTOR + 128);
			expect((await search(badBlocks)).state).to.equal('none');
		});
	});

	describe('a real installer image', function () {
		const real = process.env.HEXOS_TEST_INSTALLER_ISO;

		it('has an empty slot inside the file', async function () {
			if (!real) {
				this.skip();
			}
			const found = await findInstallerSlot(real!);
			expect(found.state).to.equal('empty');
			const { slot } = found as any;
			expect(slot.length).to.equal(4096);
			expect(slot.offset % SECTOR).to.equal(0);
			// the image build writes where it put the slot beside the image
			const recorded = await fs
				.readFile(`${real}.slot.json`, 'utf8')
				.then(JSON.parse, () => undefined);
			if (recorded !== undefined) {
				expect(slot.offset).to.equal(recorded.offset);
				expect(slot.length).to.equal(recorded.length);
			}
			expect(slot.offset + slot.length).to.be.at.most(
				(await fs.stat(real!)).size,
			);
			const handle = await fs.open(real!, 'r');
			try {
				const bytes = Buffer.alloc(4096);
				await handle.read(bytes, 0, 4096, slot.offset);
				expect(describeSlotContent(bytes)).to.deep.equal({
					state: 'empty',
					deck: slot.deck,
				});
			} finally {
				await handle.close();
			}
		});
	});
});
