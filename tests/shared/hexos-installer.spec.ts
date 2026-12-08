import { expect } from 'chai';
import { inspect } from 'util';

import { parseDeepLink } from '../../lib/shared/hexos-deep-link';
import {
	INSTALLER_CODE_ALPHABET,
	InstallerTargetCountError,
	generateInstallerCode,
	installerLink,
	installerWriteRequest,
	loggableWriteOptions,
	sendWriteRequest,
} from '../../lib/shared/hexos-installer';
import { validateManifest } from '../../lib/shared/hexos-image-core';

const CODE = 'K7Q2-M9XD-4TPR';
const SLOT = { offset: 61440, length: 4096, deck: 'deck.hexos.com' };

describe('Shared: HexOS installer', function () {
	describe('installer code', function () {
		it('is twelve characters of the alphabet in three groups', function () {
			expect(INSTALLER_CODE_ALPHABET).to.equal(
				'0123456789ABCDEFGHJKMNPQRSTVWXYZ',
			);
			for (let index = 0; index < 200; index++) {
				expect(generateInstallerCode()).to.match(
					/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/,
				);
			}
		});

		it('maps each random byte onto the alphabet without bias', function () {
			const from = (bytes: number[]) =>
				generateInstallerCode((size) => {
					expect(size).to.equal(12);
					return Buffer.from(bytes);
				});
			expect(from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])).to.equal(
				'0123-4567-89AB',
			);
			expect(from([20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31])).to.equal(
				'MNPQ-RSTV-WXYZ',
			);
			expect(
				from([32, 63, 64, 95, 224, 255, 31, 0, 33, 65, 250, 251]),
			).to.equal('0Z0Z-0ZZ0-11TV');
		});

		it('gives 10,000 different codes that use every character', function () {
			const codes = new Set<string>();
			const seen = new Set<string>();
			for (let index = 0; index < 10000; index++) {
				const code = generateInstallerCode();
				codes.add(code);
				for (const character of code.replace(/-/g, '')) {
					seen.add(character);
				}
			}
			expect(codes.size).to.equal(10000);
			expect([...seen].sort().join('')).to.equal(INSTALLER_CODE_ALPHABET);
		});

		it('builds the link from the deck in the slot', function () {
			expect(installerLink('deck.hexos.com', CODE)).to.equal(
				'https://deck.hexos.com/i/K7Q2-M9XD-4TPR',
			);
			expect(installerLink('local-deck.hexos.com:3000', CODE)).to.equal(
				'https://local-deck.hexos.com:3000/i/K7Q2-M9XD-4TPR',
			);
			for (const [deck, code] of [
				['deck.hexos.com/x', CODE],
				['evil.example/?', CODE],
				['user@deck.hexos.com', CODE],
				['', CODE],
				['deck.hexos.com', 'K7Q2M9XD4TPR'],
				['deck.hexos.com', `${CODE}/../x`],
			]) {
				expect(() => installerLink(deck, code)).to.throw();
			}
		});
	});

	describe('write request', function () {
		const image = { path: '/tmp/installer.iso', installerSlot: SLOT };

		it('carries a new code for an installer image and one target', function () {
			const request = installerWriteRequest(image, 1, () => CODE);
			expect(request).to.deep.equal({ slot: SLOT, code: CODE });
			const first = installerWriteRequest(image, 1);
			const second = installerWriteRequest(image, 1);
			expect(first!.code).to.not.equal(second!.code);
		});

		it('is absent for an ordinary image, whatever the targets', function () {
			const standardImage: { path: string; installerSlot?: typeof SLOT } = {
				path: '/tmp/standard.iso',
			};
			for (const count of [1, 2, 5]) {
				expect(installerWriteRequest(standardImage, count)).to.equal(undefined);
			}
		});

		it('refuses a second target when a code will be written', function () {
			for (const count of [0, 2, 3]) {
				expect(() => installerWriteRequest(image, count, () => CODE)).to.throw(
					InstallerTargetCountError,
				);
			}
		});

		it('keeps the code out of what is logged', function () {
			const options = {
				image,
				destinations: [{ device: '/dev/disk9' }],
				SourceType: 'File',
				autoBlockmapping: true,
				decompressFirst: true,
				installer: { slot: SLOT, code: CODE },
			};
			const loggable = loggableWriteOptions(options);
			expect(JSON.stringify(loggable)).to.not.include(CODE);
			expect(inspect(loggable, { depth: null })).to.not.include(CODE);
			expect(loggable.installer.slot).to.deep.equal(SLOT);
			expect(loggable.image).to.equal(image);
			// the request itself is untouched
			expect(options.installer.code).to.equal(CODE);
			expect(loggableWriteOptions({ image })).to.deep.equal({ image });
		});

		it('sends the code to the sidecar and never to the log', function () {
			const options = {
				image,
				destinations: [{ device: '/dev/disk9' }],
				installer: { slot: SLOT, code: CODE },
			};
			const sent: Array<[string, any]> = [];
			const logged: any[][] = [];
			sendWriteRequest(
				(type, payload) => sent.push([type, payload]),
				(...args) => logged.push(args),
				options,
			);
			expect(sent).to.have.length(1);
			expect(sent[0][0]).to.equal('write');
			expect(sent[0][1].installer.code).to.equal(CODE);
			expect(JSON.stringify(sent[0][1])).to.include(CODE);
			expect(logged).to.have.length(1);
			expect(logged[0][0]).to.equal('params');
			expect(JSON.stringify(logged)).to.not.include(CODE);
			expect(inspect(logged, { depth: null })).to.not.include(CODE);
		});
	});

	describe('deep link', function () {
		it('reads hexos-imager://standard as the standard image', function () {
			expect(parseDeepLink('hexos-imager://standard')).to.deep.equal({
				kind: 'standard',
			});
			// Windows hands the link over with a trailing slash
			expect(parseDeepLink('hexos-imager://standard/')).to.deep.equal({
				kind: 'standard',
			});
		});

		it('never takes a path or another link for it', function () {
			for (const [raw, value] of [
				['standard', 'standard'],
				['./standard', './standard'],
				['/Users/someone/standard', '/Users/someone/standard'],
				['hexos-imager://standard/extra', 'standard/extra'],
				['hexos-imager://standard?x=1', 'standard?x=1'],
				['hexos-imager://standard#x', 'standard#x'],
				['hexos-imager://standardx', 'standardx'],
				['hexos-imager://Standard', 'Standard'],
				['hexos-imager:standard', 'hexos-imager:standard'],
				['hexos-imager:///standard', '/standard'],
				['hexos-imager://standard//', 'standard/'],
				['https://example.com/standard', 'https://example.com/standard'],
			]) {
				expect(parseDeepLink(raw), raw).to.deep.equal({
					kind: 'source',
					value,
				});
			}
		});

		it('keeps the current handling of an image path or URL', function () {
			expect(
				parseDeepLink('hexos-imager://https://example.com/image.iso'),
			).to.deep.equal({
				kind: 'source',
				value: 'https://example.com/image.iso',
			});
			expect(parseDeepLink('https://example.com/image.iso/')).to.deep.equal({
				kind: 'source',
				value: 'https://example.com/image.iso',
			});
			expect(parseDeepLink('/home/user/image.iso')).to.deep.equal({
				kind: 'source',
				value: '/home/user/image.iso',
			});
		});
	});

	describe('manifest', function () {
		const SHA =
			'e551911445c95c1943e6638091896f34d2d423900cccd688ac09d811e78ed450';
		const standard = {
			version: '25.10.3',
			name: 'TrueNAS-SCALE-25.10.3-HexOS.iso',
			url: 'https://downloads.hexos.com/TrueNAS-SCALE-25.10.3-HexOS.iso',
			sha256: SHA,
			size: 2181978112,
		};
		const installer = {
			name: 'HexOS-25.10.3-installer.iso',
			url: 'https://downloads.hexos.com/HexOS-25.10.3-installer.iso',
			fallbackUrl: 'https://mirror.example/HexOS-25.10.3-installer.iso',
			sha256: SHA.replace('e', 'a'),
			size: 2340112384,
		};
		const manifestWith = (extra: object) => ({
			latest: '25.10.3',
			images: [{ ...standard, ...extra }],
		});

		it('refuses a list whose standard image is not named as a plain file', function () {
			for (const name of [
				'../Documents/thesis.docx',
				'dir/image.iso',
				'dir\\image.iso',
				'..',
				'.',
				'',
				7,
			]) {
				expect(
					() => validateManifest(manifestWith({ name }), 'test'),
					JSON.stringify(name),
				).to.throw(/Invalid HexOS manifest/);
			}
		});

		it('keeps a valid installer on its entry', function () {
			const warnings: string[] = [];
			const manifest = validateManifest(
				manifestWith({ installer }),
				'test',
				(m) => warnings.push(m),
			);
			expect(manifest.images[0].installer).to.deep.equal(installer);
			expect(warnings).to.deep.equal([]);
			const { fallbackUrl, ...bare } = installer;
			expect(fallbackUrl).to.be.a('string');
			expect(
				validateManifest(manifestWith({ installer: bare }), 'test').images[0]
					.installer,
			).to.deep.equal(bare);
		});

		it('reads an entry without an installer as before', function () {
			const warnings: string[] = [];
			const manifest = validateManifest(manifestWith({}), 'test', (m) =>
				warnings.push(m),
			);
			expect(manifest.images[0]).to.deep.equal(standard);
			expect('installer' in manifest.images[0]).to.equal(false);
			expect(warnings).to.deep.equal([]);
		});

		it('drops an invalid installer, warns and keeps the manifest', function () {
			for (const bad of [
				null,
				'https://downloads.hexos.com/installer.iso',
				[],
				{},
				{ ...installer, sha256: 'abc' },
				{ ...installer, sha256: undefined },
				{ ...installer, size: 0 },
				{ ...installer, size: '2340112384' },
				{ ...installer, url: undefined },
				{ ...installer, url: 7 },
				{ ...installer, name: '' },
				{ ...installer, name: '../../evil.iso' },
				{ ...installer, name: 'dir\\evil.iso' },
				{ ...installer, name: '..' },
				{ ...installer, name: standard.name },
				{ ...installer, fallbackUrl: 7 },
			]) {
				const warnings: string[] = [];
				const manifest = validateManifest(
					manifestWith({ installer: bad }),
					'test',
					(m) => warnings.push(m),
				);
				expect(manifest.images, JSON.stringify(bad)).to.have.length(1);
				expect(manifest.images[0]).to.deep.equal(standard);
				expect(warnings, JSON.stringify(bad)).to.have.length(1);
				expect(warnings[0]).to.match(/installer/);
			}
		});

		it('still rejects a manifest whose standard entry is invalid', function () {
			expect(() =>
				validateManifest(
					{
						latest: '1',
						images: [{ ...standard, sha256: 'nope', installer }],
					},
					'test',
				),
			).to.throw(/Invalid HexOS manifest/);
			expect(() => validateManifest(null, 'test')).to.throw(
				/Invalid HexOS manifest/,
			);
		});
	});
});
