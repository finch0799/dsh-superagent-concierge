/** Resolves packaged asset paths from either the source tree or the compiled lib/ output. */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The bundle ships under more than one package name (`dsh-superagent` upstream, `dsh-superagent-concierge` here),
 * so the walk up looks for the family rather than one exact string.
 */
const isThisPackage = (name: string | undefined): boolean => typeof name === 'string' && /^dsh-superagent(?:-|$)/.test(name)

let cached: string | undefined
export function packageRoot(): string {
  if (cached) return cached
  let directory = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 6; depth++) {
    const manifest = join(directory, 'package.json')
    if (existsSync(manifest)) {
      try { if (isThisPackage((JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string }).name)) return cached = directory }
      catch { /* A foreign package.json on the way up is not this package. */ }
    }
    directory = dirname(directory)
  }
  throw new Error('dsh-superagent package root not found')
}
/** Resolve a packaged path; an absolute part restarts the lookup, as `resolve` does, so a caller can reach any file. */
export const packagePath = (...parts: string[]): string => resolve(packageRoot(), ...parts)
