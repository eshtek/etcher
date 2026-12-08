import { expect } from 'chai';
import { createHash, randomBytes } from 'crypto';
import { createReadStream, promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { inspect } from 'util';
import { crc32 } from 'zlib';
import { File } from 'etcher-sdk/build/source-destination';

import type { InstallerSlot } from '../../lib/shared/hexos-installer-slot';
import {
	describeSlotContent,
	filledSlotContent,
	findInstallerSlot,
} from '../../lib/shared/hexos-installer-slot';
import { InstallerCodeError, flashImage } from '../../lib/util/flash';
import {
	SECTOR,
	SLOT_NAME,
	buildIso,
	emptySlot,
	fillerFiles,
	filledSlot,
} from '../shared/iso9660-fixture';

const CODE = 'K7Q2-M9XD-4TPR';
const OTHER_CODE = '0123-4567-89AB';
const MIB = 1024 * 1024;

async function sha256(file: string): Promise<string> {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(file)) {
		hash.update(chunk);
	}
	return hash.digest('hex');
}

async function failureOf(promise: Promise<unknown>): Promise<any> {
	try {
		await promise;
	} catch (error: any) {
		return error;
	}
	throw new Error('Expected a rejection');
}

/**
 * A zip whose one stored member is `image` from the end of the local header
 * on, so every byte of the image past that header keeps its place in the file.
 */
function zipAround(image: Buffer, name: string): Buffer {
	const header = Buffer.alloc(30 + name.length);
	const member = image.subarray(header.length);
	const crc = crc32(member);
	header.writeUInt32LE(0x04034b50, 0);
	header.writeUInt16LE(20, 4);
	header.writeUInt32LE(crc, 14);
	header.writeUInt32LE(member.length, 18);
	header.writeUInt32LE(member.length, 22);
	header.writeUInt16LE(name.length, 26);
	header.write(name, 30, 'latin1');
	const central = Buffer.alloc(46 + name.length);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt16LE(20, 4);
	central.writeUInt16LE(20, 6);
	central.writeUInt32LE(crc, 16);
	central.writeUInt32LE(member.length, 20);
	central.writeUInt32LE(member.length, 24);
	central.writeUInt16LE(name.length, 28);
	central.write(name, 46, 'latin1');
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(1, 8);
	end.writeUInt16LE(1, 10);
	end.writeUInt32LE(central.length, 12);
	end.writeUInt32LE(image.length, 16);
	return Buffer.concat([header, member, central, end]);
}

/** Writes the image as the file has it, undoing whatever the source overlaid. */
class UnpatchedDestination extends File {
	private slotOffset: number;
	private original: Buffer;

	constructor(target: string, slotOffset: number, original: Buffer) {
		super({ path: target, write: true });
		this.slotOffset = slotOffset;
		this.original = original;
	}

	public async write(
		buffer: Buffer,
		bufferOffset: number,
		length: number,
		fileOffset: number,
	) {
		const start = Math.max(fileOffset, this.slotOffset);
		const end = Math.min(
			fileOffset + length,
			this.slotOffset + this.original.length,
		);
		if (start < end) {
			this.original.copy(
				buffer,
				bufferOffset + (start - fileOffset),
				start - this.slotOffset,
				end - this.slotOffset,
			);
		}
		return super.write(buffer, bufferOffset, length, fileOffset);
	}
}

describe('Sidecar: installer code flash', function () {
	this.timeout(120000);

	// The slot straddles the 1 MiB boundary the SDK reads in chunks of
	const slotSector = MIB / SECTOR - 1;
	const built = buildIso([
		...fillerFiles(12),
		{ name: SLOT_NAME, content: emptySlot(), atSector: slotSector },
		{ name: 'live.squashfs', content: randomBytes(2 * MIB + 1234) },
	]);
	const image = built.image;
	const slotOffset = built.offsets.get(SLOT_NAME)!;

	let dir: string;
	let source: string;
	let out: string;
	let slot: InstallerSlot;
	let sourceHash: string;

	const request = (
		extra: object = {},
		installer: object | undefined = { slot, code: CODE },
	) =>
		({
			image: { path: source },
			destinations: [],
			SourceType: 'File',
			autoBlockmapping: true,
			decompressFirst: true,
			installer,
			...extra,
		}) as any;

	const flash = async (
		options: any,
		destinations: File[] = [new File({ path: out, write: true })],
	) => {
		const phases = new Set<string>();
		const failures: Error[] = [];
		const result = await flashImage({
			options,
			destinations,
			onProgress: (progress) =>
				phases.add(`${progress.type}${progress.sparse ? ':sparse' : ''}`),
			onFail: (_destination, error) => failures.push(error),
		});
		return { result, phases: [...phases], failures };
	};

	const exists = (file: string) =>
		fs.stat(file).then(
			() => true,
			() => false,
		);

	before(function () {
		expect(slotOffset).to.equal(slotSector * SECTOR);
		expect(slotOffset).to.be.below(MIB);
		expect(slotOffset + 4096).to.be.above(MIB);
	});

	beforeEach(async function () {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hexos-flash-'));
		source = path.join(dir, 'installer.iso');
		out = path.join(dir, 'out.img');
		await fs.writeFile(source, image);
		sourceHash = await sha256(source);
		const found = await findInstallerSlot(source);
		expect(found.state).to.equal('empty');
		slot = (found as any).slot;
		expect(slot.offset).to.equal(slotOffset);
	});

	afterEach(async function () {
		await fs.rm(dir, { recursive: true, force: true });
	});

	for (const trim of [true, false]) {
		const label = trim ? 'trimmed (sparse)' : 'plain stream';

		it(`writes the code into the slot and nothing else, ${label}`, async function () {
			const { result, phases, failures } = await flash(
				request({ autoBlockmapping: trim }),
			);
			expect(failures).to.deep.equal([]);
			expect(result.errors).to.deep.equal([]);
			expect(result.devices).to.deep.equal({ failed: 0, successful: 1 });
			expect(phases).to.deep.equal(
				trim
					? ['flashing:sparse', 'verifying:sparse']
					: ['flashing', 'verifying'],
			);

			const written = await fs.readFile(out);
			expect(written.length).to.equal(image.length);
			const expectedSlot = filledSlotContent(CODE);
			expect(
				written.subarray(slotOffset, slotOffset + 4096).equals(expectedSlot),
			).to.equal(true);
			expect(
				written.subarray(0, slotOffset).equals(image.subarray(0, slotOffset)),
			).to.equal(true);
			expect(
				written
					.subarray(slotOffset + 4096)
					.equals(image.subarray(slotOffset + 4096)),
			).to.equal(true);
			const differing: number[] = [];
			for (let index = 0; index < image.length; index++) {
				if (written[index] !== image[index]) {
					differing.push(index);
				}
			}
			expect(differing.length).to.be.greaterThan(0);
			expect(differing[0]).to.be.at.least(slotOffset);
			expect(differing[differing.length - 1]).to.be.below(slotOffset + 4096);
			expect(await findInstallerSlot(out)).to.deep.equal({ state: 'filled' });

			// the file that was downloaded is as it was, and nothing else was made
			expect(await sha256(source)).to.equal(sourceHash);
			expect((await fs.readFile(source)).equals(image)).to.equal(true);
			expect((await fs.readdir(dir)).sort()).to.deep.equal([
				'installer.iso',
				'out.img',
			]);
		});
	}

	it('verifies the drive against the bytes it emitted, not the file', async function () {
		const { result, failures } = await flash(request(), [
			new UnpatchedDestination(out, slotOffset, emptySlot()),
		]);
		expect(result.devices).to.deep.equal({ failed: 1, successful: 0 });
		expect(failures).to.have.length(1);
		expect((failures[0] as any).code).to.equal('EVALIDATION');
		// what reached the destination was the plain image
		expect((await fs.readFile(out)).equals(image)).to.equal(true);
	});

	it('flashes an image as it is when no code is asked for', async function () {
		for (const trim of [true, false]) {
			const { result } = await flash(
				request({ autoBlockmapping: trim, installer: undefined }),
			);
			expect(result.errors).to.deep.equal([]);
			expect((await fs.readFile(out)).equals(image)).to.equal(true);
			await fs.rm(out);
		}
	});

	it('refuses when the slot changed between selection and flash', async function () {
		const changes: Array<[string, (bytes: Buffer) => void]> = [
			[
				'a padding byte',
				(bytes) => {
					bytes[slotOffset + 3000] = 0x20;
				},
			],
			[
				'a code already written',
				(bytes) => {
					filledSlot(OTHER_CODE).copy(bytes, slotOffset);
				},
			],
			[
				'another deck',
				(bytes) => {
					emptySlot('evil.example').copy(bytes, slotOffset);
				},
			],
			[
				'not an image any more',
				(bytes) => {
					bytes.fill(0, 16 * SECTOR, 17 * SECTOR);
				},
			],
		];
		for (const [label, change] of changes) {
			const altered = Buffer.from(image);
			change(altered);
			await fs.writeFile(source, altered);
			const error = await failureOf(flash(request()));
			expect(error, label).to.be.instanceOf(InstallerCodeError);
			expect(error.code, label).to.equal('EINSTALLERSLOT');
			expect(await exists(out), label).to.equal(false);
			expect((await fs.readFile(source)).equals(altered)).to.equal(true);
		}
	});

	it('refuses a slot that is not where the image has it', async function () {
		for (const wrong of [
			{ ...slot, offset: slot.offset + SECTOR },
			{ ...slot, offset: slot.offset - SECTOR },
			{ ...slot, offset: 0 },
		]) {
			const error = await failureOf(
				flash(request({}, { slot: wrong, code: CODE })),
			);
			expect(error.code).to.equal('EINSTALLERSLOT');
			expect(await exists(out)).to.equal(false);
		}
	});

	it('refuses an archive that also reads as an installer image', async function () {
		// The first 32 KiB of an ISO are free, so a zip can keep one stored
		// member whose bytes are the rest of the image. etcher-sdk would unpack
		// the member, and the slot's bytes would land inside the archive.
		const polyglot = zipAround(image, 'inner.img');
		await fs.writeFile(source, polyglot);
		expect(await findInstallerSlot(source)).to.deep.equal({
			state: 'empty',
			slot,
		});
		const plain = new File({ path: source });
		const unpacked = await plain.getInnerSource();
		expect(unpacked).to.not.equal(plain);
		await unpacked.close();
		await plain.close();

		const error = await failureOf(flash(request()));
		expect(error).to.be.instanceOf(InstallerCodeError);
		expect(error.code).to.equal('EINSTALLERSOURCE');
		expect(await exists(out)).to.equal(false);
		expect((await fs.readFile(source)).equals(polyglot)).to.equal(true);
	});

	it('patches only bytes that are flashed as they are', async function () {
		// Whatever etcher-sdk makes of a disguised image, the outcome is one of
		// two: it is refused, or the file is flashed raw with the code in the slot
		const cases: Array<[string, Buffer]> = [
			['installer.iso', Buffer.from([0x1f, 0x8b, 0x08, 0x00])],
			['installer.iso', Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])],
			['installer.iso', Buffer.from('BZh91AY&SY', 'latin1')],
			['installer.dmg', Buffer.alloc(0)],
			['installer.iso.gz', Buffer.alloc(0)],
			['installer.zip', Buffer.alloc(0)],
		];
		for (const [name, magic] of cases) {
			const disguised = Buffer.from(image);
			magic.copy(disguised, 0);
			const file = path.join(dir, name);
			await fs.writeFile(file, disguised);
			const label = `${name} ${magic.toString('hex')}`;
			let error: any;
			try {
				await flash(request({ image: { path: file } }));
			} catch (caught) {
				error = caught;
			}
			if (error !== undefined) {
				expect(error.code, label).to.equal('EINSTALLERSOURCE');
				expect(await exists(out), label).to.equal(false);
			} else {
				const expected = Buffer.from(disguised);
				filledSlotContent(CODE).copy(expected, slotOffset);
				expect((await fs.readFile(out)).equals(expected), label).to.equal(true);
				await fs.rm(out);
			}
			expect((await fs.readFile(file)).equals(disguised), label).to.equal(true);
		}
	});

	it('refuses a source that is not an image file', async function () {
		for (const extra of [
			{ SourceType: 'Http', image: { path: 'https://example.com/a.iso' } },
			{ SourceType: 'BlockDevice' },
			{ image: { path: source, drive: { device: '/dev/null' } } },
		]) {
			const error = await failureOf(flash(request(extra)));
			expect(error.code).to.equal('EINSTALLERSOURCE');
			expect(await exists(out)).to.equal(false);
		}
	});

	it('refuses a second target when a code will be written', async function () {
		const second = path.join(dir, 'second.img');
		const error = await failureOf(
			flash(request(), [
				new File({ path: out, write: true }),
				new File({ path: second, write: true }),
			]),
		);
		expect(error).to.be.instanceOf(InstallerCodeError);
		expect(error.code).to.equal('EINSTALLERTARGETS');
		expect(await exists(out)).to.equal(false);
		expect(await exists(second)).to.equal(false);
		expect((await failureOf(flash(request(), []))).code).to.equal(
			'EINSTALLERTARGETS',
		);
	});

	it('refuses a request that is not a slot and a code', async function () {
		for (const installer of [
			{ slot, code: 'K7Q2M9XD4TPR' },
			{ slot, code: 'k7q2-m9xd-4tpr' },
			{ slot, code: `${CODE}\n` },
			{ slot },
			{ code: CODE },
			{ slot: { ...slot, length: 4095 }, code: CODE },
			{ slot: { ...slot, length: 8192 }, code: CODE },
			{ slot: { ...slot, offset: -4096 }, code: CODE },
			{ slot: { ...slot, offset: 1.5 }, code: CODE },
			{ slot: { ...slot, offset: '1046528' }, code: CODE },
			{ slot: { ...slot, deck: 'deck.hexos.com/x' }, code: CODE },
			// A release build links to its own deck only
			{ slot: { ...slot, deck: 'evil.example' }, code: CODE },
			{ slot: { ...slot, deck: 'deck.hexos.com:8443' }, code: CODE },
			{ slot: { ...slot, deck: 'deck.hexos.com.evil.example' }, code: CODE },
			null,
			'code',
		]) {
			const error = await failureOf(flash(request({}, installer as any)));
			expect(error.code, inspect(installer)).to.equal('EINSTALLERREQUEST');
			expect(await exists(out)).to.equal(false);
		}
	});

	it('never puts the code in an error, a progress event or the console', async function () {
		const seen: string[] = [];
		const original = {
			log: console.log,
			warn: console.warn,
			error: console.error,
		};
		for (const level of ['log', 'warn', 'error'] as const) {
			console[level] = (...args: any[]) => {
				seen.push(inspect(args, { depth: null }));
			};
		}
		try {
			await flashImage({
				options: request(),
				destinations: [new File({ path: out, write: true })],
				onProgress: (progress) => seen.push(inspect(progress, { depth: null })),
				onFail: (_destination, error) => seen.push(inspect(error)),
			});
			const attempts = [
				() => flash(request({}, { slot: { ...slot, offset: 0 }, code: CODE })),
				() => flash(request({ SourceType: 'Http' })),
				() => flash(request(), []),
				() => flash(request({}, { slot: { ...slot, length: 1 }, code: CODE })),
				() =>
					flash(request(), [
						new UnpatchedDestination(
							path.join(dir, 'bad.img'),
							slotOffset,
							emptySlot(),
						),
					]).then(({ result, failures }) => {
						throw Object.assign(new Error('failed'), { result, failures });
					}),
			];
			for (const attempt of attempts) {
				const error = await failureOf(attempt());
				seen.push(inspect(error, { depth: null }), String(error.stack));
				seen.push(JSON.stringify(error, Object.getOwnPropertyNames(error)));
			}
		} finally {
			Object.assign(console, original);
		}
		expect(seen.length).to.be.greaterThan(10);
		for (const text of seen) {
			expect(text).to.not.include(CODE);
			expect(text).to.not.include(CODE.replace(/-/g, ''));
		}
	});

	describe('a real installer image', function () {
		const real = process.env.HEXOS_TEST_INSTALLER_ISO;
		// The same image with K7Q2-M9XD-4TPR written by the image build's own tool
		const reference = process.env.HEXOS_TEST_FILLED_ISO;

		for (const trim of [true, false]) {
			it(`is flashed with a code in its slot and no other change, ${
				trim ? 'trimmed (sparse)' : 'plain stream'
			}`, async function () {
				if (!real) {
					this.skip();
				}
				this.timeout(30 * 60 * 1000);
				await compareWithReal(trim);
			});
		}

		async function compareWithReal(trim: boolean) {
			const before = await sha256(real!);
			const found = await findInstallerSlot(real!);
			expect(found.state).to.equal('empty');
			const realSlot = (found as any).slot as InstallerSlot;
			const { result, phases } = await flash(
				request(
					{ image: { path: real }, autoBlockmapping: trim },
					{ slot: realSlot, code: CODE },
				),
			);
			expect(result.errors).to.deep.equal([]);
			expect(result.devices).to.deep.equal({ failed: 0, successful: 1 });
			expect(phases.some((phase) => phase.startsWith('verifying'))).to.equal(
				true,
			);
			expect(await sha256(real!)).to.equal(before);
			if (reference) {
				expect(await sha256(out)).to.equal(await sha256(reference));
			}

			const size = (await fs.stat(real!)).size;
			expect((await fs.stat(out)).size).to.equal(size);
			const [original, written] = await Promise.all([
				fs.open(real!, 'r'),
				fs.open(out, 'r'),
			]);
			try {
				const want = Buffer.alloc(4 * MIB);
				const got = Buffer.alloc(4 * MIB);
				for (let offset = 0; offset < size; offset += want.length) {
					const { bytesRead } = await original.read(
						want,
						0,
						want.length,
						offset,
					);
					await written.read(got, 0, bytesRead, offset);
					for (const [start, end] of [
						[offset, Math.min(offset + bytesRead, realSlot.offset)],
						[Math.max(offset, realSlot.offset + 4096), offset + bytesRead],
					]) {
						if (start < end) {
							expect(
								want.compare(
									got,
									start - offset,
									end - offset,
									start - offset,
									end - offset,
								),
								`bytes ${start} to ${end}`,
							).to.equal(0);
						}
					}
				}
				const slotBytes = Buffer.alloc(4096);
				await written.read(slotBytes, 0, 4096, realSlot.offset);
				expect(slotBytes.equals(filledSlotContent(CODE))).to.equal(true);
				expect(describeSlotContent(slotBytes)).to.deep.equal({
					state: 'filled',
				});
			} finally {
				await original.close();
				await written.close();
			}
		}
	});
});
