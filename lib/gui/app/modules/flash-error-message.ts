/*
 * Copyright 2016 balena.io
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
 */

import * as i18next from 'i18next';

import * as messages from '../../../shared/messages';

export const getErrorMessageFromCode = (errorCode: string) => {
	// TODO: All these error codes to messages translations
	// should go away if the writer emitted user friendly
	// messages on the first place.
	if (errorCode === 'EVALIDATION') {
		return messages.error.validation();
	} else if (errorCode === 'EUNPLUGGED') {
		return messages.error.driveUnplugged();
	} else if (errorCode === 'EIO') {
		return messages.error.inputOutput();
	} else if (errorCode === 'EIMAGEREAD') {
		return i18next.t('hexos.imageNotReadable');
	} else if (errorCode === 'ENOSPC') {
		return messages.error.notEnoughSpaceInDrive();
	} else if (errorCode === 'ECHILDDIED') {
		return messages.error.childWriterDied();
	} else if (errorCode === 'ESIDECARAUTH') {
		return i18next.t('hexos.helperUnsafe');
	} else if (errorCode === 'EINSTALLERTARGETS') {
		return i18next.t('hexos.installerOneTarget');
	} else if (errorCode === 'EINSTALLERSLOT') {
		return i18next.t('hexos.installerChanged');
	} else if (
		errorCode === 'EINSTALLERSOURCE' ||
		errorCode === 'EINSTALLERREQUEST'
	) {
		return i18next.t('hexos.installerNotWritable');
	}
	return '';
};
