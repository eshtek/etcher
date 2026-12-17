/** This function will :
 * 	- start the ipc server (api)
 *  - spawn the child process (privileged or not)
 *  - wait for the child process to connect to the api
 *  - return a promise that will resolve with the emit function for the api
 *
 * //TODO:
 *  - this should be refactored to reverse the control flow:
 *    - the child process should be the server
 *    - this should be the client
 *  - replace the current node-ipc api with a websocket api
 *  - centralise the api for both the writer and the scanner instead of having two instances running
 */

import { spawn } from 'child_process';
import * as i18next from 'i18next';
import * as os from 'os';
import * as packageJSON from '../../../../package.json';
import * as permissions from '../../../shared/permissions';
import {
	SECRET_FILE_ENV,
	createSecretFile,
	removeOutstandingSecretFiles,
} from '../../../shared/sidecar-auth';
import type { ChildApi } from './sidecar-connection';
import { connectToSidecar } from './sidecar-connection';

const THREADS_PER_CPU = 16;
const connectionRetryDelay = 1000;
// Ten attempts gave up after about ten seconds, which is inside the window a
// first launch can still be in: the antivirus scan of a 68 MB executable on
// its first execution runs to tens of seconds. The connection then failed
// while the sidecar was still coming up, and no amount of waiting at the call
// site could help because this loop had already stopped trying.
const connectionRetryAttempts = 60;
// A helper left over from the previous run, or from before a reload, keeps
// its port for up to ten seconds and cannot prove this run's secret. The
// unprivileged helper is started again, with a new secret, until that one
// has gone. Nothing is ever sent to a helper that has not proven the secret.
const unprovenRetryDelay = 3000;
const unprovenRetryAttempts = 6;

// A secret file not yet read by its helper must not outlive the app
if (typeof window !== 'undefined') {
	window.addEventListener('unload', removeOutstandingSecretFiles);
}

async function writerArgv(): Promise<string[]> {
	let entryPoint = await window.etcher.getEtcherUtilPath();
	// AppImages run over FUSE, so the files inside the mount point
	// can only be accessed by the user that mounted the AppImage.
	// This means we can't re-spawn Etcher as root from the same
	// mount-point, and as a workaround, we re-mount the original
	// AppImage as root.
	if (os.platform() === 'linux' && process.env.APPIMAGE && process.env.APPDIR) {
		entryPoint = entryPoint.replace(process.env.APPDIR, '');
		return [
			process.env.APPIMAGE,
			'-e',
			`require(\`\${process.env.APPDIR}${entryPoint}\`)`,
		];
	} else {
		return [entryPoint];
	}
}

async function spawnChild(
	withPrivileges: boolean,
	etcherServerId: string,
	etcherServerAddress: string,
	etcherServerPort: string,
	secretFile: string,
) {
	const argv = await writerArgv();
	// Spread the parent environment first so our values win. Windows used to
	// be handed only the five variables below: no PATH, no SystemRoot, no
	// TEMP. The sidecar starts under that environment and then cannot open
	// its socket, so it sits there running while the app fails to connect and
	// gives up, leaving requestMetadata undefined.
	const env: any = {
		...process.env,
		ETCHER_SERVER_ADDRESS: etcherServerAddress,
		ETCHER_SERVER_ID: etcherServerId,
		ETCHER_SERVER_PORT: etcherServerPort,
		// where the helper finds its secret; the secret itself is never in
		// the environment or on a command line
		[SECRET_FILE_ENV]: secretFile,
		UV_THREADPOOL_SIZE: (os.cpus().length * THREADS_PER_CPU).toString(),
		// This environment variable prevents the AppImages
		// desktop integration script from presenting the
		// "installation" dialog
		SKIP: '1',
	};

	if (withPrivileges) {
		console.log('... with privileges ...');
		return permissions.elevateCommand(argv, {
			applicationName: packageJSON.displayName,
			env,
		});
	} else {
		const spawned = await spawn(argv[0], argv.slice(1), {
			env,
		});
		return { cancelled: false, spawned };
	}
}

/** The helper could not prove the secret, or took ours for the wrong one. */
function helperUnsafeError(): Error & { code?: string } {
	const error: Error & { code?: string } = new Error(
		i18next.t('hexos.helperUnsafe'),
	);
	error.code = 'ESIDECARAUTH';
	return error;
}

async function spawnChildAndConnectOnce({
	withPrivileges,
}: {
	withPrivileges: boolean;
}): Promise<ChildApi> {
	const etcherServerAddress = process.env.ETCHER_SERVER_ADDRESS ?? '127.0.0.1'; // localhost
	const etcherServerPort =
		process.env.ETCHER_SERVER_PORT ?? withPrivileges ? '3435' : '3434';
	const etcherServerId =
		process.env.ETCHER_SERVER_ID ??
		`etcher-${Math.random().toString(36).substring(7)}`;

	console.log(
		`Starting ${
			withPrivileges ? 'priviledged' : 'unpriviledged'
		} flasher sidecar on port ${etcherServerPort}`,
	);

	// A secret for this helper alone, in a file only this user can read
	const secret = await createSecretFile();
	try {
		// spawn the child process, which will act as the ws server
		// ETCHER_NO_SPAWN_UTIL can be set to launch a GUI only version of etcher, in that case you'll probably want to set other ENV to match your setup
		if (!process.env.ETCHER_NO_SPAWN_UTIL) {
			let result;
			try {
				result = await spawnChild(
					withPrivileges,
					etcherServerId,
					etcherServerAddress,
					etcherServerPort,
					secret.envValue,
				);
			} catch (error) {
				console.error('Error starting flasher sidecar process', error);
				throw new Error('Error starting flasher sidecar process');
			}
			if (result.cancelled) {
				// The user dismissed the elevation prompt; let callers tell this
				// apart from an actual failure
				const cancelledError: Error & { cancelled?: boolean } = new Error(
					'Starting flasher sidecar process was cancelled',
				);
				cancelledError.cancelled = true;
				throw cancelledError;
			}
		} else {
			// The helper is started by hand: it needs the same file
			console.log(
				`Start the flasher sidecar with ${SECRET_FILE_ENV}=${secret.envValue}`,
			);
		}

		// try to connect to the ws server, retrying if necessary, until the connection is established
		try {
			let retry = 0;
			while (retry < connectionRetryAttempts) {
				const child = await connectToSidecar(
					etcherServerAddress,
					etcherServerPort,
					secret.secret,
				);
				if (child.failed) {
					retry++;
					console.log(
						`Connection to sidecar flasher process attempt ${retry} / ${connectionRetryAttempts} failed; retrying in ${connectionRetryDelay}ms...`,
					);
					await new Promise((resolve) =>
						setTimeout(resolve, connectionRetryDelay),
					);
					continue;
				}
				return child;
			}
			// TODO: raised an error to the user if we reach this point
			throw new Error('Connection to sidecar flasher process timed out');
		} catch (error: any) {
			console.error(
				'Error connecting to sidecar flasher process process',
				error,
			);
			if (error?.code === 'ESIDECARAUTH') {
				throw helperUnsafeError();
			}
			throw new Error('Connection to sidecar flasher process failed');
		}
	} finally {
		// read by the helper by now, or never to be
		await secret.remove();
	}
}

async function spawnChildAndConnect({
	withPrivileges,
}: {
	withPrivileges: boolean;
}): Promise<ChildApi> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await spawnChildAndConnectOnce({ withPrivileges });
		} catch (error: any) {
			// Starting the elevated helper again would ask for the password
			// again, so only the unprivileged one is retried
			if (
				error?.code !== 'ESIDECARAUTH' ||
				withPrivileges ||
				attempt >= unprovenRetryAttempts
			) {
				throw error;
			}
			await new Promise((resolve) => setTimeout(resolve, unprovenRetryDelay));
		}
	}
}

export { spawnChildAndConnect };
