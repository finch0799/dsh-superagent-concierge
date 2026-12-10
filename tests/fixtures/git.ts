/** The environment of the git processes the tests start. */
import { execFileSync } from 'node:child_process'
import { GIT_LOCATION } from '../../src/infra/environment.ts'

/**
 * The process environment with `extra`, pinned to the C locale so git diagnostics are English on non-English hosts,
 * and without the variables that tell git which repository to act on (`GIT_LOCATION`):
 * the tests run inside `git rebase --exec` inherit GIT_DIR, and a `git init` there would reinitialize the repository under test.
 */
export const gitEnv = (extra: Record<string, string> = {}): Record<string, string | undefined> =>
  ({ ...process.env, LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C', ...Object.fromEntries(GIT_LOCATION.map(name => [name, undefined])), ...extra })

/**
 * Whether this machine has `git` at all. A Windows image or a bare container can be shipped without it; the tests
 * that start a repository skip themselves there instead of reporting thirty `spawn git ENOENT` failures.
 */
export const hasGit = ((): boolean => {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true } catch { return false }
})()
