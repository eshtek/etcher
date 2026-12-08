# HexOS Imager

> Download, verify, and flash HexOS to a USB drive — safely and easily.

HexOS Imager is a HexOS-branded fork of [balenaEtcher](https://github.com/balena-io/etcher).
It downloads the latest HexOS installer ISO, verifies its SHA-256 checksum and
its OpenPGP signature, and flashes it to a USB drive so you can install HexOS on your server. The standard
Etcher flows (flash from file, flash from URL, clone drive) remain available.

When a release has an installer image, that is the image the app downloads
by default. A server started from it is set up from a browser, with no
monitor or keyboard, and the app writes a one-off installer code onto each
installer it makes (see [Installer image and installer code](#installer-image-and-installer-code)).
The standard image stays one click away in the download dialog, and the
`hexos-imager://standard` link opens the app with it already chosen.

## How the HexOS flow works

1. The app resolves a release manifest from two sources, in order:
   1. the HexOS API — `https://api.hexos.com/api/releases?channel=<channel>`
      (6s budget), which can vary by release channel and report a minimum
      supported imager version
   2. the static manifest — `https://downloads.hexos.com/manifest.json`
   The API is a silent optimisation, never a dependency: if it is slow,
   down, or not yet deployed, the static file carries the download, so a
   cloud incident cannot block a new user's first install. Overridable with
   `HEXOS_MANIFEST_URL` / `HEXOS_MANIFEST_FALLBACK_URL` / `HEXOS_CHANNEL`
   (or the `hexosManifestUrl`, `hexosManifestFallbackUrl`, `hexosChannel`
   settings). The static fallback always serves the stable channel.
2. The user clicks **Download HexOS**. The app fetches the ISO's detached
   OpenPGP signature from `<ISO URL>.gpg`, then streams the ISO to the
   Downloads folder while computing a SHA-256 digest and the signature hash
   over the received bytes. The file is written as `<name>.part` and renamed
   only after the checksum matches the manifest and the signature verifies
   (see [Image signatures](#image-signatures)). If the primary URL fails, the
   manifest's `fallbackUrl` is tried, with the signature beside it. The
   signature is saved next to the ISO as `<name>.gpg`. A copy that already
   exists in Downloads goes through the same two checks, and the download is
   skipped only if it passes both.
3. The verified ISO is selected as the flash source, and Etcher's normal
   flash + read-back validation takes over.

When the chosen release has an `installer` entry, step 2 downloads that
image in place of the standard one, checked against the HexOS installer keys
(see [Image signatures](#image-signatures)). The dialog says what the
installer is and has a "Use the standard installer" control that switches to
the standard image. If the installer cannot be verified, the dialog says so
and offers the standard image. A manifest without `installer` entries gives
the dialog it always gave.

### Manifest format

Hosted at `https://downloads.hexos.com/manifest.json` (live; example below):

```json
{
  "latest": "25.10.3",
  "images": [
    {
      "version": "25.10.3",
      "name": "TrueNAS-SCALE-25.10.3-HexOS.iso",
      "url": "https://downloads.hexos.com/TrueNAS-SCALE-25.10.3-HexOS.iso",
      "fallbackUrl": "https://hexos-downloads.sfo3.cdn.digitaloceanspaces.com/TrueNAS-SCALE-25.10.3-HexOS.iso",
      "sha256": "e551911445c95c1943e6638091896f34d2d423900cccd688ac09d811e78ed450",
      "size": 2181978112,
      "releaseDate": "2026-04-17",
      "notesUrl": "https://docs.hexos.com/getting-started/installation/InstallGuide"
    }
  ]
}
```

`version`, `name`, `url`, `sha256` (lowercase hex), and `size` (bytes) are
required per image; `latest` must match one image's `version`. Two optional
top-level fields are understood, and are what the API adds over the static
file: `minImagerVersion` (semver — older imagers show a non-blocking "update
available" notice) and `channel` (echoed back; anything other than `stable`
is badged in the download dialog). Unknown fields are ignored, so the API
may return more than the static file does. An image may also carry
`signatureUrl`, a second place to look for its signature after `<url>.gpg`.

An image may carry `installer`, the installer image for that release:

```json
"installer": {
  "name": "HexOS-25.10.3-installer.iso",
  "url": "https://downloads.hexos.com/HexOS-25.10.3-installer.iso",
  "fallbackUrl": "https://hexos-downloads.sfo3.cdn.digitaloceanspaces.com/HexOS-25.10.3-installer.iso",
  "sha256": "<lowercase hex>",
  "size": 2340112384
}
```

`name` (a plain file name), `url`, `sha256` and `size` are required and
`fallbackUrl` is optional. Its signature is at `<url>.gpg` and
`<fallbackUrl>.gpg`. Older imagers ignore the field. An `installer` that is
present but invalid does not reject the manifest: the entry is used without
it, as if the release had no installer image, and a warning is logged.
The app sends `Cache-Control: no-cache` and a cache-busting query parameter,
but keep the manifest's CDN TTL short regardless.

When publishing a new release, upload the ISO and its `.gpg` signature to
every mirror first (the `url` host and the `fallbackUrl` host), then update
the manifest. An image without a signature beside it cannot be downloaded by
this app, and that includes older images still listed in the manifest.

### Installer image and installer code

The installer image is a remaster of the standard image. The owner starts
the server from it with no monitor or keyboard and does the rest in a
browser at the HexOS deck. It still has an "Install manually" button for
someone who does have a monitor and keyboard.

The image has one file in the root of its ISO9660 filesystem,
`hexos-installer.slot`: exactly 4096 bytes in one piece. Empty, it holds the
line `HEXOS-INSTALLER-SLOT-V1`, the line `deck=<deck host>` and then dots.
The deck is a host name, with `:<port>` when a development deck has one. The
file is matched by its Rock Ridge name, as the image build does, because
real images carry mangled plain ISO9660 names. A record with no Rock Ridge
name is matched by its plain name. There must be exactly one such file, and
only its content makes it a slot.
When a source is selected, downloaded or picked with "Flash from file", the
sidecar looks for that empty slot (`lib/shared/hexos-installer-slot.ts`). An
image with one is an installer image. Anything else, including an image whose
slot already holds a code, is flashed as an ordinary image.

For each installer it writes, the app makes an **installer code**: 12
characters of Crockford's alphabet from `crypto.randomBytes`, shown as
`XXXX-XXXX-XXXX`. No account, no sign-in and no network call are involved,
and the code has no expiry. The owner types it in the deck, or opens
`https://<deck host>/i/<code>`, to prove the server started from that
installer is theirs.

- The code is written while flashing, in the elevated sidecar
  (`lib/util/flash.ts`). The sidecar finds the slot again in the file as it
  is then and refuses the write if it is not the same empty slot in the same
  place. It then reads the image through a source that lays
  `HEXOS-INSTALLER-CODE-V1`, the code and zero bytes over the slot's 4096
  bytes. Verification compares the drive with those bytes.
- The downloaded file is opened read-only and never changed, and no patched
  copy is written to disk. The same file can make any number of installers.
- A compressed or archived image never gets a code. The write is refused.
- One code is for one installer. With an installer image selected, only one
  target can be flashed at a time, and "Flash another" makes a new code.
- The code is shown while writing and on the finish page, with the link as
  a QR code drawn in the app. It is kept in memory until the owner leaves
  the finish page or flashes another. It is not saved to `config.json` or
  anywhere else.
- The code and the slot travel to the sidecar in the `write` message on its
  local socket, which is authenticated first (see
  [The helper socket](#the-helper-socket)), never in argv or the environment. Anyone who has the code
  can set up the server started from that installer, so it is kept out of
  every log: the write parameters are logged with the code replaced, and no
  error message contains it.

`hexos-imager://standard` opens the app with the download dialog showing the
standard image. Only that exact link does this. Any other payload of the
`hexos-imager://` scheme, and any path or URL on the command line, is still
taken as an image to select.

### The helper socket

The app talks to its two helper processes, the unprivileged one that scans
drives and downloads images and the elevated one that writes, over a
WebSocket on 127.0.0.1 (ports 3434 and 3435). Any local program can connect
to such a port, or take it first and wait for the app, and the `write`
message carries the installer code. So the socket is authenticated before
anything else is said on it (`lib/shared/sidecar-auth.ts`):

- For each helper it starts, the app makes 32 random bytes and writes them
  to a new file in a new folder under the system temp directory, both
  readable by the current user only (0700 and 0600; on Windows the protection
  is the ACL of the user's profile, which the temp folder inherits).
- The helper is given the file's path, never the secret, in
  `ETCHER_SERVER_SECRET_FILE`. The path is base64url so that it stays one
  argument through every elevation method: the environment with macOS
  `sudo -E`, and a `--ETCHER_SERVER_SECRET_FILE=` argument through `pkexec`,
  `kdesudo` and PowerShell `Start-Process -Verb runAs`. The elevated helper
  runs as root or Administrator and can read the user's file on all three.
- The helper reads the secret before it listens and deletes the file. With
  no file, or one that others can read, it exits without opening a socket.
  The app deletes the folder once the helper is connected, and on exit.
- The app sends a random challenge. The helper answers with an HMAC-SHA256
  over both ends' challenges under the secret and its own challenge, and the
  app answers that the same way. Proofs are compared in constant time.
- Until the helper has proven the secret the app sends it nothing but the
  challenge, so a program that took the port never sees a `write` or a code.
  Until the app has proven the secret the helper handles no message. A
  failed proof closes the socket and the app says "HexOS Imager could not
  start its helper safely. Quit HexOS Imager and open it again." There is no
  fallback to an unauthenticated socket.
- A helper left over from a run that just ended can hold port 3434 for up to
  ten seconds and cannot prove the new secret. The app starts the
  unprivileged helper again, with a new secret each time, until the old one
  has gone. The elevated helper is never retried, since that would ask for
  the password again.
- With `ETCHER_NO_SPAWN_UTIL` set the app still makes the secret and logs
  the `ETCHER_SERVER_SECRET_FILE=` value to start the helper with by hand.

`scripts/smoke-sidecar.js` gives the binary a secret file and runs the same
proof. `scripts/flash-to-file.js` calls the write code directly and opens no
socket.

### Image signatures

The standard ISOs are built and signed by iXsystems, and each one is published with a
detached OpenPGP signature (`gpg --detach-sign`, binary or armored) at the
ISO's URL plus `.gpg`. The app verifies that signature with the iX SecTeam
public key built into it (`lib/shared/hexos-signing-keys.ts`), pinned by its
full fingerprint `C8D62DEF767C1DB0DFF4E6EC358EAA9112CF7946`. The manifest only
says where a file is and what its hash should be.

Every trusted key has a scope, the one kind of image it may sign. The iX key
verifies standard images only. Installer images are built by HexOS, not iX,
so they are signed with a HexOS key whose scope is `installer`. Neither kind
of key is accepted for the other kind of image, whatever a manifest says.

**Release blocker:** the prod HexOS installer key does not exist yet,
and `hexos-signing-keys.ts` ships with no key in the `installer` scope. Until
one is added there and an imager release carries it, every installer image is
refused with "not signed by a trusted key" and the download dialog offers the
standard image. Do not list `installer` entries in the production manifest
before that release is out.

#### Installer key: what is pinned and how it rotates

The installer key is an OpenPGP primary key kept offline, with a signing
subkey that the image build uses. The subkey has an expiry and is replaced
every year or two. The imager pins the **primary** key, by its full
fingerprint in `hexos-signing-keys.ts`, with the armored public key as it was
when the imager was built.

There are two HexOS installer signing keys, one per environment. A published
imager pins only the **prod** primary. The staging key is trusted by no
published build: engineers test a staging image with a development run
(`npm start`) and `HEXOS_DEV_INSTALLER_KEY_FILE` naming the staging public
key. The procedure for both keys and for publishing images is the platform
repo's runbook, `_knowledge/operations/installer-images.md` in
hexos-platform. That runbook is the authority; this section only says what
the imager does.

- A signature made by a signing subkey of a pinned primary is accepted. The
  primary must have signed the subkey's binding, and the subkey must have
  signed back.
- The copy of the key built into a shipped imager cannot know a subkey made
  later. So the image build publishes the signer's current public key beside
  each installer image at `<url>.key` (and `<fallbackUrl>.key`), armored or
  binary. The imager fetches it for installer images only and uses it only
  when its primary fingerprint is a pinned one. It can add to the pinned key
  and nothing else: a new subkey counts only with a binding signature from
  the pinned primary. Anyone can publish a key file, but only the offline
  primary can make a subkey the imager accepts. The key that verified is
  saved beside the download as `<name>.key`, so a verified copy is reused
  without the network.
- **A new subkey needs no imager release.** A new primary does.
- A published image and its `.gpg` are never replaced in place. The one
  published file that may be replaced in place is the `.key` file. An image
  that needs a new signature, for example before its subkey expires, is
  built again under a new name, and the release list is pointed at the new
  name.
- An expired subkey is refused, checked against the computer's clock, and so
  is an expired or revoked primary. This is stricter than the iX key, whose
  expiry is not enforced because its copy cannot be refreshed. A computer
  whose clock is far wrong is offered the standard image.
- A revoked subkey is refused when the revocation is in the published key or
  in the copy built into the imager. Revocations from both copies are kept,
  so one that shipped in an imager cannot be undone by publishing an older
  key. Someone who controls the download host can publish an older key that
  lacks a new revocation, so a revocation only binds every imager once an
  imager release carries it. Until then the subkey's expiry is the limit.
  That is the reason to keep subkey lifetimes short.
- More than one installer primary can be pinned at once, for the changeover
  from one primary to the next. Each takes its own published key.
- A key file that cannot be reached is a download failure the user can
  retry. A missing or oversized one is ignored, and the built-in copy
  verifies what it can.

Release checklist for the installer key, as far as the imager is concerned
(the runbook named above has the procedure):

1. First key: add the **prod** primary's armored public key and fingerprint
   to `TRUSTED_SIGNING_KEYS` with `scope: 'installer'`, and update the two
   tests that assert the pinned list. The staging primary is never added.
2. Release candidate: before the public release list names an installer
   image, test the candidate imager against the prod image through a private
   release list given with `HEXOS_MANIFEST_URL`. Ship the imager release
   before any `installer` entry is listed publicly.
3. Every installer image: upload the image, its `.gpg` signature made by the
   current subkey and the current public key as `.key` to every mirror, then
   point the release list at it.
4. Subkey rotation: add the new subkey to the primary, publish the updated
   public key by replacing the `.key` beside every listed installer image,
   and sign new images with the new subkey. Before the old subkey expires,
   build every installer image the release list still names again under a
   new name, signed with the new subkey, and point the release list at the
   new names. A signature from an expired subkey is refused, and a published
   image or `.gpg` is never replaced to fix that. No imager release is
   needed.
5. Subkey compromise: revoke the subkey, publish the updated key, build the
   listed images again under new names signed with a new subkey, point the
   release list at them, and ship an imager release whose built-in copy of
   the key carries the revocation.
6. Primary rotation: pin the new prod primary beside the old one in an
   imager release, wait for it to reach users, move the image build to a
   subkey of the new primary, then remove the old primary in a later
   release.

What this proves is that iXsystems signed the exact file. Someone who can
change the manifest, the storage bucket or DNS cannot get a file accepted
that iX did not sign, because they cannot produce the signature. It does not
prove the file is the release the manifest names. The same person could
still point an entry at a different image that carries a genuine iX
signature: an older HexOS ISO, or anything else signed with that key. Two
things narrow that. Signatures made before `OLDEST_ACCEPTED_SIGNATURE` in
`hexos-signing-keys.ts` (2024-11-01, before the first HexOS ISO) are refused.
The download dialog lets users pick any version the manifest lists, so that
date has to stay behind the oldest listed image; raise it in an imager
release when old versions are retired. The ISOs carry no cheap HexOS marker
to check (their volume label is the generic `ISOIMAGE`), so a stock image
signed after that date cannot be told apart from a HexOS one here.

- If no signature is published for an image, the download is refused before
  any of the ISO is fetched, with a message that the signature is not
  available yet.
- If the signature is not a signature, was made by another key, uses a weak
  hash, or does not match the file, the download is refused with a "could
  not be verified" message and the `.part` file is deleted. Every signature
  found at `<url>.gpg` and `signatureUrl` is tried before giving up.
- A copy already in Downloads that fails either check is not used. The app
  downloads a fresh copy, verifies it and replaces the old one.
- If the signature cannot be fetched because of a network or server error,
  that is an ordinary download failure and the user can retry.
- No manifest field or setting turns verification off. `signatureUrl` can
  only add a location.
- The built-in copy of the key cannot be refreshed, and iX extends the key's
  expiry from time to time, so the key's expiry date is not enforced. A
  revoked key or one with an invalid self-signature is rejected. Trusting a
  new key means adding it to `hexos-signing-keys.ts` and shipping a new
  imager release, so do that before the first ISO signed with it.
- The manifest, the ISO, the signature and every redirect on the way to them
  must be `https`. For a local release server during development, set
  `HEXOS_ALLOW_INSECURE_HTTP=1` in the environment to allow `http`.
  Signatures are still checked.
- To test a staging installer image, or one you built and signed yourself,
  run the app with `npm start` and set `HEXOS_DEV_INSTALLER_KEY_FILE` in the
  environment to a file holding one armored OpenPGP public key, such as the
  staging public key. That key is trusted for
  installer images only, beside any built-in installer key, and it never
  widens what a standard image accepts. A file that is missing, too large,
  not a key or a private key fails the installer download with a message
  naming the variable.

  The variable adds a trust root, so it works in a development run only. A
  release build ignores it entirely and logs one line at sidecar start,
  "ignored in release builds", if it is set. The gate is a constant fixed
  when the sidecar is built, not anything read at run time:
  `lib/shared/hexos-build-setting.ts` says `release`, and the sidecar build
  in `forge.sidecar.ts` rewrites the compiled copy to `development` only when
  it runs under `npm start` (`sidecar-build-setting.ts`), before `pkg` packs
  the sources into `etcher-util`. `npm run package` and `npm run make`, which
  the release workflow uses, leave it at `release`, and a build that skips
  the step gets `release` too. No environment variable, `NODE_ENV` or file
  beside the executable can change it in a shipped binary.

Known limits:

- A program already running as the user, with write access to the Downloads
  folder, can swap the file between verification and flashing. This check
  does not address that.
- If iX revokes the key after an imager release, that release keeps trusting
  it until an imager update removes it.
- The `.gpg` location is derived from the URL in the manifest, not from the
  URL the download was finally redirected to.
- A signature's date is not compared with the computer's clock, so a
  signature dated in the future is accepted. The date is covered by the
  signature and cannot be forged, and rejecting it would fail good images on
  machines with a wrong clock.

`npm run test:hexos-image` runs the tests for this flow and for the
installer code: the manifest, the signature scopes, the slot finder, the
code, the deep link and a real etcher-sdk flash to a file with verification.
The release workflow runs them in its Linux job. Set
`HEXOS_TEST_INSTALLER_ISO` to the path of a real installer image to also run
the tests that find its slot and flash it to a file on both paths. With
`HEXOS_TEST_FILLED_ISO` set as well, to the same image carrying the code
`K7Q2-M9XD-4TPR` written by the image build's own tool, the flashed file
must be byte-identical to it.

`node scripts/flash-to-file <installer.iso> <out.iso> [--code XXXX-XXXX-XXXX]`
flashes an installer image to a file through the same code the sidecar uses
for a drive, with the code in the slot and the SDK's verification, and
prints the code and the link. It needs no root and no drive, and exits
non-zero on any failure. `--no-trim` takes the plain stream path in place of
the default trimmed one. It refuses to overwrite an existing file.

## Supported Operating Systems

- Linux; most distros; Intel 64-bit.
- Windows 10 and later; Intel 64-bit.
- macOS 13.5 (Ventura) and later; both Intel and Apple Silicon. HexOS Imager
  2.1.6 remains available for macOS 11 to 13.4.

## Development

Requirements: Node.js 24.x and Python 3.

```sh
npm ci           # install dependencies
npm start        # run in development
npm run package  # build the app bundle for this platform
npm run make     # build installers (DMG/Squirrel/deb/rpm/zip)
npm run lint     # balena-lint + prettier
```

The privileged writer runs in a separate "sidecar" binary built from
`lib/util/` via `@yao-pkg/pkg`; the Electron renderer drives it over a local
WebSocket API (see `lib/gui/app/modules/api.ts`).

## Upstream

This fork tracks [balena-io/etcher](https://github.com/balena-io/etcher)
(`upstream` remote). The flashing engine is
[etcher-sdk](https://github.com/balena-io-modules/etcher-sdk).

## License

Etcher is free software and remains licensed under the
[Apache License 2.0](https://github.com/balena-io/etcher/blob/master/LICENSE).
"Etcher" and "balena" are trademarks of Balena Ltd; this fork is rebranded as
HexOS Imager and is not affiliated with or endorsed by Balena.
