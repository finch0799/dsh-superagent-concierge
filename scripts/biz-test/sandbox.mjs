/**
 * Isolated test sandbox + Fixture Git repository + Real DSH Host lifecycle controller.
 *
 * Guarantees zero interference with the developer's `~/.dsh/`, global settings, or real repositories:
 * every run creates a fresh temp directory with its own `DSH_HOME`, `stateDir`, `dropDir`, dynamic port,
 * and self-contained fixture Git repository.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(HERE, '..', '..')

/** Finds a free local TCP port. */
export async function findFreePort(preferred = 0) {
  return await new Promise((resolvePort, rejectPort) => {
    const srv = createServer()
    srv.unref()
    srv.once('error', () => {
      if (preferred !== 0) {
        findFreePort(0).then(resolvePort, rejectPort)
      } else {
        rejectPort(new Error('Failed to bind an ephemeral loopback port'))
      }
    })
    srv.listen(preferred, '127.0.0.1', () => {
      const addr = srv.address()
      const p = typeof addr === 'object' && addr ? addr.port : preferred
      srv.close(() => resolvePort(p))
    })
  })
}

/**
 * Resolves the Node 24+ binary, `boot.mjs`, and bundle directory.
 * Prefers the packed portable runtime when present so Node 22 dev hosts can still run DSH 0.2.2+ live.
 */
export function resolveRuntimePaths(options = {}) {
  const targetDir = process.platform === 'win32'
    ? 'Superagent-Studio-win-x64'
    : process.platform === 'linux'
      ? 'Superagent-Studio-linux-x64'
      : `Superagent-Studio-${process.platform}-${process.arch}`
  const portableRuntime = process.env.BIZ_TEST_PORTABLE_RUNTIME
    ? resolve(process.env.BIZ_TEST_PORTABLE_RUNTIME)
    : join(REPO_ROOT, 'desktop', 'dist', targetDir, 'runtime')
  const portableNode = join(portableRuntime, process.platform === 'win32' ? 'node.exe' : 'node')
  const portableBoot = join(portableRuntime, 'boot.mjs')
  const portableBundle = join(portableRuntime, 'bundle')
  const portableDshPkg = join(portableRuntime, 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')

  const usePortableBundle = Boolean(options.portable)
  const hasPortableRuntime = existsSync(portableNode) && existsSync(portableBoot) && existsSync(portableDshPkg)

  const nodeBin = process.env.BIZ_TEST_NODE
    || (hasPortableRuntime ? portableNode : process.execPath)

  const bootScript = hasPortableRuntime
    ? portableBoot
    : join(REPO_ROOT, 'desktop', 'scripts', 'boot.mjs')

  const bundleDir = usePortableBundle && existsSync(join(portableBundle, 'package.json'))
    ? portableBundle
    : REPO_ROOT

  let dshVersion = 'unknown'
  if (existsSync(portableDshPkg)) {
    try { dshVersion = JSON.parse(readFileSync(portableDshPkg, 'utf8')).version ?? 'unknown' } catch { /* ignore */ }
  } else {
    try {
      const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
      dshVersion = pkg.devDependencies?.['@deepseek-ai/dsh-agent'] ?? pkg.engines?.dsh ?? 'unknown'
    } catch { /* ignore */ }
  }

  let nodeVersion = process.version
  try {
    const out = execFileSync(nodeBin, ['-v'], { encoding: 'utf8', timeout: 5000 }).trim()
    if (out) nodeVersion = out
  } catch { /* ignore */ }

  return {
    nodeBin,
    bootScript,
    bundleDir,
    runtimeDir: hasPortableRuntime ? portableRuntime : dirname(bootScript),
    hasPortableRuntime,
    usePortableBundle,
    dshVersion,
    nodeVersion,
  }
}

/**
 * Creates a clean, self-contained fixture Git repository on branch `main`:
 * - `src/app.mjs` (clean JS module; `node --check` verifies syntax in <50ms)
 * - `package.json` + `package-lock.json` containing `lodash@4.17.15` (for CVE inventory tests)
 * - `node_modules/` marker directory + pure-node `typecheck` script for project-level verify checks
 */
export function createFixtureRepo(dir) {
  mkdirSync(join(dir, 'src'), { recursive: true })
  mkdirSync(join(dir, 'node_modules', 'lodash'), { recursive: true })

  writeFileSync(join(dir, 'src', 'app.mjs'), [
    "export const version = '1.0.0'",
    'export function greet(name) { return `Hello, ${name}!` }',
    '',
  ].join('\n'), 'utf8')

  writeFileSync(join(dir, 'README.md'), '# Biz Test Fixture Repo\n\nDeterministic repository for Superagent E2E testing.\n', 'utf8')

  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'biz-test-fixture',
    version: '1.0.0',
    type: 'module',
    scripts: {
      typecheck: 'node --check src/app.mjs',
    },
    dependencies: {
      lodash: '4.17.15',
    },
  }, null, 2) + '\n', 'utf8')

  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({
    name: 'biz-test-fixture',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: {
      '': {
        name: 'biz-test-fixture',
        version: '1.0.0',
        dependencies: { lodash: '4.17.15' },
      },
      'node_modules/lodash': {
        version: '4.17.15',
      },
    },
  }, null, 2) + '\n', 'utf8')

  writeFileSync(join(dir, 'node_modules', 'lodash', 'package.json'), JSON.stringify({ name: 'lodash', version: '4.17.15' }) + '\n', 'utf8')
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\n', 'utf8')

  const git = args => execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Biz Test',
      GIT_AUTHOR_EMAIL: 'biz-test@example.local',
      GIT_COMMITTER_NAME: 'Biz Test',
      GIT_COMMITTER_EMAIL: 'biz-test@example.local',
    },
  })
  git(['init', '-b', 'main'])
  git(['config', 'user.name', 'Biz Test'])
  git(['config', 'user.email', 'biz-test@example.local'])
  git(['add', '.'])
  git(['commit', '-m', 'chore: initial fixture commit'])
}

/**
 * Writes a deterministic multi-model `cordis.patch.yml` (pointing at our Fake OpenAI Server)
 * into `<dataDir>/dsh/profiles/superagent/cordis.patch.yml`.
 */
export function writeSandboxPatchYaml(dataDir, fakeBaseURL, models = ['fake-default', 'fake-eval', 'fake-worker']) {
  const dshHome = join(dataDir, 'dsh')
  const profileDir = join(dshHome, 'profiles', 'superagent')
  const stateDir = join(dataDir, 'state')
  const chatDir = join(dataDir, 'chat')
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(chatDir, { recursive: true })

  // Note: do NOT start with `# Auto-generated by Superagent Studio` so boot.mjs preserves our custom multi-model list verbatim.
  const yaml = [
    '# Biz-Test isolated DSH profile patch',
    '- id: dsh-superagent',
    '  config:',
    `    stateDir: ${JSON.stringify(stateDir)}`,
    '',
    '- id: dsh-superagent-github',
    '  disabled: true',
    '',
    '- id: dsh-superagent-chat',
    '  disabled: false',
    '',
    '- id: dsh-superagent-concierge-panel',
    '  disabled: false',
    '  config:',
    `    dropDir: ${JSON.stringify(chatDir)}`,
    '    sender: operator',
    '    conversation: main',
    '',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      bizfake:',
    '        displayName: "Biz Fake LLM"',
    '        apiKeyEnv: CUSTOM_API_KEY',
    '        api: openai-completions',
    `        baseURL: ${JSON.stringify(fakeBaseURL)}`,
    '        defaultContextWindow: 128000',
    '        defaultMaxTokens: 8192',
    '        defaultInput: [ text, image ]',
    '        models:',
    ...models.flatMap(id => [
      `          - id: ${JSON.stringify(id)}`,
      `            name: ${JSON.stringify(id)}`,
    ]),
    '',
    '- id: agent-default-model',
    '  config:',
    '    provider: bizfake',
    `    model: ${JSON.stringify(models[0])}`,
    '',
  ].join('\n')

  writeFileSync(join(profileDir, 'cordis.patch.yml'), yaml, 'utf8')
  return { dshHome, profileDir, stateDir, chatDir }
}

/**
 * Creates and manages an isolated Superagent Studio instance for live business tests.
 */
export async function createSandbox(options = {}) {
  const runtime = resolveRuntimePaths(options)
  const rootDir = mkdtempSync(join(tmpdir(), 'dsh-superagent-biz-'))
  const dataDir = join(rootDir, 'data')
  const workspaceDir = join(rootDir, 'workspace')
  mkdirSync(dataDir, { recursive: true })
  createFixtureRepo(workspaceDir)

  const fakeBaseURL = options.fakeBaseURL
  const apiKey = options.apiKey ?? 'biz-test-studio-key-12345'
  const models = options.models ?? ['fake-default', 'fake-eval', 'fake-worker']
  const paths = writeSandboxPatchYaml(dataDir, fakeBaseURL, models)

  // Write studio.env with our Fake OpenAI API key
  writeFileSync(join(dataDir, 'studio.env'), [
    '# Biz-Test Studio Env',
    'SUPERAGENT_PROVIDER=custom',
    `CUSTOM_BASE_URL=${fakeBaseURL}`,
    `CUSTOM_API_KEY=${apiKey}`,
    `SUPERAGENT_DEFAULT_MODEL=${models[0]}`,
    '',
  ].join('\n'), 'utf8')

  let port = await findFreePort(0)
  let child = null
  const stdoutChunks = []
  const stderrChunks = []

  async function start(startOpts = {}) {
    if (child && child.exitCode === null) return { port, bootMs: 0 }
    if (startOpts.newPort) port = await findFreePort(0)
    const startedAt = Date.now()
    stdoutChunks.length = 0
    stderrChunks.length = 0

    const env = {
      ...process.env,
      DSH_SUPERAGENT_DATA_DIR: dataDir,
      DSH_SUPERAGENT_BUNDLE_DIR: runtime.bundleDir,
      DSH_SUPERAGENT_PORT: String(port),
      LANG: 'C',
      LC_ALL: 'C',
      ...(startOpts.extraEnv ?? {}),
    }

    if (startOpts.stripGlobalPath) {
      // Simulate a zero-global-Node/pnpm host by keeping only system32 + git + bundled runtime in PATH
      const sysDirs = process.platform === 'win32'
        ? [process.env.SystemRoot ? join(process.env.SystemRoot, 'System32') : 'C:\\Windows\\System32']
        : ['/usr/bin', '/bin']
      env.PATH = [runtime.runtimeDir, ...sysDirs].join(process.platform === 'win32' ? ';' : ':')
    }

    child = spawn(runtime.nodeBin, [runtime.bootScript], {
      cwd: runtime.runtimeDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    let readyInfo = null
    let bootError = null

    const readyPromise = new Promise((resolveReady, rejectReady) => {
      const timeout = setTimeout(() => {
        rejectReady(new Error(`Boot timed out after ${startOpts.timeoutMs ?? 60_000}ms.\nSTDOUT:\n${stdoutChunks.join('')}\nSTDERR:\n${stderrChunks.join('')}`))
      }, startOpts.timeoutMs ?? 60_000)

      child.stdout.on('data', buf => {
        const text = buf.toString('utf8')
        stdoutChunks.push(text)
        const m = /SUPERAGENT_READY\s+(.+)/.exec(text)
        if (m) {
          const payload = m[1].trim()
          try {
            readyInfo = JSON.parse(payload)
          } catch {
            readyInfo = { url: payload, port }
          }
          clearTimeout(timeout)
          resolveReady(readyInfo)
        }
      })
      child.stderr.on('data', buf => {
        const text = buf.toString('utf8')
        stderrChunks.push(text)
        if (text.includes('SUPERAGENT_ERROR')) {
          bootError = text
        }
      })
      child.once('exit', code => {
        if (!readyInfo) {
          clearTimeout(timeout)
          rejectReady(new Error(`DSH host exited early (code=${code}).\n${bootError ?? ''}\nSTDOUT:\n${stdoutChunks.join('')}\nSTDERR:\n${stderrChunks.join('')}`))
        }
      })
    })

    await readyPromise
    const actualPort = Number(readyInfo?.port) || (readyInfo?.url ? Number(new URL(readyInfo.url).port) : 0) || port
    port = actualPort
    // Wait briefly until /orchestrator/api/state is also answering 200 (runtime setup finished)
    const apiDeadline = Date.now() + 20_000
    while (Date.now() < apiDeadline) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/orchestrator/api/state`, {
          headers: { 'x-orchestrator-request': '1' },
          signal: AbortSignal.timeout(2000),
        })
        if (r.status === 200) break
      } catch { /* retry */ }
      await new Promise(r => setTimeout(r, 150))
    }

    return { port, bootMs: Date.now() - startedAt, readyUrl: readyInfo?.url ?? `http://127.0.0.1:${port}/concierge` }
  }

  async function stop() {
    if (!child) return
    const proc = child
    child = null
    if (proc.exitCode === null && proc.pid) {
      try {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 6000 })
        } else {
          proc.kill('SIGTERM')
        }
      } catch { /* ignore */ }
      await new Promise(resolveExit => {
        const t = setTimeout(resolveExit, 4000)
        proc.once('exit', () => { clearTimeout(t); resolveExit() })
      })
    }
  }

  async function http(method, path, body, extraHeaders = {}) {
    const isOrch = path.startsWith('/orchestrator/api')
    const headers = {
      ...(isOrch ? { 'x-orchestrator-request': '1' } : { 'x-concierge-request': '1' }),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...extraHeaders,
    }
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    })
    const text = await res.text()
    let data = null
    try { data = JSON.parse(text) } catch { data = text }
    return { status: res.status, headers: res.headers, data, text }
  }

  async function waitUntil(checkFn, timeoutMs = 30_000, intervalMs = 200, label = 'condition') {
    const deadline = Date.now() + timeoutMs
    let lastError = null
    while (Date.now() < deadline) {
      try {
        const result = await checkFn()
        if (result) return result
      } catch (err) {
        lastError = err
      }
      await new Promise(r => setTimeout(r, intervalMs))
    }
    throw new Error(`Timed out waiting for ${label} (${timeoutMs}ms)${lastError ? `: ${lastError.message}` : ''}`)
  }

  function cleanup(keep = false) {
    if (keep) return
    try { rmSync(rootDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  return {
    rootDir,
    dataDir,
    workspaceDir,
    ...paths,
    runtime,
    apiKey,
    get port() { return port },
    get baseUrl() { return `http://127.0.0.1:${port}` },
    start,
    stop,
    async restart(opts = {}) {
      await stop()
      return await start(opts)
    },
    http,
    waitUntil,
    readLogs: () => ({ stdout: stdoutChunks.join(''), stderr: stderrChunks.join('') }),
    copyStateFrom(srcDir) {
      cpSync(srcDir, paths.stateDir, { recursive: true, force: true })
    },
    cleanup,
  }
}
