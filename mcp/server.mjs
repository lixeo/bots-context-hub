#!/usr/bin/env node
// Thin entry facade for Bots Context Hub MCP server (preserves shebang, exports, and direct-exec guard).
import fs from 'node:fs'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { startStdioServer } from './server/stdio.mjs'

export {
  LATEST_PROTOCOL_VERSION,
  MAX_BATCH_SIZE,
  MAX_BUFFER_BYTES,
  MAX_FRAME_BYTES,
  MAX_HEADER_BYTES,
  MAX_REQUEST_ID_BYTES,
  MAX_RESPONSE_FRAME_BYTES,
  SERVER_INFO,
  SUPPORTED_PROTOCOL_VERSIONS,
  TOOLS
} from './server/definitions.mjs'
export { callTool } from './server/dispatch.mjs'
export { createSessionState } from './server/response-fit.mjs'
export { handleJsonRpcMessage } from './server/jsonrpc.mjs'
export { startStdioServer } from './server/stdio.mjs'

function isExecutedDirectly() {
  if (!process.argv[1]) return false
  try {
    const selfReal = fs.realpathSync(fileURLToPath(import.meta.url))
    const argvReal = fs.realpathSync(process.argv[1])
    if (process.platform === 'win32') {
      return selfReal.toLowerCase() === argvReal.toLowerCase()
    }
    return selfReal === argvReal
  } catch {
    return fileURLToPath(import.meta.url) === process.argv[1]
  }
}

if (isExecutedDirectly()) {
  process.stderr.on('error', () => {})
  try {
    const srv = startStdioServer({
      onDiagnostic: (message) => process.stderr.write(`${message}\n`, () => {}),
      onFatalClose: (code) => {
        if (typeof process.stdin.destroy === 'function') process.stdin.destroy()
        process.exitCode = code
      }
    })
    const shutdown = () => {
      srv.close()
      process.stdin.destroy()
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  } catch {
    process.stderr.write('Unable to start Bots Context Hub storage.\n')
    process.exitCode = 1
  }
}
