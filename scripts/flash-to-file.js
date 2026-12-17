#!/usr/bin/env node
// Flashes a HexOS installer image to a file the way the sidecar flashes it to
// a drive: the same source, the same overlay of the installer code on the
// slot and the same verification, with a file where the drive would be. No
// root, no drive. A virtual machine can be started from the result.
//
// Usage: node scripts/flash-to-file <installer.iso> <out.iso> [--code XXXX-XXXX-XXXX] [--no-trim]
// Prints the installer code and the link, and exits non-zero on any failure.
// The code is made at random unless one is given. --no-trim takes the plain
// stream path in place of the default trimmed one.

const fs = require('fs');
const path = require('path');

require('ts-node').register({
	transpileOnly: true,
	project: path.join(__dirname, '..', 'tsconfig.json'),
});

const { File } = require('etcher-sdk/build/source-destination');
const { flashImage } = require('../lib/util/flash');
const {
	generateInstallerCode,
	installerLink,
} = require('../lib/shared/hexos-installer');
const {
	filledSlotContent,
	findInstallerSlot,
	isInstallerCode,
} = require('../lib/shared/hexos-installer-slot');

function usage() {
	console.error(
		'usage: flash-to-file <installer.iso> <out.iso> [--code XXXX-XXXX-XXXX] [--no-trim]',
	);
	process.exit(2);
}

function parseArguments(argv) {
	const paths = [];
	let code;
	let trim = true;
	for (let index = 0; index < argv.length; index++) {
		const argument = argv[index];
		if (argument === '--code') {
			code = argv[++index];
			if (code === undefined) {
				usage();
			}
		} else if (argument === '--no-trim') {
			trim = false;
		} else if (argument.startsWith('--')) {
			usage();
		} else {
			paths.push(argument);
		}
	}
	if (paths.length !== 2) {
		usage();
	}
	return { image: paths[0], out: paths[1], code, trim };
}

async function main() {
	const {
		image,
		out,
		code: given,
		trim,
	} = parseArguments(process.argv.slice(2));
	if (given !== undefined && !isInstallerCode(given)) {
		throw new Error('--code takes a code written like K7Q2-M9XD-4TPR');
	}
	if (fs.existsSync(out)) {
		throw new Error(`${out} already exists; remove it first`);
	}
	const found = await findInstallerSlot(image);
	if (found.state === 'filled') {
		throw new Error(`${image} already carries an installer code`);
	}
	if (found.state !== 'empty') {
		throw new Error(`${image} has no empty installer slot: ${found.reason}`);
	}
	const { slot } = found;
	const code = given ?? generateInstallerCode();

	let lastPhase;
	const failures = [];
	let result;
	try {
		result = await flashImage({
			options: {
				image: { path: image },
				destinations: [],
				SourceType: 'File',
				autoBlockmapping: trim,
				decompressFirst: true,
				installer: { slot, code },
			},
			destinations: [new File({ path: out, write: true })],
			onProgress: (progress) => {
				if (progress.type !== lastPhase) {
					lastPhase = progress.type;
					console.error(`${progress.type}...`);
				}
			},
			onFail: (_destination, error) => failures.push(error),
			// This script is for development images, whose slot names a development deck
			mode: 'development',
		});
		if (
			failures.length > 0 ||
			result.errors.length > 0 ||
			result.devices.successful !== 1
		) {
			throw failures[0] ?? result.errors[0] ?? new Error('The flash failed');
		}

		// An independent look at what was written, beside the SDK's own check
		const written = await fs.promises.open(out, 'r');
		try {
			const bytes = Buffer.alloc(slot.length);
			await written.read(bytes, 0, slot.length, slot.offset);
			if (!bytes.equals(filledSlotContent(code))) {
				throw new Error('The slot in the output does not hold the code');
			}
			if ((await written.stat()).size !== fs.statSync(image).size) {
				throw new Error('The output is not the size of the image');
			}
		} finally {
			await written.close();
		}
	} catch (error) {
		// A partial image must not be mistaken for a good one
		await fs.promises.rm(out, { force: true });
		throw error;
	}

	console.log(`image: ${out}`);
	console.log(`slot: ${slot.offset} (${slot.length} bytes)`);
	console.log(`code: ${code}`);
	console.log(`link: ${installerLink(slot.deck, code)}`);
}

main().catch((error) => {
	console.error(`flash-to-file: ${error?.message ?? error}`);
	process.exit(1);
});
