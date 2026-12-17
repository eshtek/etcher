import type { Metadata } from 'etcher-sdk/build/source-destination';
import type { SourceMetadata } from '../../shared/typings/source-selector';
import type { Drive as DrivelistDrive } from 'drivelist';
import type { InstallerWriteRequest } from '../../shared/hexos-installer';

export interface WriteResult {
	bytesWritten?: number;
	devices?: {
		failed: number;
		successful: number;
	};
	errors: FlashError[];
	sourceMetadata?: Metadata;
}

export interface FlashError extends Error {
	description: string;
	device: string;
	code: string;
}

export interface FlashResults extends WriteResult {
	skip?: boolean;
	cancelled?: boolean;
}

interface WriteOptions {
	image: SourceMetadata;
	destinations: DrivelistDrive[];
	autoBlockmapping: boolean;
	decompressFirst: boolean;
	SourceType: string;
	httpRequest?: any;
	/**
	 * Present when the image is a HexOS installer image: the slot found when
	 * it was selected and the code to write into it. It travels only in this
	 * message, never in argv or the environment, and is never logged.
	 */
	installer?: InstallerWriteRequest;
}
