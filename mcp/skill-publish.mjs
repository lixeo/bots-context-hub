import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createStoreError } from './store.mjs'

// Each helper calls a same-volume move with exclusive destination semantics.
// An unavailable primitive fails closed rather than falling back to overwriting rename.
const windowsMove = `
try {
  if ($env:BCH_MOVE_PROBE -eq '1') {
    $root = [System.IO.Path]::GetPathRoot($env:BCH_MOVE_SOURCE)
    if ($root.Length -eq 3 -and $root[1] -eq ':') {
      $format = [System.IO.DriveInfo]::new($root).DriveFormat
      if ($format -in @('FAT', 'FAT32', 'exFAT', 'CDFS', 'UDF')) { exit 12 }
    }
    exit 0
  }
  [System.IO.Directory]::Move($env:BCH_MOVE_SOURCE, $env:BCH_MOVE_DESTINATION)
} catch {
  $cause = $_.Exception
  while ($cause.InnerException) { $cause = $cause.InnerException }
  switch ($cause.HResult -band 65535) {
    80 { exit 10 }
    183 { exit 10 }
    17 { exit 11 }
    default { exit 13 }
  }
}
`

const linuxMove = `
import ctypes, errno, os, sys
move = getattr(ctypes.CDLL(None, use_errno=True), 'renameat2', None)
if move is None:
    sys.exit(12)
move.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
source = os.fsencode(os.environ['BCH_MOVE_SOURCE'])
destination = os.fsencode(os.environ['BCH_MOVE_DESTINATION'])
if move(-100, source, -100, destination, 1) != 0:
    sys.exit({errno.EEXIST: 10, errno.ENOTEMPTY: 10, errno.EXDEV: 11,
              errno.ENOSYS: 12, errno.EINVAL: 12, errno.EOPNOTSUPP: 12}.get(ctypes.get_errno(), 13))
`

const macMove = `
require 'fiddle'
begin
  move = Fiddle::Function.new(Fiddle::Handle::DEFAULT['renamex_np'],
    [Fiddle::TYPE_VOIDP, Fiddle::TYPE_VOIDP, Fiddle::TYPE_INT], Fiddle::TYPE_INT)
rescue Fiddle::DLError
  exit 12
end
if move.call(ENV.fetch('BCH_MOVE_SOURCE'), ENV.fetch('BCH_MOVE_DESTINATION'), 4) != 0
  exit({Errno::EEXIST::Errno => 10, Errno::ENOTEMPTY::Errno => 10, Errno::EXDEV::Errno => 11,
    Errno::EINVAL::Errno => 12, Errno::ENOTSUP::Errno => 12}.fetch(Fiddle.last_error, 13))
end
`

function moveCommand(platform) {
  if (platform === 'win32') {
    const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    return [executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windowsMove, 'utf16le').toString('base64')]]
  }
  if (platform === 'linux') return ['/usr/bin/python3', ['-I', '-S', '-c', linuxMove]]
  if (platform === 'darwin') return ['/usr/bin/ruby', ['--disable-gems', '-e', macMove]]
  return null
}

function runnableMove() {
  const command = moveCommand(process.platform)
  if (command) {
    try {
      fs.accessSync(command[0], fs.constants.X_OK)
      return command
    } catch {
      // Report the missing capability without disclosing the helper location.
    }
  }
  throw createStoreError('PUBLISH_UNSUPPORTED', 'Exclusive directory moves are unavailable')
}

export function checkMoveHelper() {
  runnableMove()
}

export function probeDirectoryMove(directory) {
  // On POSIX this is either a no-op or an exclusive-move refusal on an existing name.
  runMove(directory, directory, true)
}

export function moveDirectoryNoReplace(source, destination) {
  runMove(source, destination, false)
}

function runMove(source, destination, probe) {
  const command = runnableMove()
  const [executable, args] = command
  const result = spawnSync(executable, args, {
    env: { ...process.env, BCH_MOVE_SOURCE: source, BCH_MOVE_DESTINATION: destination,
      BCH_MOVE_PROBE: probe ? '1' : '0', RUBYOPT: '', RUBYLIB: '' },
    stdio: 'ignore', windowsHide: true, timeout: 10000
  })
  if (result.status === 0 || (probe && result.status === 10)) return
  if (result.status === 10) throw createStoreError('DESTINATION_EXISTS', 'Skill destination is occupied')
  if (result.status === 11) throw createStoreError('PUBLISH_CROSS_VOLUME', 'Directory move requires the same filesystem')
  if (result.status === 12 || result.error?.code === 'ENOENT') {
    throw createStoreError('PUBLISH_UNSUPPORTED', 'Exclusive directory moves are unavailable')
  }
  throw createStoreError('IO_ERROR', 'Exclusive directory move failed')
}
