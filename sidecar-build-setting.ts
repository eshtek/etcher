/*
 * Sets the build constant in the compiled sidecar sources, after tsc and
 * before pkg packs them (see lib/shared/hexos-build-setting.ts).
 *
 * The committed constant says `release`, so a build that skips this step, or
 * a packaging mistake, gives a release sidecar. Only `npm start` writes
 * `development`.
 */

import * as fs from 'fs';
import * as path from 'path';

export type BuildSetting = 'release' | 'development';

/** The setting for a build started by this npm script. */
export function buildSettingFor(
	lifecycleEvent: string | undefined,
): BuildSetting {
	return lifecycleEvent === 'start' ? 'development' : 'release';
}

/** Rewrite the compiled constant under `sourcesDir`, tsc's output directory. */
export function writeBuildSetting(sourcesDir: string, setting: BuildSetting) {
	if (setting !== 'release' && setting !== 'development') {
		throw new Error(`Unknown build setting: ${setting}`);
	}
	const compiled = path.join(sourcesDir, 'shared', 'hexos-build-setting.js');
	if (!fs.existsSync(compiled)) {
		throw new Error(
			`The compiled build constant was not found at ${compiled} (hexos-build-setting)`,
		);
	}
	fs.writeFileSync(
		compiled,
		[
			'"use strict";',
			'Object.defineProperty(exports, "__esModule", { value: true });',
			`exports.BUILD_SETTING = ${JSON.stringify(setting)};`,
			'',
		].join('\n'),
	);
}
