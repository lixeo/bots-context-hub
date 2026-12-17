// Skill package hashing (preserving packageSha256 sort order), staging, backup, and cleanup.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { moveDirectoryNoReplace } from '../skill-publish.mjs'
import { createStoreError } from '../store.mjs'
import {
  DISK_ID_RE,
  RETAINED_OPERATIONS_FILENAME,
  SHA256_RE,
  SKILL_ID_RE,
  TRANSACTION_DIR_RE,
  TREE_FINGERPRINT_VERSION
} from './constants.mjs'
import { isPathInside, isPlainObject, sha256Buffer, sha256Text } from './args.mjs'
import {
  assertDirectory,
  atomicWriteJson,
  diskEntry,
  lstatSafe,
  readRegularFile,
  regularDirectory
} from './locks.mjs'

export function computePackageManifestAndHash(packageDir) {
  const manifest = inspectPackageTree(packageDir)
  if (!manifest.skillMdSha256) {
    throw createStoreError('INVALID_SKILL_PACKAGE', 'Skill package is missing regular SKILL.md')
  }
  return manifest
}

export function inspectPackageTree(packageDir) {
  const probe = lstatSafe(packageDir)
  if (!probe.exists || probe.lstat.isSymbolicLink() || !probe.lstat.isDirectory()) {
    throw createStoreError('INVALID_SKILL_PACKAGE', 'Skill package must be a regular directory')
  }
  const rootReal = fs.realpathSync(packageDir)
  const files = []
  const directories = []

  const walk = (curDir, relPrefix) => {
    const entries = fs.readdirSync(curDir)
    entries.sort()
    for (const name of entries) {
      const fullPath = path.join(curDir, name)
      const relPath = relPrefix ? `${relPrefix}/${name}` : name
      const entry = diskEntry(fullPath)
      if (!entry || entry.stat.isSymbolicLink()) {
        throw createStoreError('PATH_ESCAPE', 'Symlink entries inside a skill package are forbidden')
      }
      if (entry.stat.isDirectory()) {
        directories.push(relPath)
        walk(fullPath, relPath)
      } else if (entry.stat.isFile()) {
        if (entry.stat.nlink !== 1n) {
          throw createStoreError('PATH_ESCAPE', 'Hardlinked files inside a skill package are forbidden')
        }
        const realFile = fs.realpathSync(fullPath)
        if (!isPathInside(rootReal, realFile)) {
          throw createStoreError('PATH_ESCAPE', 'Skill package file escapes physical boundary')
        }
        const buf = readRegularFile(realFile, entry.id)
        files.push({
          relPath,
          sha256: sha256Buffer(buf),
          size: buf.length
        })
      } else {
        throw createStoreError('INVALID_SKILL_PACKAGE', 'Non-regular file inside skill package is forbidden')
      }
    }
  }

  walk(rootReal, '')
  files.sort((a, b) => a.relPath.localeCompare(b.relPath))

  const digestInput = files.map((f) => `${f.relPath}\0${f.sha256}\0${f.size}\n`).join('')
  return {
    packageSha256: sha256Text(digestInput),
    skillMdSha256: files.find((file) => file.relPath === 'SKILL.md')?.sha256 ?? null,
    fileCount: files.length,
    files,
    directories
  }
}

/** Copy a verified tree into an already owned private directory. */
export function copyPackageContents(srcDir, destDir) {
  for (const name of fs.readdirSync(srcDir).sort()) {
    const source = path.join(srcDir, name)
    const destination = path.join(destDir, name)
    const entry = diskEntry(source)
    if (entry?.stat.isDirectory()) {
      assertDirectory(source, entry.id)
      fs.mkdirSync(destination)
      copyPackageContents(source, destination)
    } else if (entry?.stat.isFile()) {
      const data = readRegularFile(source, entry.id)
      fs.writeFileSync(destination, data, { flag: 'wx', mode: (Number(entry.stat.mode & 0o777n) | 0o200), flush: true })
    } else {
      throw createStoreError('INVALID_SKILL_PACKAGE', 'Refusing to copy a non-regular skill entry')
    }
  }
}

export function packageFingerprint(manifest, version = TREE_FINGERPRINT_VERSION) {
  if (version === 0) return sha256Text(JSON.stringify([manifest.packageSha256, manifest.directories]))
  const files = manifest.files.map(({ relPath, size, sha256 }) => [relPath, size, sha256])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return sha256Text(JSON.stringify([version, manifest.directories.slice().sort(), files]))
}

export function validFingerprint(version, digest) {
  return [0, TREE_FINGERPRINT_VERSION].includes(version) && typeof digest === 'string' && SHA256_RE.test(digest)
}

export function directoryReservation(parent) {
  return { name: `.orca-skill-txn-${crypto.randomBytes(16).toString('hex')}`, id: null, parentId: parent.id, retained: [] }
}

export function validReservation(reservation, older = false) {
  return isPlainObject(reservation) && TRANSACTION_DIR_RE.test(reservation.name) &&
    DISK_ID_RE.test(reservation.parentId) && (reservation.id === null || DISK_ID_RE.test(reservation.id)) &&
    (older || (Array.isArray(reservation.retained) && reservation.retained.every((name) => TRANSACTION_DIR_RE.test(name))))
}

export function reservationPath(parent, reservation) {
  if (!validReservation(reservation, true) || parent.id !== reservation.parentId) {
    throw createStoreError('RECOVERY_CONFLICT', 'Transaction directory parent changed')
  }
  return path.join(parent.dir, reservation.name)
}

/** The intent is durable before mkdir. An unproved occupant is left in place. */
export function reservePrivateDirectory(parent, reservation, save) {
  assertDirectory(parent.dir, parent.id)
  let dir = reservationPath(parent, reservation)
  if (reservation.id) return assertDirectory(dir, reservation.id)
  try {
    fs.mkdirSync(dir, { mode: 0o700 })
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err
    reservation.retained.push(reservation.name)
    reservation.name = directoryReservation(parent).name
    save()
    dir = reservationPath(parent, reservation)
    fs.mkdirSync(dir, { mode: 0o700 })
  }
  const created = regularDirectory(dir)
  reservation.id = created.id
  save()
  return created
}

export function workspaceSnapshot(parent, reservation) {
  if (!parent || parent.id !== reservation?.parentId) return null
  const dir = reservationPath(parent, reservation)
  const entry = diskEntry(dir)
  return entry && { dir, id: entry.id, owned: entry.stat.isDirectory() && entry.id === reservation.id }
}

export function verifyRecordedPackage(target, id, fingerprint, version = TREE_FINGERPRINT_VERSION) {
  const entry = diskEntry(target)
  if (entry?.id !== id || !entry?.stat.isDirectory() ||
      packageFingerprint(computePackageManifestAndHash(target), version) !== fingerprint) {
    throw createStoreError('RECOVERY_CONFLICT', 'Skill package identity or content changed')
  }
}

export function preparePackage(source, sourceId, workspace, operation, save) {
  if (operation.targetId) return
  verifyRecordedPackage(source, sourceId, operation.fingerprint)
  if (!operation.staging) {
    operation.staging = directoryReservation(workspace)
    save()
  }
  const staging = reservePrivateDirectory(workspace, operation.staging, save)
  // A copy interrupted after ownership was saved can be rebuilt in this private directory.
  for (const name of fs.readdirSync(staging.dir)) fs.rmSync(path.join(staging.dir, name), { recursive: true })
  copyPackageContents(source, staging.dir)
  if (packageFingerprint(computePackageManifestAndHash(staging.dir)) !== operation.fingerprint) {
    throw createStoreError('COPY_VERIFY_FAILED', 'Staged package did not match the verified source')
  }
  verifyRecordedPackage(source, sourceId, operation.fingerprint)
  operation.targetId = staging.id
  save()
}

export function publishPreparedPackage(parent, workspace, operation, dest) {
  assertDirectory(parent.dir, parent.id)
  if (!diskEntry(dest)) {
    const staged = reservationPath(workspace, operation.staging)
    verifyRecordedPackage(staged, operation.targetId, operation.fingerprint)
    moveDirectoryNoReplace(staged, dest)
  } else if (diskEntry(dest)?.id !== operation.targetId) {
    throw createStoreError('DESTINATION_EXISTS', 'Skill destination is occupied')
  }
  verifyRecordedPackage(dest, operation.targetId, operation.fingerprint)
}

export function movePackageToBackup(target, parent, workspace, previous) {
  assertDirectory(parent.dir, parent.id)
  assertDirectory(workspace.dir, workspace.id)
  const backup = path.join(workspace.dir, 'old')
  if (!diskEntry(backup)) {
    verifyRecordedPackage(target, previous.id, previous.fingerprint)
    moveDirectoryNoReplace(target, backup)
  }
  verifyRecordedPackage(backup, previous.id, previous.fingerprint)
}

export function makeWritableTree(targetDir) {
  try {
    fs.chmodSync(targetDir, 0o700)
  } catch {
    // Ignore on platforms/FS that do not enforce POSIX mode bits.
  }
  let entries = []
  try {
    entries = fs.readdirSync(targetDir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(targetDir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      makeWritableTree(full)
    } else if (entry.isFile()) {
      try { fs.chmodSync(full, 0o600) } catch {}
    }
  }
}

// Cleanup follows durable directory identities, even after a partial removal.
// Unverified siblings and any replaced private child are deliberately retained.
export function cleanWorkspace(parent, reservation, children) {
  const snapshot = workspaceSnapshot(parent, reservation)
  let retained = Boolean(reservation?.retained?.length)
  if (!snapshot) return retained || parent?.id !== reservation?.parentId
  if (!snapshot.owned) return true
  assertDirectory(snapshot.dir, reservation.id)
  for (const child of children.filter(Boolean)) {
    retained ||= Boolean(child.retained?.length)
    const target = path.join(snapshot.dir, child.name)
    const entry = diskEntry(target)
    if (entry?.stat.isDirectory() && entry.id === child.id) {
      makeWritableTree(target)
      fs.rmSync(target, { recursive: true })
    }
  }
  if (fs.readdirSync(snapshot.dir).length) return true
  assertDirectory(snapshot.dir, reservation.id)
  fs.rmdirSync(snapshot.dir)
  return retained
}

export function readRetainedOperations(parent) {
  if (!parent) return Object.create(null)
  const file = path.join(parent.dir, RETAINED_OPERATIONS_FILENAME)
  const entry = diskEntry(file)
  if (!entry) return Object.create(null)
  try {
    if (entry.stat.isFile()) {
      const data = JSON.parse(readRegularFile(file, entry.id).toString('utf8'))
      if (data?.version === 1 && isPlainObject(data.operations)) return data.operations
    }
  } catch {
    // Existing retention evidence must not be overwritten if it cannot be read.
  }
  throw createStoreError('MANIFEST_CORRUPT', 'Retained operation records could not be read')
}

export function retainOperation(parent, skillId, operation, roots) {
  assertDirectory(parent.dir, parent.id)
  const operations = readRetainedOperations(parent)
  operations[operation.workspace.name] = { skillId, action: operation.action, roots, operation }
  atomicWriteJson(path.join(parent.dir, RETAINED_OPERATIONS_FILENAME), { version: 1, operations })
}

export function retainedSkillIds(parent) {
  return [...new Set(Object.values(readRetainedOperations(parent))
    .map((record) => record?.skillId).filter((id) => typeof id === 'string' && SKILL_ID_RE.test(id)))].sort()
}

export function hasNonEmptyRegularSubdir(skillRealDir, subName) {
  const subPath = path.join(skillRealDir, subName)
  const probe = lstatSafe(subPath)
  if (!probe.exists || probe.lstat.isSymbolicLink() || !probe.lstat.isDirectory()) return false
  const subReal = fs.realpathSync(subPath)
  if (!isPathInside(skillRealDir, subReal)) return false
  const entries = fs.readdirSync(subReal)
  for (const name of entries) {
    if (name.startsWith('.')) continue
    const childProbe = lstatSafe(path.join(subReal, name))
    if (childProbe.exists && !childProbe.lstat.isSymbolicLink() && (childProbe.lstat.isFile() || childProbe.lstat.isDirectory())) {
      return true
    }
  }
  return false
}

/**
 * Enumerate regular .md files strictly inside <skillRealDir>/references/ without following symlinks.
 */
export function listRelativeReferenceFiles(skillRealDir) {
  const refsPath = path.join(skillRealDir, 'references')
  const probe = lstatSafe(refsPath)
  if (!probe.exists) return []
  if (probe.lstat.isSymbolicLink() || !probe.lstat.isDirectory()) return []
  const refsReal = fs.realpathSync(refsPath)
  if (!isPathInside(skillRealDir, refsReal)) return []

  const out = []
  const walk = (curDir, depth) => {
    if (depth > 4) return
    const entries = fs.readdirSync(curDir)
    entries.sort()
    for (const name of entries) {
      if (name.startsWith('.')) continue
      const full = path.join(curDir, name)
      const childProbe = lstatSafe(full)
      if (!childProbe.exists || childProbe.lstat.isSymbolicLink()) continue
      if (childProbe.lstat.isDirectory()) {
        const dirReal = fs.realpathSync(full)
        if (isPathInside(refsReal, dirReal)) {
          walk(dirReal, depth + 1)
        }
      } else if (childProbe.lstat.isFile() && name.toLowerCase().endsWith('.md')) {
        const fileReal = fs.realpathSync(full)
        if (isPathInside(refsReal, fileReal)) {
          const rel = path.relative(refsReal, fileReal).replace(/\\/g, '/')
          out.push(`references/${rel}`)
        }
      }
    }
  }
  walk(refsReal, 0)
  out.sort()
  return out
}
