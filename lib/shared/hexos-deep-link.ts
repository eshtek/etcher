/*
 * What a `hexos-imager://` link, or a path or URL given on the command line,
 * asks the app to do.
 */

export const DEEP_LINK_SCHEME = 'hexos-imager://';
const STANDARD_LINK = `${DEEP_LINK_SCHEME}standard`;

export type DeepLink =
	/** Open the download dialog with the standard image chosen. */
	| { kind: 'standard' }
	/** An image path or URL to select, as the app has always taken it. */
	| { kind: 'source'; value: string };

/**
 * `hexos-imager://standard` is matched whole and with its scheme, so a file
 * called `standard` or a longer link can never be taken for it.
 */
export function parseDeepLink(raw: string): DeepLink {
	// on windows the url ends with an extra slash
	const trimmed = raw.replace(/\/$/, '');
	if (trimmed === STANDARD_LINK) {
		return { kind: 'standard' };
	}
	return {
		kind: 'source',
		value: trimmed.startsWith(DEEP_LINK_SCHEME)
			? trimmed.slice(DEEP_LINK_SCHEME.length)
			: trimmed,
	};
}
