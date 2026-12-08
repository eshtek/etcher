/*
 * Copyright 2023 balena.io
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *    http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * This file handles the writer process.
 */

import type { MultiDestinationProgress } from 'etcher-sdk/build/multi-write';
import { DECOMPRESSED_IMAGE_PREFIX } from 'etcher-sdk/build/multi-write';

import { execFile } from 'child_process';
import { platform } from 'os';
import { promisify } from 'util';

import { cleanupTmpFiles } from 'etcher-sdk/build/tmp';

import type { SourceDestination } from 'etcher-sdk/build/source-destination';
import { BlockDevice } from 'etcher-sdk/build/source-destination';

import type { WriteOptions } from './types/types';

import { toJSON } from '../shared/errors';
import { emitLog, emitState, emitFail } from './api';
import { flashImage } from './flash';

const execFileAsync = promisify(execFile);

/**
 * etcher-sdk's mountutils unmount misses APFS volumes, which sit on a
 * synthesized container disk, so the exclusive open gets EBUSY until its
 * retries give up about 19 minutes later (balena-io/etcher#4490).
 */
class FlashTarget extends BlockDevice {
	protected async _open(): Promise<void> {
		if (platform() === 'darwin' && this.oWrite && !this.isSystem) {
			try {
				await execFileAsync(
					'/usr/sbin/diskutil',
					['unmountDisk', 'force', this.device],
					{ timeout: 30_000 },
				);
				emitLog(`Unmounted all volumes on ${this.device}`);
			} catch (error: any) {
				emitLog(
					`diskutil unmountDisk ${this.device} failed: ${error?.stderr || error?.message}`,
				);
			}
		}
		await super._open();
	}
}

async function write(options: WriteOptions) {
	/**
	 * @summary Failure handler (non-fatal errors)
	 * @param {SourceDestination} destination - destination
	 * @param {Error} error - error
	 */
	const onFail = (destination: SourceDestination, error: Error) => {
		emitFail({
			// TODO: device should be destination

			// @ts-ignore (destination.drive is private)
			device: destination.drive,
			error: toJSON(error),
		});
	};

	/**
	 * @summary Progress handler
	 * @param {Object} state - progress state
	 * @example
	 * writer.on('progress', onProgress)
	 */
	const onProgress = (state: MultiDestinationProgress) => {
		emitState(state);
	};

	// Write the image to the destinations
	const destinations = options.destinations.map((d) => d.device);
	const imagePath = options.image.path;
	emitLog(`Image: ${imagePath}`);
	emitLog(`Devices: ${destinations.join(', ')}`);
	emitLog(`Auto blockmapping: ${options.autoBlockmapping}`);
	emitLog(`Decompress first: ${options.decompressFirst}`);
	emitLog(`Installer code: ${options.installer ? 'to be written' : 'none'}`);
	const dests = options.destinations.map((destination) => {
		return new FlashTarget({
			drive: destination,
			unmountOnSuccess: true,
			write: true,
			direct: true,
		});
	});
	try {
		return await flashImage({
			options,
			destinations: dests,
			onProgress,
			onFail,
		});
	} catch (error: any) {
		return { errors: [error] };
	}
}

/** @summary clean up tmp files */
export async function cleanup(until: number) {
	await cleanupTmpFiles(until, DECOMPRESSED_IMAGE_PREFIX);
}

export { write };
