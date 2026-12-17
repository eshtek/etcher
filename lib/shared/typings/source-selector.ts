import type { GPTPartition, MBRPartition } from 'partitioninfo';
import type { sourceDestination } from 'etcher-sdk';
import type { DrivelistDrive } from '../drive-constraints';
import type { InstallerSlot } from '../hexos-installer-slot';

export type Source = 'File' | 'BlockDevice' | 'Http';

export interface SourceMetadata extends sourceDestination.Metadata {
	hasMBR?: boolean;
	partitions?: MBRPartition[] | GPTPartition[];
	path: string;
	displayName: string;
	description: string;
	SourceType: Source;
	drive?: DrivelistDrive;
	extension?: string;
	archiveExtension?: string;
	auth?: Authentication;
	/**
	 * Set when the source is a HexOS installer image with an empty slot: a
	 * flash of it makes an installer code and writes it there.
	 */
	installerSlot?: InstallerSlot;
}

export interface Authentication {
	username: string;
	password: string;
}
