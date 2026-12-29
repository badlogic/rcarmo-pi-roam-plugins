# File revision guard

Use `readRevisionText` and `createFileRevisionGuard` in a server facet that opens and saves bounded UTF-8 workspace files with optimistic revision checks. Each plugin still owns caller admission, live `placeReachNow` checks, pre- and post-canonicalisation suffix checks, format parsing and the write call itself.

## Adopt it

Create one `createFileRevisionGuard()` instance per server facet so concurrent holds share the same in-flight target set. Re-check the caller's live machine reach and canonical path with `reachablePath` on every read and save before calling the helper:

```ts
import {
    createFileRevisionGuard,
    fileRevision,
    readRevisionText,
} from "../../shared/file-revision/server.ts";

const saves = createFileRevisionGuard();

const opened = await readRevisionText(host.env, canonicalPath, MAX_BYTES, ctx);
// Later, after re-checking Use access, canonicalPath, suffix and format:
const encoded = new TextEncoder().encode(nextContent);
const saved = await saves.checkAndWrite({
    env: host.env,
    path: canonicalPath,
    expectedRevision,
    maxBytes: MAX_BYTES,
    ctx,
    write: async () => {
        const res = await host.env.writeFile(canonicalPath, encoded, ctx);
        if (!res.ok) throw new Error(res.error.message);
        return fileRevision(canonicalPath, encoded);
    },
});
```

- `readRevisionBytes` and `readRevisionText` open regular files with `{ noFollow: true }`, close the reader on every exit path, return `undefined` for `not_found`, and reject files that exceed `maxBytes` or change size or modification time mid-read.
- `decodeStrictUtf8` rejects NUL bytes and malformed UTF-8 while keeping a leading UTF-8 byte-order mark (`ignoreBOM: true`) and exact `\r\n` or `\n` line endings intact.
- `fileRevision` hashes `canonicalPath + "\0" + rawBytes` with SHA-256 so identical bytes at different targets never share a revision token.
- `checkAndWrite` keys in-flight writes by `${env.id}\0${canonicalPath}`, returns `{ ok: false, reason: "busy" | "missing" | "stale" }` without creating missing files or parent folders, and releases the slot in `finally`.

## Limitations

`ExecutionEnv.writeFile` has no kernel-level compare-and-swap or `O_NOFOLLOW` flag. `checkAndWrite` serialises saves inside the service and re-reads the opened regular file immediately before `write`, but an external process can still modify or replace the path between that check and `writeFile`. This helper is not an authorisation boundary.

Run [`file-revision.test.ts`](file-revision.test.ts) with `bun run test:repo`, and test each consuming plugin's server boundary independently.
