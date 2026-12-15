#!/usr/bin/env node
/**
 * Packs a 100% standalone green portable runtime for Superagent Studio (Windows & Linux).
 *
 * Usage:
 *   node desktop/scripts/pack-runtime.mjs --portable-out <dir> [--bin <tauri-binary>] [--with-dsh] [--dsh-version 0.2.2-rc.5] [--dsh-dir <path>] [--skip-build]
 *
 * Portable folder layout (`--portable-out <dir>`):
 *   <dir>/
 *     superagent-studio(.exe)   (copied when --bin is passed or target/release binary exists)
 *     portable.flag             (activates self-contained <dir>/data/ storage — zero conflict with ~/.dsh)
 *     LICENSE                   (project MIT license and upstream attribution)
 *     THIRD_PARTY_NOTICES.txt   (bundled third-party open-source notices)
 *     data/                     (chat history, SQLite, memory, .env, isolated DSH_HOME live here)
 *     runtime/
 *       node(.exe)              (bundled Node 24+ with built-in node:sqlite)
 *       boot.mjs                (cross-platform launcher + auto profile bootstrap)
 *       bundle/                 (dsh-superagent-concierge production bundle)
 *       dsh/                    (self-contained MIT-licensed @deepseek-ai/dsh host runtime)
 */
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const DEFAULT_DSH_VERSION = '0.2.2-rc.5'

const args = process.argv.slice(2)
const flag = name => args.includes(name)
const opt = name => {
  const idx = args.indexOf(name)
  return idx >= 0 ? args[idx + 1] : undefined
}

const portableOut = opt('--portable-out') ? resolve(opt('--portable-out')) : undefined
const outDir = portableOut
  ? join(portableOut, 'runtime')
  : resolve(opt('--out') || join(ROOT, 'desktop', 'src-tauri', 'resources', 'runtime'))
const explicitBin = opt('--bin') ? resolve(opt('--bin')) : undefined
const skipBuild = flag('--skip-build')
const dshDir = opt('--dsh-dir') ? resolve(opt('--dsh-dir')) : undefined
const dshVersion = opt('--dsh-version') || DEFAULT_DSH_VERSION
const installDsh = flag('--with-dsh') && !flag('--no-dsh')
const explicitNode = opt('--node-exe') ? resolve(opt('--node-exe')) : undefined
const copyNode = !flag('--no-node')

function run(cmd, cmdArgs, cwd = ROOT) {
  execFileSync(cmd, cmdArgs, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd),
  })
}

console.log('[pack-runtime] Root:', ROOT)
console.log('[pack-runtime] Output:', outDir)

if (!skipBuild) {
  console.log('[pack-runtime] Building dsh-superagent-concierge bundle...')
  run(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', ['build'])
}

if (!existsSync(join(ROOT, 'lib', 'index.js'))) {
  throw new Error('Missing lib/index.js — run `pnpm build` first (or omit --skip-build).')
}

rmSync(outDir, { recursive: true, force: true })
const bundleOut = join(outDir, 'bundle')
mkdirSync(bundleOut, { recursive: true })

// 1. Copy launcher
cpSync(join(HERE, 'boot.mjs'), join(outDir, 'boot.mjs'))

// 2. Copy bundle runtime artifacts
const copyList = ['lib', 'assets', 'prompts', 'skills', 'locale', 'cordis.patch.yml', 'package.json']
for (const rel of copyList) {
  const src = join(ROOT, rel)
  if (existsSync(src)) cpSync(src, join(bundleOut, rel), { recursive: true })
}

// 3. Copy runtime dependencies (`dependencies` + all transitive deps) cleanly dereferenced from pnpm/npm node_modules (works 100% offline!).
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const prodDeps = Object.keys(pkg.dependencies || {})
if (prodDeps.length && existsSync(join(ROOT, 'node_modules'))) {
  const targetModules = join(bundleOut, 'node_modules')
  mkdirSync(targetModules, { recursive: true })
  const copied = new Set()
  const copyDepTree = (depName, searchDirs) => {
    if (copied.has(depName)) return
    let resolvedDir = null
    for (const base of searchDirs) {
      const candidate = join(base, depName)
      if (existsSync(candidate)) {
        resolvedDir = realpathSync(candidate)
        break
      }
    }
    if (!resolvedDir) {
      throw new Error(`Unable to resolve runtime dependency "${depName}" from ${searchDirs.join(', ')}`)
    }
    copied.add(depName)
    const dest = join(targetModules, depName)
    mkdirSync(dirname(dest), { recursive: true })
    cpSync(resolvedDir, dest, { recursive: true, dereference: true })
    // Follow transitive dependencies: in pnpm, siblings live in the enclosing `.pnpm/<pkg>/node_modules/` directory.
    const depPkgPath = join(resolvedDir, 'package.json')
    if (existsSync(depPkgPath)) {
      const depPkg = JSON.parse(readFileSync(depPkgPath, 'utf8'))
      const nextDeps = Object.keys(depPkg.dependencies || {})
      // For scoped packages (@scope/name), parent node_modules is two levels up; otherwise one level up.
      const enclosingModules = depName.startsWith('@') ? dirname(dirname(resolvedDir)) : dirname(resolvedDir)
      for (const child of nextDeps) {
        copyDepTree(child, [join(resolvedDir, 'node_modules'), enclosingModules, join(ROOT, 'node_modules')])
      }
    }
  }
  for (const dep of prodDeps) copyDepTree(dep, [join(ROOT, 'node_modules')])
  console.log(`[pack-runtime] Bundled ${copied.size} production packages:`, [...copied].join(', '))
}

// 4. Bundle portable Node 24+ binary (native node:sqlite built-in, zero C++ addons needed)
if (copyNode) {
  const nodeSrc = explicitNode || process.execPath
  const nodeDest = join(outDir, process.platform === 'win32' ? 'node.exe' : 'node')
  if (existsSync(nodeSrc)) {
    cpSync(nodeSrc, nodeDest)
    const mb = (statSync(nodeDest).size / (1024 * 1024)).toFixed(1)
    console.log(`[pack-runtime] Bundled Node runtime: ${nodeDest} (${mb} MB)`)
  }
}

// 5. Bundle standalone @deepseek-ai/dsh host (MIT-licensed) so users need ZERO global `dsh` installation.
const dshOut = join(outDir, 'dsh')
let hasDshHost = false
if (dshDir && existsSync(dshDir)) {
  cpSync(dshDir, dshOut, { recursive: true, dereference: true })
  hasDshHost = true
  console.log('[pack-runtime] Bundled DSH host from local directory:', dshDir)
} else if (installDsh) {
  mkdirSync(dshOut, { recursive: true })
  writeFileSync(join(dshOut, 'package.json'), JSON.stringify({
    name: 'superagent-standalone-dsh-host',
    private: true,
    dependencies: { '@deepseek-ai/dsh': dshVersion },
  }, null, 2) + '\n')
  console.log(`[pack-runtime] Installing standalone @deepseek-ai/dsh@${dshVersion} into runtime/dsh...`)
  run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], dshOut)
  hasDshHost = existsSync(join(dshOut, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  console.log('[pack-runtime] Standalone DSH host bundled:', hasDshHost)
}

// 6. Write manifest for diagnostics
writeFileSync(join(outDir, 'manifest.json'), JSON.stringify({
  name: pkg.name,
  version: pkg.version,
  platform: process.platform,
  arch: process.arch,
  nodeVersion: process.version,
  portable: Boolean(portableOut),
  bundledAt: new Date().toISOString(),
  hasDshHost,
  dshVersion: hasDshHost ? dshVersion : null,
}, null, 2) + '\n')

// 7. Assemble ready-to-unzip portable package
if (portableOut) {
  mkdirSync(join(portableOut, 'data'), { recursive: true })
  writeFileSync(join(portableOut, 'portable.flag'), 'portable=1\n', 'utf8')
  // Ship beginner-friendly guides next to the executable so the zip is usable without the repo.
  const guideSources = [
    [join(ROOT, 'desktop', '使用说明.txt'), join(portableOut, '使用说明.txt')],
    [join(ROOT, 'docs', '013-beginner-guide.md'), join(portableOut, '详细使用说明.md')],
  ]
  for (const [src, dest] of guideSources) {
    if (existsSync(src)) {
      cpSync(src, dest)
      console.log(`[pack-runtime] Bundled beginner guide: ${dest}`)
    } else {
      console.log(`[pack-runtime] Note: beginner guide not found at ${src}; skipping.`)
    }
  }
  // Screenshots referenced by `详细使用说明.md` keep the same relative path (`images/beginner-guide/...`) inside the zip.
  const guideImageDir = join(ROOT, 'docs', 'images', 'beginner-guide')
  if (existsSync(guideImageDir)) {
    const imagesDest = join(portableOut, 'images', 'beginner-guide')
    cpSync(guideImageDir, imagesDest, { recursive: true })
    console.log(`[pack-runtime] Bundled beginner guide images: ${imagesDest}`)
  } else {
    console.log(`[pack-runtime] Note: beginner guide images not found at ${guideImageDir}; skipping.`)
  }
  // Ship the project license and third-party notices with every portable package.
  for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.txt']) {
    const src = join(ROOT, name)
    if (!existsSync(src)) throw new Error(`Missing ${name} at ${src}; refusing to assemble a portable package without it.`)
    cpSync(src, join(portableOut, name))
    console.log(`[pack-runtime] Bundled legal notice: ${join(portableOut, name)}`)
  }
  const binName = process.platform === 'win32' ? 'superagent-studio.exe' : 'superagent-studio'
  const cargoTargetDir = process.env.CARGO_TARGET_DIR?.trim()
  const binSrc = explicitBin
    || (cargoTargetDir && existsSync(join(cargoTargetDir, 'release', binName)) ? join(cargoTargetDir, 'release', binName) : null)
    || join(ROOT, 'desktop', 'src-tauri', 'target', 'release', binName)
  if (existsSync(binSrc)) {
    cpSync(binSrc, join(portableOut, binName))
    const mb = (statSync(join(portableOut, binName)).size / (1024 * 1024)).toFixed(1)
    console.log(`[pack-runtime] Copied desktop executable: ${join(portableOut, binName)} (${mb} MB)`)
  } else {
    console.log(`[pack-runtime] Note: compiled binary not found at ${binSrc}; run \`cargo build --release\` in desktop/src-tauri then re-run with --bin.`)
  }
  console.log('[pack-runtime] Done! Standalone green portable package ready at:', portableOut)
} else {
  console.log('[pack-runtime] Done! Portable runtime ready at:', outDir)
}
