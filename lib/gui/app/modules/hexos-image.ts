/*
 * Electron glue for the HexOS image download flow.
 *
 * The release manifest is resolved from two sources, in order:
 *
 *   1. the HexOS API (api.hexos.com), which can vary the response by
 *      release channel and report a minimum supported imager version
 *   2. the static manifest on downloads.hexos.com
 *
 * The API is tried first with a short timeout and the static file is a
 * silent fallback, so a cloud incident can never block a new user's very
 * first download. The static file always serves the stable channel.
 *
 * Manifest shape (see README):
 * {
 *   "latest": "25.10.3",
 *   "minImagerVersion": "2.1.6",        // optional
 *   "channel": "stable",                // optional, echoed by the API
 *   "images": [
 *     {
 *       "version": "25.10.3",
 *       "name": "TrueNAS-SCALE-25.10.3-HexOS.iso",
 *       "url": "https://downloads.hexos.com/TrueNAS-SCALE-25.10.3-HexOS.iso",
 *       "fallbackUrl": "https://hexos-downloads.sfo3.cdn.digitaloceanspaces.com/…",
 *       "sha256": "…",
 *       "size": 2181978112
 *     }
 *   ]
 * }
 *
 * Every image also needs its detached OpenPGP signature published at
 * `<url>.gpg`; the download is refused without one.
 *
 * An image entry may also carry `installer`, the HexOS installer image for
 * that release ({ name, url, fallbackUrl?, sha256, size }). When it does, the
 * download dialog offers that image first. It is verified against the HexOS
 * installer keys, never the key that signs the standard image.
 *
 * All network/hash logic lives in shared/hexos-image-core.ts (pure Node) and
 * runs in the sidecar process; this module only resolves URLs from settings
 * and the destination path from Electron's downloads directory, then hands
 * the work over the sidecar's WebSocket.
 */

import { join } from 'path';
import * as semver from 'semver';

import { requestImageDownload, waitForSidecar } from '../app';
import {
	ChecksumMismatchError,
	SignatureUnavailableError,
	SignatureVerificationError,
} from '../../../shared/hexos-image-core';

import { version as appVersion } from '../../../../package.json';
import * as settings from '../models/settings';
import type {
	HexOSImageEntry,
	HexOSManifest,
	ProgressCallback,
} from '../../../shared/hexos-image-core';
import { fetchManifestFrom } from '../../../shared/hexos-image-core';
import type { ImageKind } from '../../../shared/hexos-signing-keys';

export type {
	DownloadProgress,
	HexOSImageEntry,
	HexOSManifest,
	ProgressCallback,
} from '../../../shared/hexos-image-core';
export type { ImageKind } from '../../../shared/hexos-signing-keys';
export {
	ChecksumMismatchError,
	SignatureUnavailableError,
	SignatureVerificationError,
	getLatestImage,
} from '../../../shared/hexos-image-core';

/**
 * Short on purpose: this is the budget before falling back to the static
 * manifest, not a normal request timeout.
 */
const API_TIMEOUT_MS = 6000;
const STATIC_TIMEOUT_MS = 30000;

export interface ManifestResult {
	manifest: HexOSManifest;
	/** Which source answered, for logging and diagnostics. */
	source: 'api' | 'static';
	url: string;
}

export async function getChannel(): Promise<string> {
	return (
		process.env.HEXOS_CHANNEL ||
		(await settings.get('hexosChannel')) ||
		'stable'
	);
}

export async function getApiManifestUrl(): Promise<string | undefined> {
	const base =
		process.env.HEXOS_MANIFEST_URL || (await settings.get('hexosManifestUrl'));
	if (!base) {
		return undefined;
	}
	const channel = await getChannel();
	return `${base}${base.includes('?') ? '&' : '?'}channel=${encodeURIComponent(channel)}`;
}

export async function getStaticManifestUrl(): Promise<string> {
	return (
		process.env.HEXOS_MANIFEST_FALLBACK_URL ||
		(await settings.get('hexosManifestFallbackUrl'))
	);
}

/**
 * Fetch the manifest, preferring the API and falling back to the static
 * file. Throws only when *both* sources fail.
 */
export async function fetchManifest(): Promise<ManifestResult> {
	const apiUrl = await getApiManifestUrl();
	if (apiUrl) {
		try {
			const manifest = await fetchManifestFrom(apiUrl, API_TIMEOUT_MS);
			return { manifest, source: 'api', url: apiUrl };
		} catch (error: any) {
			// Expected whenever the API is unreachable, mid-deploy, or the
			// endpoint isn't live yet — the static manifest is authoritative
			// enough to carry the download on its own.
			console.warn(
				`HexOS release API unavailable (${error?.message ?? error}); using the static manifest.`,
			);
		}
	}
	const staticUrl = await getStaticManifestUrl();
	const manifest = await fetchManifestFrom(staticUrl, STATIC_TIMEOUT_MS);
	return { manifest, source: 'static', url: staticUrl };
}

/**
 * True when the manifest declares a minimum imager version newer than this
 * build. Advisory only — downloading still works.
 */
export function isImagerOutdated(manifest: HexOSManifest): boolean {
	const min = manifest.minImagerVersion;
	if (!min || !semver.valid(min) || !semver.valid(appVersion)) {
		return false;
	}
	return semver.lt(appVersion, min);
}

export function getDestinationPath(entry: HexOSImageEntry): string {
	const downloadsDir = require('@electron/remote').app.getPath('downloads');
	return join(downloadsDir, entry.name);
}

/**
 * The image to download for a manifest entry: the entry itself for the
 * standard image, or its installer image in the same shape.
 */
export function imageOfKind(
	entry: HexOSImageEntry,
	kind: ImageKind,
): HexOSImageEntry {
	if (kind === 'standard' || entry.installer === undefined) {
		return entry;
	}
	const { name, url, fallbackUrl, sha256, size } = entry.installer;
	return { version: entry.version, name, url, fallbackUrl, sha256, size };
}

/**
 * Download and verify the image, in the sidecar rather than here.
 *
 * A renderer's Node event loop is multiplexed with Chromium's, and running
 * the transfer here measured about a third of what the same code achieves in
 * a plain Node process (15 MB/s against 44 MB/s for curl on the same machine).
 */
export async function ensureImage(
	entry: HexOSImageEntry,
	kind: ImageKind,
	onProgress: ProgressCallback,
	abortSignal?: AbortSignal,
): Promise<{ path: string; alreadyExisted: boolean }> {
	// Wait rather than fail: on a first launch the helper can still be starting,
	// and this used to reject instantly with advice to try again that a Retry
	// could not act on, because the helper is assigned exactly once.
	await waitForSidecar();
	if (requestImageDownload === undefined) {
		throw new Error('The imaging helper is unavailable.');
	}
	try {
		return await requestImageDownload(
			entry,
			getDestinationPath(entry),
			kind,
			onProgress as (progress: any) => void,
			abortSignal,
		);
	} catch (error: any) {
		// The class does not survive the wire; rebuild it so callers can keep
		// telling a bad publish apart from a flaky transfer.
		if (error?.name === 'ChecksumMismatchError') {
			throw new ChecksumMismatchError(entry.sha256, '(reported by helper)');
		}
		if (error?.name === 'SignatureUnavailableError') {
			throw new SignatureUnavailableError(
				String(error.message).replace(/^Signature unavailable: /, ''),
			);
		}
		if (error?.name === 'SignatureVerificationError') {
			throw new SignatureVerificationError(
				String(error.message).replace(/^Signature verification failed: /, ''),
			);
		}
		throw error;
	}
}
