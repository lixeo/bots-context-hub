// Filesystem identity assertions, atomic JSON record writes, and portable mkdir locking.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { checkMoveHelper, probeDirectoryMove } from '../skill-publish.mjs'
import { createStoreError } from '../store.mjs'
import { isPathInside, normalizeForCompare, sha256Text, sleepSync } from './args.mjs'

export function lstatSafe(targetPath) {
  try {
    return { exists: true, lstat: fs.lstatSync(targetPath) }
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { exists: false, lstat: null }
    }
    throw createStoreError('IO_ERROR', 'Failed to inspect target path state')
  }
}

/**
 * Resolve realpath returning null ONLY on ENOENT; other errors fail closed.
 */
export function realpathOrNullOnEnoent(targetPath) {
  try {
    return fs.realpathSync(targetPath)
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw createStoreError('PATH_ESCAPE', 'Unable to resolve physical path safely')
  }
}

export function diskEntry(targetPath) {
  try {
    const stat = fs.lstatSync(targetPath, { bigint: true })
    return { stat, id: diskIdentity(stat) }
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw createStoreError('IO_ERROR', 'Failed to inspect filesystem identity')
  }
}

export function diskIdentity(stat) {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

export function readRegularFile(file, identity, { allowHardlinks = false } = {}) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0))
  try {
    const opened = fs.fstatSync(fd, { bigint: true })
    if (!opened.isFile() || diskIdentity(opened) !== identity) {
      throw createStoreError('PATH_ESCAPE', 'Verified file was replaced before read')
    }
    if (!allowHardlinks && opened.nlink !== 1n) {
      throw createStoreError('PATH_ESCAPE', 'Hardlinked files inside skill storage are forbidden')
    }
    return fs.readFileSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

export function regularDirectory(dir) {
  const entry = diskEntry(dir)
  if (!entry) return null
  if (!entry.stat.isDirectory()) {
    throw createStoreError('PATH_ESCAPE', 'Expected a regular physical directory')
  }
  if (entry.stat.ino === 0n) {
    throw createStoreError('UNSUPPORTED_FILESYSTEM', 'Filesystem does not provide stable directory inode identities')
  }
  return { dir: fs.realpathSync(dir), id: entry.id }
}

export function ensureRegularDirectory(dir) {
  const existing = regularDirectory(dir)
  if (existing) return existing
  if (path.dirname(dir) === dir) throw createStoreError('PATH_ESCAPE', 'Filesystem root is unavailable')
  const parent = ensureRegularDirectory(path.dirname(dir))
  const child = path.join(parent.dir, path.basename(dir))
  try {
    fs.mkdirSync(child)
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err
  }
  return regularDirectory(child)
}

export function assertDirectory(dir, expectedId) {
  const current = regularDirectory(dir)
  if (!current || current.id !== expectedId || normalizeForCompare(current.dir) !== normalizeForCompare(dir)) {
    throw createStoreError('PATH_ESCAPE', 'Verified directory identity changed')
  }
  return current
}

export function writableDirectory(dir) {
  const existing = regularDirectory(dir)
  if (!existing && path.dirname(dir) !== dir) return writableDirectory(path.dirname(dir))
  try {
    if (existing) {
      fs.accessSync(existing.dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK)
      return existing
    }
  } catch {
    // Report only the operation requirement, never the native path.
  }
  throw createStoreError('PUBLISH_PATH_UNAVAILABLE', 'A writable skill directory is unavailable')
}

export function requireSameVolume(source, parent) {
  const sourceEntry = diskEntry(source)
  if (sourceEntry && sourceEntry.stat.dev !== diskEntry(parent.dir)?.stat.dev) {
    throw createStoreError('PUBLISH_CROSS_VOLUME', 'Directory move requires the same filesystem')
  }
}

export function checkPublishRoots(directories, checkedVolumes) {
  checkMoveHelper()
  for (const dir of directories) {
    const root = writableDirectory(dir)
    if (checkedVolumes) {
      const volume = diskEntry(root.dir).stat.dev
      if (checkedVolumes.has(volume)) continue
      probeDirectoryMove(root.dir)
      checkedVolumes.add(volume)
    }
  }
}

export function isPidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

export const LOCK_OWNER_FILENAME = 'owner.json'
export const UNINITIALIZED_LOCK_GRACE_MS = 2000

/**
 * Publish a complete owner record exclusively using an atomic mkdir lock directory
 * (portable across NTFS, ext4, APFS, FAT/exFAT, SMB, and FUSE). A separate reclaim
 * lock serializes dead-owner cleanup so a stale reader cannot remove a new owner.
 */
export function withExclusiveLock(lockFilePath, fn) {
  const parent = regularDirectory(path.dirname(lockFilePath))
  if (!parent) throw createStoreError('LOCK_ERROR', 'Lock parent is missing')
  return withLock(path.join(parent.dir, path.basename(lockFilePath)), parent, Date.now() + 3000, fn)
}

export function readLockOwner(lockPath) {
  const entry = diskEntry(lockPath)
  if (!entry) return null
  if (entry.stat.isDirectory()) {
    const ownerFile = path.join(lockPath, LOCK_OWNER_FILENAME)
    const ownerEntry = diskEntry(ownerFile)
    const uninitialized = (mtimeMs) => ({
      kind: 'dir',
      id: entry.id,
      pid: null,
      token: null,
      parentId: null,
      lockName: path.basename(lockPath),
      uninitializedStale: Date.now() - mtimeMs >= UNINITIALIZED_LOCK_GRACE_MS
    })
    if (!ownerEntry?.stat.isFile()) {
      return uninitialized(Number(entry.stat.mtimeMs))
    }
    const ownerMtime = Math.max(Number(entry.stat.mtimeMs), Number(ownerEntry.stat.mtimeMs))
    try {
      const data = JSON.parse(readRegularFile(ownerFile, ownerEntry.id, { allowHardlinks: true }).toString('utf8'))
      if (!Number.isSafeInteger(data?.pid) || data.pid <= 0 || typeof data.ownerToken !== 'string') {
        return uninitialized(ownerMtime)
      }
      return {
        kind: 'dir',
        id: entry.id,
        pid: data.pid,
        token: data.ownerToken,
        parentId: data.parentId,
        lockName: data.lockName,
        uninitializedStale: false
      }
    } catch {
      return uninitialized(ownerMtime)
    }
  }
  if (entry.stat.isFile()) {
    const ageMs = Date.now() - Number(entry.stat.mtimeMs)
    const uninitializedFile = () => ({
      kind: 'file',
      id: entry.id,
      pid: null,
      token: null,
      parentId: null,
      lockName: path.basename(lockPath),
      uninitializedStale: ageMs >= UNINITIALIZED_LOCK_GRACE_MS
    })
    try {
      const data = JSON.parse(readRegularFile(lockPath, entry.id, { allowHardlinks: true }).toString('utf8'))
      if (!Number.isSafeInteger(data?.pid) || data.pid <= 0 || typeof data.ownerToken !== 'string') {
        return uninitializedFile()
      }
      return {
        kind: 'file',
        id: entry.id,
        pid: data.pid,
        token: data.ownerToken,
        parentId: data.parentId,
        lockName: data.lockName,
        uninitializedStale: false
      }
    } catch {
      return uninitializedFile()
    }
  }
  return null
}

export function removeOwnedLockEntry(lockPath, owner) {
  if (diskEntry(lockPath)?.id !== owner.id) return
  if (owner.kind === 'dir') {
    const ownerFile = path.join(lockPath, LOCK_OWNER_FILENAME)
    try { fs.unlinkSync(ownerFile) } catch (err) { if (err?.code !== 'ENOENT') throw err }
    try { fs.rmdirSync(lockPath) } catch (err) { if (err?.code !== 'ENOENT') throw err }
  } else {
    try { fs.unlinkSync(lockPath) } catch (err) { if (err?.code !== 'ENOENT') throw err }
  }
}

export function withLock(lockPath, parent, deadline, fn) {
  const token = crypto.randomBytes(16).toString('hex')
  let acquired = false
  let lockDirId = null
  try {
    while (!acquired) {
      assertDirectory(parent.dir, parent.id)
      try {
        fs.mkdirSync(lockPath, { mode: 0o700 })
        const created = diskEntry(lockPath)
        if (!created?.stat.isDirectory()) {
          throw createStoreError('LOCK_ERROR', 'Unable to verify published lock directory')
        }
        lockDirId = created.id
        acquired = true
      } catch (err) {
        if (err?.code !== 'EEXIST') throw createStoreError('LOCK_ERROR', 'Unable to publish exclusive lock')
        if (Date.now() >= deadline) throw createStoreError('LOCK_TIMEOUT', 'Exclusive lock busy; please retry')
        const stale = readLockOwner(lockPath)
        const isStale = stale && (stale.uninitializedStale || (stale.pid !== null && !isPidAlive(stale.pid)))
        if (isStale) {
          const reclaimKey = stale.token ?? `empty-${stale.id}`
          const guard = path.join(parent.dir, `.orca-skill-reclaim-${sha256Text(`${lockPath}\0${reclaimKey}`).slice(0, 32)}`)
          if (guard !== lockPath) {
            withLock(guard, parent, deadline, () => {
              const current = readLockOwner(lockPath)
              const stillStale = current && current.id === stale.id && current.token === stale.token &&
                (current.uninitializedStale || (current.pid !== null && !isPidAlive(current.pid)))
              if (stillStale) removeOwnedLockEntry(lockPath, current)
            })
          } else {
            sleepSync(25)
          }
        } else {
          sleepSync(25)
        }
      }
    }
    assertDirectory(lockPath, lockDirId)
    const ownerFile = path.join(lockPath, LOCK_OWNER_FILENAME)
    fs.writeFileSync(
      ownerFile,
      JSON.stringify({ pid: process.pid, ownerToken: token, parentId: parent.id, lockName: path.basename(lockPath) }),
      { flag: 'wx', mode: 0o600, flush: true }
    )
    return fn()
  } finally {
    try {
      assertDirectory(parent.dir, parent.id)
      if (acquired && lockDirId) {
        const current = readLockOwner(lockPath)
        if (
          current &&
          current.kind === 'dir' &&
          current.id === lockDirId &&
          (current.token === token || current.token === null)
        ) {
          removeOwnedLockEntry(lockPath, current)
        }
      }
    } catch {
      // The owner record remains available for dead-process recovery.
    }
  }
}

export function cleanRecordTemps(filePath, parent) {
  const basename = path.basename(filePath)
  const prefix = `${basename}.tmp.`
  for (const name of fs.readdirSync(parent.dir)) {
    if (!name.startsWith(prefix)) continue
    const file = path.join(parent.dir, name)
    const entry = diskEntry(file)
    if (!entry?.stat.isFile()) continue
    try {
      const { _writeReceipt: owner } = JSON.parse(readRegularFile(file, entry.id).toString('utf8'))
      if (owner?.name === name && owner.target === basename && owner.parentId === parent.id && owner.id === entry.id &&
          Number.isSafeInteger(owner.pid) && owner.pid > 0 && !isPidAlive(owner.pid) && diskEntry(file)?.id === entry.id) {
        fs.unlinkSync(file)
      }
    } catch {
      // A partial or unverified temporary record cannot be attributed to a writer.
    }
  }
}

export function atomicWriteJson(filePath, data) {
  const parent = regularDirectory(path.dirname(filePath))
  if (!parent) throw createStoreError('PATH_ESCAPE', 'Manifest parent is missing')
  try { cleanRecordTemps(filePath, parent) } catch { /* A stale temporary file cannot block the durable write. */ }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`
  let ownedId = null
  try {
    const fd = fs.openSync(tmpPath, 'wx', 0o600)
    try {
      ownedId = diskIdentity(fs.fstatSync(fd, { bigint: true }))
      const receipt = { name: path.basename(tmpPath), target: path.basename(filePath), pid: process.pid,
        parentId: parent.id, id: ownedId }
      fs.writeFileSync(fd, `${JSON.stringify({ ...data, _writeReceipt: receipt }, null, 2)}\n`, 'utf8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    assertDirectory(parent.dir, parent.id)
    if (diskEntry(tmpPath)?.id !== ownedId) throw createStoreError('RECOVERY_CONFLICT', 'Temporary record changed')
    fs.renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      if (ownedId && diskEntry(tmpPath)?.id === ownedId) fs.unlinkSync(tmpPath)
    } catch {
      // Ignore cleanup error
    }
    throw err
  }
}
