const translation = {
	translation: {
		continue: 'Continue',
		ok: 'OK',
		cancel: 'Cancel',
		skip: 'Skip',
		sure: "Yes, I'm sure",
		warning: 'WARNING! ',
		attention: 'Attention',
		failed: 'Failed',
		completed: 'Completed',
		yesContinue: 'Yes, continue',
		reallyExit: 'Are you sure you want to close HexOS Imager?',
		yesExit: 'Yes, quit',
		progress: {
			starting: 'Starting...',
			decompressing: 'Decompressing...',
			flashing: 'Flashing...',
			finishing: 'Finishing...',
			verifying: 'Validating...',
			failing: 'Failed',
		},
		message: {
			sizeNotRecommended: 'Not recommended',
			tooSmall: 'Too small',
			locked: 'Locked',
			system: 'System drive',
			containsImage: 'Source drive',
			largeDrive: 'Large drive',
			sourceLarger: 'The selected source is {{byte}} larger than this drive.',
			flashSucceed_one: 'Successful target',
			flashSucceed_other: 'Successful targets',
			flashFail_one: 'Failed target',
			flashFail_other: 'Failed targets',
			toDrive: 'to {{description}} ({{name}})',
			toTarget_one: 'to {{num}} target',
			toTarget_other: 'to {{num}} targets',
			andFailTarget_one: 'and failed to be flashed to {{num}} target',
			andFailTarget_other: 'and failed to be flashed to {{num}} targets',
			succeedTo: '{{name}} was successfully flashed {{target}}',
			exitWhileFlashing:
				'You are currently flashing a drive. Closing HexOS Imager may leave your drive in an unusable state.',
			looksLikeWindowsImage:
				'It looks like you are trying to burn a Windows image.\n\nUnlike other images, Windows images require special processing to be made bootable. We suggest you use a tool specially designed for this purpose, such as <a href="https://rufus.akeo.ie">Rufus</a> (Windows), <a href="https://github.com/slacka/WoeUSB">WoeUSB</a> (Linux), or Boot Camp Assistant (macOS).',
			image: 'image',
			drive: 'drive',
			missingPartitionTable:
				'It looks like this is not a bootable {{type}}.\n\nThe {{type}} does not appear to contain a partition table, and might not be recognized or bootable by your device.',
			largeDriveSize:
				"This is a large drive! Make sure it doesn't contain files that you want to keep.",
			systemDrive:
				'Selecting your system drive is dangerous and will erase your drive!',
			sourceDrive: 'Contains the image you chose to flash',
			noSpace:
				'Not enough space on the drive. Please insert larger one and try again.',
			genericFlashError:
				'Something went wrong. If it is a compressed image, please check that the archive is not corrupted.\n{{error}}',
			validation:
				'The write has been completed successfully but HexOS Imager detected potential corruption issues when reading the image back from the drive. \n\nPlease consider writing the image to a different drive.',
			openError:
				'Something went wrong while opening {{source}}.\n\nError: {{error}}',
			flashError: 'Something went wrong while writing {{image}} {{targets}}.',
			unplug:
				"Looks like HexOS Imager lost access to the drive. Did it get unplugged accidentally?\n\nSometimes this error is caused by faulty readers that don't provide stable access to the drive.",
			cannotWrite:
				'Looks like HexOS Imager is not able to write to this location of the drive. This error is usually caused by a faulty drive, reader, or port. \n\nPlease try again with another drive, reader, or port.',
			childWriterDied:
				'The writer process ended unexpectedly. Please try again, and contact HexOS support if the problem persists.',
			badProtocol: 'Only http:// and https:// URLs are supported.',
		},
		target: {
			selectTarget: 'Select target',
			plugTarget: 'Plug a target drive',
			targets: 'Targets',
			change: 'Change',
		},
		source: {
			useSourceURL: 'Use Image URL',
			auth: 'Authentication',
			username: 'Enter username',
			password: 'Enter password',
			unsupportedProtocol: 'Unsupported protocol',
			windowsImage: 'Possible Windows image detected',
			partitionTable: 'Missing partition table',
			errorOpen: 'Error opening source',
			fromFile: 'Flash from file',
			fromURL: 'Flash from URL',
			clone: 'Clone drive',
			image: 'Image',
			name: 'Name: ',
			path: 'Path: ',
			selectSource: 'Select source',
			plugSource: 'Plug a source drive',
			osImages: 'OS Images',
			allFiles: 'All',
			enterValidURL: 'Enter a valid URL',
		},
		drives: {
			name: 'Name',
			size: 'Size',
			location: 'Location',
			find: '{{length}} found',
			select: 'Select {{select}}',
			showHidden: 'Show {{num}} hidden',
			systemDriveDanger:
				'Selecting your system drive is dangerous and will erase your drive!',
			openInBrowser: '`HexOS Imager will open {{link}} in your browser`',
			changeTarget: 'Change target',
			largeDriveWarning: 'You are about to erase an unusually large drive',
			largeDriveWarningMsg:
				'Are you sure the selected drive is not a storage drive?',
			systemDriveWarning: "You are about to erase your computer's drives",
			systemDriveWarningMsg:
				'Are you sure you want to flash your system drive?',
		},
		flash: {
			another: 'Flash another',
			target: 'Target',
			location: 'Location',
			error: 'Error',
			flash: 'Flash',
			flashNow: 'Flash!',
			skip: 'Validation has been skipped',
			moreInfo: 'more info',
			speedTip:
				'The speed is calculated by dividing the image size by the flashing time.\nDisk images with ext partitions flash faster as we are able to skip unused parts.',
			speed: 'Effective speed: {{speed}} MB/s',
			speedShort: '{{speed}} MB/s',
			eta: 'ETA: {{eta}}',
			failedTarget: 'Failed targets',
			failedRetry: 'Retry failed targets',
			flashFailed: 'Flash Failed.',
			flashCompleted: 'Flash Completed!',
		},
		settings: {
			errorReporting: 'Anonymously report errors',
			autoUpdate: 'Auto-updates enabled',
			settings: 'Settings',
			systemInformation: 'System Information',
			trimExtPartitions:
				'Trim unallocated space on raw images (in ext-type partitions)',
		},
		menu: {
			edit: 'Edit',
			view: 'View',
			showLogFile: 'Show log file',
			devTool: 'Toggle Developer Tools',
			window: 'Window',
			help: 'Help',
			website: 'HexOS Website',
			docs: 'Installation Guide',
			issue: 'Report an issue',
			about: 'About HexOS Imager',
			hide: 'Hide HexOS Imager',
			hideOthers: 'Hide Others',
			unhide: 'Unhide All',
			quit: 'Quit HexOS Imager',
		},
		hexos: {
			download: 'Download HexOS',
			downloadTitle: 'Download HexOS',
			checkingLatest: 'Checking for the latest HexOS release...',
			latestVersion: 'Latest release',
			selectedVersion: 'Selected release',
			chooseVersion: 'Version',
			latestSuffix: 'latest',
			size: 'Download size',
			startDownload: 'Download and verify',
			downloading: 'Downloading HexOS...',
			verifying: 'Verifying checksum and signature...',
			verified: 'Checksum and signature verified',
			usingExisting:
				'Found an existing verified download, skipping re-download.',
			downloadFailed: 'Download failed',
			checksumMismatch:
				'The downloaded file failed checksum verification. The file has been deleted — please try again.',
			signatureInvalid:
				'This download could not be verified as an official HexOS image, so it was not used. Please try again later. If this keeps happening, contact HexOS support.',
			signatureUnavailable:
				'The signature for this HexOS image is not available yet, so the image cannot be verified and nothing was downloaded. Please try again later.',
			manifestError:
				'Could not fetch the HexOS release list. Check your internet connection and try again, or download the ISO manually from {{url}}.',
			outdatedImager:
				'A newer version of HexOS Imager is available ({{min}} or later). This build still works, but updating is recommended.',
			getLatestImager: 'Get the latest HexOS Imager',
			betaChannel: 'Beta channel',
			retry: 'Retry',
			savedTo: 'Saved to',
			installerIntro:
				'This installer sets up your server from a browser on another device. Start the server from it, then finish the install in the HexOS Command Deck on your phone or computer. The server does not need a monitor or a keyboard.',
			useStandard: 'Use the standard installer',
			standardIntro:
				'The standard installer needs a monitor and a keyboard connected to the server for the whole install.',
			useRecommended: 'Use the recommended installer',
			installerUnverified:
				'This installer could not be verified, so it was not used. You can use the standard installer instead.',
			installerCodeLabel: 'Installer code',
			installerCodeWriting:
				'HexOS Imager is writing this code onto the installer. It stays on screen when the flash is done.',
			installerCopy: 'Copy',
			installerCopied: 'Copied',
			installerOpen: 'Open HexOS',
			installerScan: 'Scan to open HexOS',
			installerNext:
				'Start your server from this installer, then open HexOS on any device.',
			installerProof:
				'The code proves the server is yours when HexOS cannot find it on your network.',
			installerPrivate:
				'Keep the code private. If you give this installer away, make a new one.',
			installerOneTarget:
				'Each installer gets its own code, so this installer can be written to one drive at a time. Select a single target and try again.',
			installerChanged:
				'The installer file changed after you selected it, so nothing was written. Select the installer again and try again.',
			imageNotReadable:
				'HexOS Imager could not read the image file, so nothing was written. Download the image again, or copy it to another drive, and try again.',
			helperUnsafe:
				'HexOS Imager could not start its helper safely. Quit HexOS Imager and open it again.',
			installerNotWritable:
				'HexOS Imager could not write an installer code from this file, so nothing was written. Download the installer again and try again.',
		},
	},
};

export default translation;
