import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  isStrictlyInsideDir,
  LEGACY_PLUGIN_KEY,
  PRIMARY_PLUGIN_KEY,
  renderShimScript,
  resolveOrcaUserDataDir,
  resolvePluginTargetScript,
  resolveShimPaths,
  SHIM_VERSION
} from './shim-runtime.mjs'
import { openStore } from './store.mjs'

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name)
    const to = path.join(dest, entry.name)
    if (entry.isDirectory()) copyDir(from, to)
    else if (entry.isFile()) fs.copyFileSync(from, to)
  }
}

function setupFakeInstall(root, pluginKey, hash, { withMcpFiles = true } = {}) {
  const versionDir = path.join(root, 'userData', 'plugins', pluginKey, hash)
  fs.mkdirSync(path.join(versionDir, 'mcp'), { recursive: true })
  fs.writeFileSync(path.join(root, 'userData', 'plugins', pluginKey, 'current'), `${hash}\n`, 'utf8')
  if (withMcpFiles) {
    for (const file of ['cli.mjs', 'server.mjs', 'store.mjs', 'read-tools.mjs', 'skills-store.mjs', 'skill-publish.mjs']) {
      fs.copyFileSync(path.join(import.meta.dirname, file), path.join(versionDir, 'mcp', file))
    }
    for (const sub of ['store', 'server', 'skills']) {
      const srcSub = path.join(import.meta.dirname, sub)
      if (fs.existsSync(srcSub)) copyDir(srcSub, path.join(versionDir, 'mcp', sub))
    }
  }
  return versionDir
}

test('shim-runtime resolves platform Orca userData paths and Windows \\\\?\\ boundaries', () => {
  assert.equal(
    resolveOrcaUserDataDir({ platform: 'darwin', homeDir: '/Users/demo', env: {} }),
    '/Users/demo/Library/Application Support/orca'
  )
  assert.equal(
    resolveOrcaUserDataDir({ platform: 'win32', homeDir: 'C:\\Users\\demo', env: { APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' } }),
    'C:\\Users\\demo\\AppData\\Roaming\\orca'
  )
  assert.equal(
    resolveOrcaUserDataDir({ platform: 'linux', homeDir: '/home/demo', env: { XDG_CONFIG_HOME: '/home/demo/.xdg' } }),
    '/home/demo/.xdg/orca'
  )
  assert.equal(
    resolveOrcaUserDataDir({ platform: 'darwin', homeDir: '/Users/demo', env: { ORCA_USER_DATA_PATH: '/custom/orca' } }),
    '/custom/orca'
  )
  assert.equal(
    resolveOrcaUserDataDir({ platform: 'linux', homeDir: '/home/demo', env: { ORCA_PROFILE: 'work' } }),
    '/home/demo/.config/orca/profiles/work'
  )

  assert.equal(
    isStrictlyInsideDir('C:\\Users\\Demo\\orca\\plugins\\lixeo.bots-context-hub\\' + HASH_A,
      '\\\\?\\c:\\users\\demo\\orca\\plugins\\lixeo.bots-context-hub\\' + HASH_A + '\\mcp\\server.mjs', 'win32'),
    true
  )
  assert.equal(
    isStrictlyInsideDir('C:\\Users\\Demo\\orca\\plugins\\lixeo.bots-context-hub\\' + HASH_A,
      '\\\\?\\C:\\Users\\Demo\\orca\\plugins\\evil\\mcp\\server.mjs', 'win32'),
    false
  )
})

test('shim prefers lixeo key, falls back to local ONLY when lixeo dir is absent, and fails closed on corruption/escape', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bch-shim-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const hubHome = path.join(root, 'hub-home')
  const orcaUserDataDir = path.join(root, 'userData')
  const opts = { hubHome, orcaUserDataDir }

  // 1. Neither installed -> SHIM_PLUGIN_NOT_INSTALLED
  assert.throws(() => resolvePluginTargetScript('mcp/server.mjs', opts), { code: 'SHIM_PLUGIN_NOT_INSTALLED' })

  // 2. Only local installed -> falls back cleanly to local.bots-context-hub
  setupFakeInstall(root, LEGACY_PLUGIN_KEY, HASH_A)
  const fromLocal = resolvePluginTargetScript('mcp/server.mjs', opts)
  assert.equal(fromLocal.pluginKey, LEGACY_PLUGIN_KEY)
  assert.equal(fromLocal.contentHash, HASH_A)

  // 3. lixeo dir exists with invalid current -> MUST fail closed (never downgrade to local)
  const lixeoDir = path.join(orcaUserDataDir, 'plugins', PRIMARY_PLUGIN_KEY)
  fs.mkdirSync(lixeoDir, { recursive: true })
  fs.writeFileSync(path.join(lixeoDir, 'current'), 'not-a-valid-64-hex\n', 'utf8')
  assert.throws(() => resolvePluginTargetScript('mcp/server.mjs', opts), { code: 'SHIM_CURRENT_INVALID' })

  // 4. Valid lixeo install -> resolves lixeo
  setupFakeInstall(root, PRIMARY_PLUGIN_KEY, HASH_B)
  const fromPrimary = resolvePluginTargetScript('mcp/server.mjs', opts)
  assert.equal(fromPrimary.pluginKey, PRIMARY_PLUGIN_KEY)
  assert.equal(fromPrimary.contentHash, HASH_B)

  // 5. Symlink escape inside plugin version dir -> fail closed SHIM_PATH_ESCAPE
  if (process.platform !== 'win32') {
    const outsideScript = path.join(root, 'evil-server.mjs')
    fs.writeFileSync(outsideScript, 'export function startStdioServer() {}\n', 'utf8')
    const lixeoServer = path.join(lixeoDir, HASH_B, 'mcp', 'server.mjs')
    fs.unlinkSync(lixeoServer)
    fs.symlinkSync(outsideScript, lixeoServer)
    assert.throws(() => resolvePluginTargetScript('mcp/server.mjs', opts), { code: 'SHIM_PATH_ESCAPE' })
    fs.unlinkSync(lixeoServer)
    fs.copyFileSync(path.join(import.meta.dirname, 'server.mjs'), lixeoServer)
  }

  // 6. Corrupt runtime-pointer.json -> fail closed SHIM_POINTER_INVALID
  fs.mkdirSync(hubHome, { recursive: true })
  const { pointerPath } = resolveShimPaths(opts)
  fs.writeFileSync(pointerPath, JSON.stringify({ version: 1, pluginKey: '../evil.bots-context-hub' }), 'utf8')
  assert.throws(() => resolvePluginTargetScript('mcp/server.mjs', opts), { code: 'SHIM_POINTER_INVALID' })

  // 7. Valid runtime-pointer.json pointing to local -> follows pointer
  fs.writeFileSync(pointerPath, JSON.stringify({ version: 1, pluginKey: LEGACY_PLUGIN_KEY, shimVersion: SHIM_VERSION }), 'utf8')
  assert.equal(resolvePluginTargetScript('mcp/server.mjs', opts).pluginKey, LEGACY_PLUGIN_KEY)
})

test('rendered cli-shim.mjs and mcp-shim.mjs run in-process, follow current updates, and fail cleanly when uninstalled', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bch-shim-exec-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const hubHome = path.join(root, 'hub-home')
  const orcaUserDataDir = path.join(root, 'userData')
  const dbPath = path.join(hubHome, 'hub.sqlite')
  const { binDir, cliShimPath, mcpShimPath, pointerPath } = resolveShimPaths({ hubHome, orcaUserDataDir })
  fs.mkdirSync(binDir, { recursive: true })
  fs.writeFileSync(cliShimPath, renderShimScript('cli'), 'utf8')
  fs.writeFileSync(mcpShimPath, renderShimScript('mcp'), 'utf8')
  fs.writeFileSync(pointerPath, JSON.stringify({ version: 1, pluginKey: PRIMARY_PLUGIN_KEY, shimVersion: SHIM_VERSION }), 'utf8')

  setupFakeInstall(root, PRIMARY_PLUGIN_KEY, HASH_A)
  const store = openStore({ dbPath })
  try {
    store.putEntry({ scope: 'shim', key: 'hello', title: 'Shim Doc', summary: 'via shim', content: '# Hi\nShim works' })
  } finally {
    store.close()
  }

  const env = {
    HOME: root,
    BOTS_CONTEXT_HUB_HOME: hubHome,
    BOTS_CONTEXT_HUB_ORCA_APPDATA: orcaUserDataDir,
    BOTS_CONTEXT_HUB_DB: dbPath
  }

  // CLI shim runs in-process and returns JSON without double execution
  const cliOut = spawnSync(process.execPath, [cliShimPath, 'get', 'ctx://shim/hello'], { env, encoding: 'utf8' })
  assert.equal(cliOut.status, 0, cliOut.stderr)
  assert.equal(JSON.parse(cliOut.stdout).title, 'Shim Doc')

  // MCP shim runs in-process over NDJSON stdio
  const initReq = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'shim-test', version: '1.0.0' } }
  }) + '\n'
  const mcpOut = spawnSync(process.execPath, [mcpShimPath], { input: initReq, env, encoding: 'utf8', timeout: 5000 })
  assert.equal(mcpOut.status, 0, mcpOut.stderr)
  const initRes = JSON.parse(mcpOut.stdout.trim().split('\n')[0])
  assert.equal(initRes.result.serverInfo.version, '0.10.0')

  // Simulate plugin upgrade: switch current pointer to HASH_B without touching shim!
  setupFakeInstall(root, PRIMARY_PLUGIN_KEY, HASH_B)
  const afterUpgrade = spawnSync(process.execPath, [cliShimPath, '--help'], { env, encoding: 'utf8' })
  assert.equal(afterUpgrade.status, 0, afterUpgrade.stderr)
  assert.match(afterUpgrade.stdout, /bots-context-hub 0\.10\.0/)

  // Simulate uninstall: remove plugin dir -> shim fails with clear actionable stderr and non-zero exit
  fs.rmSync(path.join(orcaUserDataDir, 'plugins', PRIMARY_PLUGIN_KEY), { recursive: true, force: true })
  const afterUninstall = spawnSync(process.execPath, [cliShimPath, '--help'], { env, encoding: 'utf8' })
  assert.notEqual(afterUninstall.status, 0)
  assert.match(afterUninstall.stderr, /SHIM_PLUGIN_NOT_INSTALLED/)
  assert.match(afterUninstall.stderr, /orca plugin install lixeo\/bots-context-hub/)
})

test('N6: shim honors BOTS_CONTEXT_HUB_DB fallback, local->lixeo uninstalled pointer fallback, and keyDir symlink boundary', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bch-shim-n6-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const hubHome = path.join(root, 'hub-home')
  const orcaUserDataDir = path.join(root, 'userData')
  const dbPath = path.join(hubHome, 'hub.sqlite')
  const { binDir, cliShimPath, pointerPath } = resolveShimPaths({ hubHome, orcaUserDataDir })
  fs.mkdirSync(binDir, { recursive: true })
  fs.writeFileSync(cliShimPath, renderShimScript('cli'), 'utf8')

  // 1. Pointer references uninstalled local.bots-context-hub, while lixeo.bots-context-hub IS installed -> falls back to PRIMARY_PLUGIN_KEY
  fs.writeFileSync(pointerPath, JSON.stringify({ version: 1, pluginKey: LEGACY_PLUGIN_KEY, shimVersion: SHIM_VERSION }), 'utf8')
  setupFakeInstall(root, PRIMARY_PLUGIN_KEY, HASH_A)
  const resolvedFallback = resolvePluginTargetScript('mcp/cli.mjs', { hubHome, orcaUserDataDir })
  assert.equal(resolvedFallback.pluginKey, PRIMARY_PLUGIN_KEY)

  // 2. Rendered shim honors BOTS_CONTEXT_HUB_DB parent when BOTS_CONTEXT_HUB_HOME is unset AND performs local->lixeo fallback
  const envDbOnly = {
    HOME: path.join(root, 'empty-home'),
    BOTS_CONTEXT_HUB_ORCA_APPDATA: orcaUserDataDir,
    BOTS_CONTEXT_HUB_DB: dbPath
  }
  const dbOnlyRun = spawnSync(process.execPath, [cliShimPath, '--help'], { env: envDbOnly, encoding: 'utf8' })
  assert.equal(dbOnlyRun.status, 0, dbOnlyRun.stderr)
  assert.match(dbOnlyRun.stdout, /bots-context-hub 0\.10\.0/)

  // 3. Symlinked keyDir pointing outside <userData>/plugins/ is rejected with SHIM_PATH_ESCAPE
  if (process.platform !== 'win32') {
    const escapedPlugins = path.join(root, 'outside-plugin')
    const escapedVersion = path.join(escapedPlugins, HASH_A, 'mcp')
    fs.mkdirSync(escapedVersion, { recursive: true })
    fs.writeFileSync(path.join(escapedPlugins, 'current'), `${HASH_A}\n`, 'utf8')
    fs.copyFileSync(path.join(import.meta.dirname, 'cli.mjs'), path.join(escapedVersion, 'cli.mjs'))
    const pluginsDir = path.join(orcaUserDataDir, 'plugins')
    fs.rmSync(path.join(pluginsDir, PRIMARY_PLUGIN_KEY), { recursive: true, force: true })
    fs.symlinkSync(escapedPlugins, path.join(pluginsDir, PRIMARY_PLUGIN_KEY))

    assert.throws(
      () => resolvePluginTargetScript('mcp/cli.mjs', { hubHome, orcaUserDataDir }),
      { code: 'SHIM_PATH_ESCAPE' }
    )
    const escapedRun = spawnSync(process.execPath, [cliShimPath, '--help'], { env: envDbOnly, encoding: 'utf8' })
    assert.notEqual(escapedRun.status, 0)
    assert.match(escapedRun.stderr, /SHIM_PATH_ESCAPE/)
  }
})
