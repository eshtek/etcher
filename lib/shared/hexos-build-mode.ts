/*
 * Release or development, decided when the sidecar is built and never at
 * run time: no environment variable, NODE_ENV or file is consulted.
 */

import { BUILD_SETTING } from './hexos-build-setting';

export type BuildMode = 'release' | 'development';

/** Anything but the exact development setting is a release build. */
export function buildModeFrom(setting: unknown): BuildMode {
	return setting === 'development' ? 'development' : 'release';
}

export const BUILD_MODE: BuildMode = buildModeFrom(BUILD_SETTING);
