// JSON-RPC 2.0 request/notification handler for Bots Context Hub MCP server.
import { createStoreError } from '../store.mjs'
import { validateReferencePathInput } from '../skills-store.mjs'
import {
  LATEST_PROTOCOL_VERSION,
  MAX_REQUEST_ID_BYTES,
  MAX_RESPONSE_FRAME_BYTES,
  MUTATING_TOOLS,
  SERVER_INFO,
  SUPPORTED_PROTOCOL_VERSIONS,
  TOOLS
} from './definitions.mjs'
import {
  buildSanitizedContextToolError,
  buildSanitizedInvalidParamsMessage,
  buildSanitizedSkillToolErrorPayload,
  isPlainObject,
  isValidMcpRequestId,
  safeFallbackId
} from './errors.mjs'
import { callTool } from './dispatch.mjs'
import {
  createSessionState,
  fitToolResultToWireBudget,
  supportsStructuredContent
} from './response-fit.mjs'

export function handleJsonRpcMessage(store, message, session = createSessionState(), options = {}) {
  const framing = options.framing ?? 'ndjson'
  const maxResponseFrameBytes = options.maxResponseFrameBytes ?? MAX_RESPONSE_FRAME_BYTES

  if (!isPlainObject(message) || message.jsonrpc !== '2.0') {
    const rawId =
      isPlainObject(message) && Object.prototype.hasOwnProperty.call(message, 'id')
        ? safeFallbackId(message.id)
        : null
    return {
      jsonrpc: '2.0',
      id: rawId,
      error: { code: -32600, message: 'Invalid Request: expected JSON-RPC 2.0 object' }
    }
  }

  const hasId = Object.prototype.hasOwnProperty.call(message, 'id')
  if (hasId && !isValidMcpRequestId(message.id)) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32600,
        message: `Invalid Request: id must be a non-empty string (<= ${MAX_REQUEST_ID_BYTES} bytes) or safe integer`
      }
    }
  }

  const id = hasId ? message.id : null
  const method = message.method
  if (typeof method !== 'string' || method.trim().length === 0) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32600, message: 'Invalid Request: method must be a non-empty string' }
    }
  }

  const hasParams = Object.prototype.hasOwnProperty.call(message, 'params') && message.params !== undefined
  if (hasParams && !isPlainObject(message.params)) {
    if (!hasId) return null
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32602, message: 'Invalid params: expected a JSON object' }
    }
  }
  const params = hasParams ? message.params : {}

  // Valid notification (no id property): handle silently without sending a response.
  if (!hasId) {
    if (method === 'notifications/initialized' && session.state === 'initializing') {
      session.state = 'ready'
    }
    return null
  }

  try {
    switch (method) {
      case 'initialize': {
        if (session.state !== 'uninitialized') {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32600,
              message: 'Invalid Request: server has already been initialized'
            }
          }
        }
        if (
          !hasParams ||
          typeof params.protocolVersion !== 'string' ||
          params.protocolVersion.trim().length === 0 ||
          !isPlainObject(params.capabilities) ||
          !isPlainObject(params.clientInfo) ||
          typeof params.clientInfo.name !== 'string' ||
          params.clientInfo.name.trim().length === 0 ||
          typeof params.clientInfo.version !== 'string' ||
          params.clientInfo.version.trim().length === 0
        ) {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32602,
              message:
                'Invalid params: initialize requires protocolVersion, capabilities object, and clientInfo { name, version }'
            }
          }
        }
        const requested = params.protocolVersion.trim()
        const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : LATEST_PROTOCOL_VERSION
        session.negotiatedProtocolVersion = negotiated
        session.state = 'initializing'
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: negotiated,
            capabilities: {
              tools: { listChanged: false }
            },
            serverInfo: SERVER_INFO
          }
        }
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} }
      case 'tools/list': {
        if (session.state !== 'ready') {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32002,
              message: 'Server not ready: complete initialize and send notifications/initialized before tools/list'
            }
          }
        }
        return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
      }
      case 'tools/call': {
        if (session.state !== 'ready') {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32002,
              message: 'Server not ready: complete initialize and send notifications/initialized before tools/call'
            }
          }
        }
        const toolName = params.name
        const toolArgs = params.arguments
        if (typeof toolName !== 'string' || !toolName.trim()) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Invalid params: tools/call requires a non-empty "name"' }
          }
        }
        if (toolArgs !== undefined && !isPlainObject(toolArgs)) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Invalid params: tools/call "arguments" must be a JSON object' }
          }
        }
        try {
          const result = callTool(store, toolName, toolArgs ?? {}, options.skillStoreOptions)
          const useStructured = supportsStructuredContent(session.negotiatedProtocolVersion)
          return fitToolResultToWireBudget(
            toolName,
            id,
            result,
            useStructured,
            framing,
            maxResponseFrameBytes,
            { explicitListOffset: isPlainObject(toolArgs) && toolArgs.list_offset !== undefined }
          )
        } catch (toolErr) {
          const code = toolErr?.code
          const isSkillTool = toolName === 'skill_search' || toolName === 'skill_get'
          if (code === 'UNKNOWN_TOOL' || code === 'INVALID_PARAMS') {
            return {
              jsonrpc: '2.0',
              id,
              error: {
                code: -32602,
                message: code === 'UNKNOWN_TOOL'
                  ? 'Unknown tool.'
                  : buildSanitizedInvalidParamsMessage(toolErr, isSkillTool)
              }
            }
          }
          const errPayload = isSkillTool
            ? buildSanitizedSkillToolErrorPayload(toolErr)
            : buildSanitizedContextToolError(toolErr)
          const errResult = {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify(errPayload) }]
          }
          if (supportsStructuredContent(session.negotiatedProtocolVersion)) {
            errResult.structuredContent = errPayload
          }
          return {
            jsonrpc: '2.0',
            id,
            result: errResult
          }
        }
      }
      default:
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: 'Method not found.' }
        }
    }
  } catch {
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32603,
        message: 'Internal server error.'
      }
    }
  }
}
