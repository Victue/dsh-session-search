/**
 * Loader entry for the host half.
 *
 * The Harness loads plugin rows through Node's ESM loader, which caches both the
 * resolved package entry and the module it produced for the lifetime of the Host
 * process. Re-activating a row therefore re-runs the cached module, so a fix on disk
 * cannot be observed without restarting the app.
 *
 * This entry keeps a stable module URL and loads the implementation through an
 * mtime-keyed query, so editing `host.js` takes effect on the next activation. The
 * `inject` list must live here: Cordis reads it from the entry module, not from the
 * dynamically imported one.
 */

import { statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const name = 'session-search'

/** `connection` supplies the RPC channel registry this plugin serves on. `webServer` is
 * listed too because `rpc.handle` registers its HTTP route on the reading context and
 * throws unless `webServer` is already active — without it a cold boot can activate this
 * plugin before the web server exists, the registration throws, and the path falls through
 * to the static resource (which answers POST with HTTP 405). */
export const inject = ['connection', 'webServer']

export async function apply(ctx, config = {}) {
  const url = new URL('./host.js', import.meta.url)
  try {
    url.searchParams.set('v', String(statSync(fileURLToPath(url)).mtimeMs))
  } catch {
    /* fall back to the bare URL when the implementation cannot be stat'ed */
  }
  const implementation = await import(url.href)
  return implementation.apply(ctx, config)
}
