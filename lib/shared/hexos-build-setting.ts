/*
 * Which kind of build this is, as one constant and nothing else.
 *
 * The value here is the release one. Only the sidecar build for `npm start`
 * rewrites the compiled copy of this module to say `development`
 * (sidecar-build-setting.ts, called from forge.sidecar.ts), before the
 * sidecar is packed into its executable. A shipped binary carries the
 * constant it was built with, and nothing read at run time can change it.
 */

export const BUILD_SETTING: string = 'release';
