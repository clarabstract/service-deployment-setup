// https://github.com/clarabstract/spec-component/blob/v0.3/references/library.md

/**
 * What a key is called on the machine it is kept on: 1 to 64
 * characters, lowercase letters `a` to `z`, digits and hyphens, the
 * first of them a letter. Every such name works on every system.
 * Each account has names of its own.
 */
export type ScriptKeyName = string;

/** The public half of a key, as a JWK with these members only. */
export interface ScriptPublicKey {
  readonly kty: 'EC';
  readonly crv: 'P-256';
  /** The point's coordinates, in base64url: 32 bytes each. */
  readonly x: string;
  readonly y: string;
}

/**
 * What `make-script-key` prints when it has made a key: this object,
 * as JSON on one line, and nothing else on standard output.
 *
 * ```json
 * {"name":"nightly-import","publicKey":{"kty":"EC","crv":"P-256","x":"…","y":"…"}}
 * ```
 *
 * Neither value is a secret. `publicKey` is what goes in the settings
 * of the one service the key is for. What else goes there, such as
 * what the key may do, is up to whoever writes those settings.
 *
 * @spec(partly: "framework-runtime:requirements.deploy.script-keys")
 */
export interface MadeScriptKey {
  readonly name: ScriptKeyName;
  readonly publicKey: ScriptPublicKey;
}

/**
 * Why `make-script-key` made no key, or `openScriptKey` opened none.
 * When more than one applies, it is any one of them.
 *
 * - `key-exists`: this account has a key of that name already, and
 *   `--replace` wasn't given. Only from the command.
 * - `no-key`: this account has no key of that name, or no home
 *   folder. Only from `openScriptKey`.
 * - `no-home`: the account has no home folder, or can't write to it.
 *   Only from the command.
 * - `not-private`: the key isn't shown to be this account's alone.
 *   Someone else owns it or its folder, has a right to either, or can
 *   change what is in the home folder; or one of them is a link; or
 *   the rights can't be set or can't be read, such as on a disk that
 *   keeps none. Who counts as someone else is in
 *   `MakeScriptKeyCommand`.
 * - `synced-or-roaming`: the folder counts as synced or roaming, as
 *   `MakeScriptKeyCommand` says.
 * - `damaged`: what is kept under that name isn't a whole P-256 key.
 *   Only from `openScriptKey`.
 */
export type ScriptKeyRefusal =
  | 'key-exists'
  | 'no-key'
  | 'no-home'
  | 'not-private'
  | 'synced-or-roaming'
  | 'damaged';

/**
 * The command `make-script-key`, which this package installs. It
 * makes a new P-256 key pair with the system's random source, keeps
 * the private half for the account that runs it, and prints the
 * public half. Run it on the machine that will run the script, as the
 * account that will run it.
 *
 *     make-script-key <name> [--replace]
 *
 * It asks nothing and needs no terminal, no browser and nobody logged
 * in, so a scheduled task can run it. It sends nothing anywhere.
 *
 * **Where the private half is.** In the folder `.script-key-tokens`
 * in the home folder of the account that runs it, as the system
 * records that folder: `HOME` and `USERPROFILE` don't move it. No
 * option, variable or setting puts it anywhere else, and none prints
 * or exports it.
 *
 * **Whose it is.** The folder and each key in it belong to that
 * account, and nobody else has any right to them, to read, write or
 * anything else. On Windows, SYSTEM and the Administrators group may
 * own them and have rights as well, and nobody else. On Linux and
 * macOS, no group and no other account has any, by mode or by access
 * list. Neither the folder nor a key is a link. In the home folder
 * itself, only the account can change what is there, besides SYSTEM
 * and Administrators on Windows and root elsewhere. Others may read
 * it. The command makes the folder that way. It never repairs a
 * folder or key that is otherwise: it refuses with `not-private`, and
 * so it does when it can't set the rights or can't read them back,
 * such as on a disk that keeps none. An administrator of the machine
 * can still get round all of this, and so can anything that runs as
 * the account.
 *
 * **Where it refuses to keep one.** The folder counts as synced or
 * roaming when, with links in the path to the home folder followed,
 * it is on a network drive or network file system, in a Windows
 * profile that roams, or inside a folder that OneDrive, Dropbox,
 * Google Drive or iCloud Drive syncs on this machine. It can't
 * recognise any other program that copies files, a backup included.
 *
 * Anything that isn't a local disk counts as synced too. A local disk
 * is: on Windows, a drive the system reports as fixed; on macOS, a
 * volume the system reports as local; on Linux, a file system of type
 * ext2, ext3, ext4, xfs, btrfs, zfs, f2fs, overlay, ecryptfs or
 * tmpfs. Every other file system is refused, a FUSE one on any system
 * included, and so is one whose type it can't read. It can't see a
 * network file system that lies under an overlay or ecryptfs one.
 * Nothing turns this off: a home folder on another file system can't
 * hold a key until its type is added here.
 *
 * **All or nothing.** When it refuses or fails, no new private half
 * is left behind, and a key that was there before is as it was. With
 * `--replace` the old private half can no longer be opened once the
 * new one is kept.
 * Of two runs at once for one new name, both without `--replace`, one
 * makes the key and the other is refused with `key-exists`.
 *
 * Leaves to its callers: putting the public half in the service's
 * settings, and taking it out again to end the key. Replacing a key
 * doesn't end the old one. A script that is still running, or anyone
 * with a copy of the old private half, can sign with it until its
 * public half is out of the service's settings. Until the settings
 * hold the new public half, a script that opens the new key is
 * refused. No option only deletes a key. One that is no longer wanted
 * is ended in the service's settings, and what is left on the machine
 * can then be deleted by hand.
 *
 * @spec(partly: "framework-runtime:requirements.deploy.script-keys")
 */
export interface MakeScriptKeyCommand {
  readonly command: 'make-script-key';
  /** The name, and `--replace` before or after it. */
  readonly arguments: {
    readonly name: ScriptKeyName;
    /** Replaces a key of that name, if there is one. Default: no. */
    readonly '--replace'?: true;
  };
  /** One line of JSON on exit code 0. Nothing on any other. */
  readonly stdout: MadeScriptKey;
  /**
   * Nothing on exit code 0. On 1, one line: the `ScriptKeyRefusal`,
   * a colon, a space and an explanation for a person. On 2 and 3, an
   * explanation only. Never any part of a private half.
   */
  readonly stderr: string;
  /**
   * `0`: the key is made and kept. `1`: refused, for a
   * `ScriptKeyRefusal`. `2`: the arguments are wrong, such as a name
   * that isn't a `ScriptKeyName` or an option it doesn't have. `3`:
   * anything else went wrong, such as a full disk.
   */
  readonly exitCode: 0 | 1 | 2 | 3;
}

/** What a token is for. */
export interface ScriptTokenOptions {
  /**
   * The token's `iss`, exactly as the service's settings have it for
   * this key. A non-empty string.
   */
  readonly issuer: string;
  /**
   * The token's `aud`: the one service it is for, exactly as that
   * service's settings have it. A non-empty string, never a list.
   */
  readonly audience: string;
  /**
   * How long the token lasts, in whole seconds from 1 to 300. No more
   * than the service takes for this key. Default: 60.
   */
  readonly lifetimeSeconds?: number;
}

/**
 * A key that has been opened, ready to sign. The private half can't
 * be read from it: it isn't in any property, nor in what the object
 * prints or turns into as JSON.
 *
 * @spec(partly: "framework-runtime:requirements.deploy.script-keys")
 */
export interface ScriptKey {
  readonly name: ScriptKeyName;
  /**
   * The public half of the key this signs with, the same as
   * `make-script-key` printed when it made the key. It is no secret.
   */
  readonly publicKey: ScriptPublicKey;
  /**
   * Signs a new token for one service. Every call signs another, so
   * call it for each request, and no token has to be kept or renewed.
   * Safe to call concurrently. It reads no file and calls nothing.
   *
   * The token is a JWT in compact form, signed with ES256. Its header
   * holds `alg` and `typ` (`JWT`), and its claims are `iss`, `aud`,
   * `iat` and `exp`, and nothing else. `iat` is the machine's clock
   * in whole seconds, and `exp` is `lifetimeSeconds` later. A clock
   * that is wrong by more than the service allows gets it refused.
   *
   * The token is a credential until it expires, so don't log it.
   *
   * Leaves to the service what the caller may do, and to the caller
   * sending the token.
   *
   * @throws {TypeError} When `issuer` or `audience` isn't a non-empty
   * string, or `lifetimeSeconds` isn't a whole number from 1 to 300.
   * The promise is rejected with it. Whether they match the service's
   * settings can't be checked here: the service refuses the token.
   */
  signToken(options: ScriptTokenOptions): Promise<string>;
}

/**
 * Opens a key this account made with `make-script-key`, on this
 * machine. It asks nothing and needs nobody logged in. Every time, it
 * checks the key, its folder and the home folder against all that
 * `MakeScriptKeyCommand` says under "Whose it is" and "Where it
 * refuses to keep one". So a key others have been given rights to
 * since, one that is a link now, or one whose folder is synced now,
 * is refused, and so is one it can't tell about. It changes nothing
 * on disk. An account with no home folder has no key: `no-key`.
 *
 * What it gives keeps signing with the key as it was when opened, and
 * isn't checked again. A script that is running when its key is
 * replaced goes on with the old one until it opens the key again.
 * Only the service's settings end the old one.
 *
 * @throws {ScriptKeyError} When there is no key it may use, with the
 * reason in `code`. The promise is rejected with it.
 * @throws {TypeError} When `name` isn't a `ScriptKeyName`. The
 * promise is rejected with it.
 *
 * @spec(partly: "framework-runtime:requirements.deploy.script-keys")
 */
export declare function openScriptKey(
  name: ScriptKeyName,
): Promise<ScriptKey>;

/**
 * Why a key couldn't be opened. The message says what to do about it,
 * and never holds any part of a private half. Anything else that goes
 * wrong, such as a disk error, rejects with another error and gives
 * no key.
 *
 * @spec(partly: "framework-runtime:requirements.deploy.script-keys")
 */
export declare class ScriptKeyError extends Error {
  readonly name: 'ScriptKeyError';
  readonly code: Exclude<ScriptKeyRefusal, 'key-exists' | 'no-home'>;
}
