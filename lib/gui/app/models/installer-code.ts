/*
 * The installer code of the flash in progress, or of the one just finished.
 *
 * Whoever holds the code can set up the server started from that installer,
 * so it lives here in memory and nowhere else: not in the store, not in the
 * settings file and not in a log. It is gone when the owner leaves the finish
 * page, flashes another or closes the app.
 */

export interface ShownInstallerCode {
	code: string;
	/** Host of the deck the installer image was built for. */
	deck: string;
}

let current: ShownInstallerCode | undefined;

export function setInstallerCode(shown: ShownInstallerCode | undefined) {
	current = shown;
}

export function getInstallerCode(): ShownInstallerCode | undefined {
	return current;
}

export function clearInstallerCode() {
	current = undefined;
}
