"use strict";

// Local compatibility adapter: exposes genuine tar 8 with the stream extraction form
// that upstream node-gyp 12 still calls (see node-gyp/lib/install.js). It exists only
// so sqlite3's node-gyp build chain no longer resolves the vulnerable tar 7 line.
//
// SCOPE AND SAFETY LIMITS — read before reusing this module:
// - Do NOT use this adapter for arbitrary, untrusted or large archives. The stream form
//   buffers the WHOLE archive in memory (`chunks` then `Buffer.concat`) and only starts
//   extraction in `final()`. That is acceptable for node-gyp's small, checksum-verified
//   node header tarball and is not a safe general-purpose streaming extractor.
// - Extraction itself is tar 8's own implementation (`tar-real`), so path traversal,
//   absolute-path stripping, symlink/hardlink escape and archive-type handling are the
//   upstream tar 8 protections. This file only translates the call shape.
// - tar 8 invokes `filter(path, entry)` on the PRE-strip entry path, whereas tar 7 used
//   the post-strip path. node-gyp's filter is extension-based (`.h`/`.gypi`), so the
//   difference does not affect it, but it is not byte-for-byte tar 7 emulation.
// - The local package.json reports version 8.0.2 to satisfy node-gyp's dependency range
//   and to keep `npm ls`/audit meaningful; the wrapper code here is project code, while
//   the extraction code it re-exports is the real registry tar 8.0.2 build.
// - Re-validate this adapter (and re-run the archive safety tests) whenever sqlite3,
//   node-gyp or tar is upgraded, and remove it once node-gyp adopts tar 8's API.
const tar = require("tar-real");
const { Writable } = require("node:stream");

function extract(options = {}, ...args) {
  if (args.length > 0 || options.file || options.input) {
    return tar.extract(options, ...args);
  }

  const chunks = [];
  return new Writable({
    write(chunk, encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      callback();
    },
    final(callback) {
      try {
        tar.extract({ ...options, input: Buffer.concat(chunks) }).then(
          () => callback(),
          (error) => callback(error),
        );
      } catch (error) {
        callback(error);
      }
    },
  });
}

module.exports = {
  ...tar,
  extract,
  x: extract,
};
