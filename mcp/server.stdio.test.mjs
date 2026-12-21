// Real Stdio MCP transport tests (framing, shutdown redaction, 8-tool tools/list, skill_search/skill_get wire budget).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { codePointLength, openStore } from './store.mjs'
import {
  createSessionState,
  handleJsonRpcMessage,
  MAX_RESPONSE_FRAME_BYTES,
  startStdioServer,
  TOOLS
} from './server.mjs'
import {
  createIsolatedSkillEnv,
  createMcpClient,
  hasLoneSurrogate,
  seedSkill,
  SERVER_PATH,
  VALID_INIT_2024,
  VALID_INIT_2025
} from './tests/helpers.mjs'

describe('MCP real Stdio transport & skill_search/skill_get wire budget', () => {
  test('Round 3: real Stdio preserves all eight tools, error privacy, and cursor progress across both protocols and framings', async () => {
    const fx = createIsolatedSkillEnv()
    const body = '# Synthetic section\n🚀治理\n' + '\t'.repeat(32000)
    const reference = `sub/${'x'.repeat(132)}.md`
    seedSkill(fx.globalSkillsDir, 'wire-skill', body, { references: { [reference]: '🚀more' } })
    seedSkill(fx.globalSkillsDir, 'blocked-skill', '# Inaccessible fixture')
    const preload = path.join(fx.root, 'synthetic-native-failure.mjs')
    const privateMarker = 'fixture-private-bot-id'
    fs.writeFileSync(preload, `
      import fs from 'node:fs'
      const open = fs.openSync
      fs.openSync = (file, ...args) => {
        if (typeof file === 'string' && /blocked-skill[/\\\\]SKILL\\.md$/.test(file)) {
          throw Object.assign(new Error('native error ${privateMarker} ' + file), {
            code: 'EACCES', path: file, details: { file_path: file, section: '${privateMarker}' }
          })
        }
        return open(file, ...args)
      }
    `)

    let definitions
    for (const protocolVersion of ['2024-11-05', '2025-06-18']) {
      for (const framing of ['ndjson', 'content-length']) {
        const client = createMcpClient(path.join(fx.root, `${protocolVersion}-${framing}.sqlite`), fx.env, ['--import', pathToFileURL(preload).href])
        const request = (method, params) => client.request(method, params, framing)
        const tool = async (name, args) => {
          const { msg, frameBytes } = await request('tools/call', { name, arguments: args })
          assert.ok(frameBytes <= MAX_RESPONSE_FRAME_BYTES)
          if (msg.error) return msg
          const text = JSON.parse(msg.result.content[0].text)
          if (protocolVersion === '2025-06-18') assert.deepEqual(msg.result.structuredContent, text)
          else assert.equal('structuredContent' in msg.result, false)
          return { ...msg, text }
        }

        try {
          const init = await request('initialize', { ...VALID_INIT_2025, protocolVersion })
          assert.equal(init.msg.result.protocolVersion, protocolVersion)
          const notice = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
          client.writeRaw(framing === 'content-length' ? `Content-Length: ${Buffer.byteLength(notice)}\r\n\r\n${notice}` : `${notice}\n`)
          const { msg } = await request('tools/list', {})
          const tools = msg.result.tools
          definitions ??= tools
          assert.deepEqual(tools, definitions)
          assert.deepEqual(tools.map(({ name }) => name), [
            'ctx_put', 'ctx_index', 'ctx_get', 'ctx_search', 'ctx_ssot_get', 'ctx_ssot_patch', 'skill_search', 'skill_get'
          ])
          const skillSchema = tools[7].inputSchema.properties
          assert.equal(skillSchema.offset.maximum, Number.MAX_SAFE_INTEGER)
          assert.equal(skillSchema.section.oneOf[0].maximum, Number.MAX_SAFE_INTEGER)
          assert.equal(skillSchema.section.oneOf[1].maxLength, 500)
          assert.equal(skillSchema.reference_path.maxLength, 256)

          const scope = 'wire:sample'
          const key = 'guide/document:notes'
          const handle = `ctx://${scope}/${key}`
          const put = await tool('ctx_put', { scope, key, title: 'Synthetic', summary: 'Example', content: '# Context fixture' })
          assert.equal(put.text.handle, handle)
          assert.equal((await tool('ctx_index', { scope })).text.entries[0].handle, handle)
          assert.equal((await tool('ctx_get', { handle })).text.text, '# Context fixture')
          assert.equal((await tool('ctx_search', { query: 'fixture', scope })).text.hits[0].handle, handle)
          assert.equal((await tool('ctx_ssot_patch', { scope, expected_version: 0, goal: 'Wire fixture' })).text.version, 1)
          assert.equal((await tool('ctx_ssot_get', { scope })).text.goal, 'Wire fixture')
          const conflict = (await tool('ctx_ssot_patch', { scope, expected_version: 0, goal: 'Must not replace' })).text
          assert.equal(conflict.error_code, 'VERSION_CONFLICT')
          assert.deepEqual([conflict.scope, conflict.expected_version, conflict.current_version], [scope, 0, 1])
          assert.equal((await tool('ctx_get', { handle: 'ctx://wire:sample/missing' })).text.handle, 'ctx://wire:sample/missing')
          const noSection = await tool('ctx_get', { handle, section: 'Heading: 示例' })
          assert.equal(noSection.text.section, 'Heading: 示例')
          const contextError = await tool('ctx_get', { handle, section: 'Heading (C:/secret/' + privateMarker + ')' })
          assert.equal(contextError.text.error_code, 'SECTION_NOT_FOUND')
          assert.equal(contextError.text.handle, handle)
          const pathLikeHandle = await tool('ctx_get', { handle: 'ctx://wire:sample/nested/C:/secret/' + privateMarker })
          assert.equal(pathLikeHandle.text.error_code, 'NOT_FOUND')
          const invalidHandle = await tool('ctx_get', { handle: 'C:/secret/' + privateMarker })
          const invalidKey = await tool('ctx_index', { [privateMarker]: 'caller bytes' })
          for (const reply of [contextError, pathLikeHandle, invalidHandle, invalidKey]) {
            assert.ok(!JSON.stringify(reply).includes(privateMarker))
          }
          assert.equal(invalidHandle.error.code, -32602)
          assert.equal(invalidKey.error.code, -32602)
          assert.equal((await tool('skill_search', { query: 'wire-skill', limit: 10 })).text.hits[0].skill_id, 'wire-skill')
          assert.equal((await tool('skill_search', { query: 'wire-skill', limit: 11 })).error.code, -32602)

          const get = (args) => tool('skill_get', { skill_id: 'wire-skill', ...args })
          for (const args of [{ section: '𠀀'.repeat(501) }, { section: Number.MAX_SAFE_INTEGER + 1 },
            { offset: Number.MAX_SAFE_INTEGER + 1 }, { reference_path: 'x'.repeat(254) + '.md' }]) {
            assert.equal((await get(args)).error.code, -32602)
          }
          const referencePath = `references/${reference}`
          const tiny = await get({ reference_path: referencePath, max_chars: 1 })
          assert.equal(tiny.text.error_code, 'BUDGET_TOO_SMALL')
          assert.equal(tiny.text.min_required_chars, 2)
          const emoji = await get({ reference_path: referencePath, max_chars: 2 })
          assert.equal(emoji.text.text, '🚀')
          assert.equal(emoji.text.next_offset, 2)

          let offset = 0
          let reassembled = ''
          for (let page = 0; page < 12; page += 1) {
            const { text } = await get({ offset, max_chars: 16000 })
            assert.equal(text.offset, offset)
            assert.ok(!hasLoneSurrogate(text.text))
            reassembled += text.text
            if (!text.truncated) {
              assert.equal(text.next_offset, null)
              break
            }
            assert.ok(text.next_offset > offset)
            offset = text.next_offset
          }
          assert.equal(reassembled, body)
          assert.ok((await get({ max_chars: 25 })).text.references.includes(referencePath))

          const denied = await tool('skill_get', { skill_id: 'blocked-skill' })
          assert.equal(denied.result.isError, true)
          assert.deepEqual(denied.text, { error_code: 'IO_ERROR', message: 'Skill storage read failed.' })
          assert.ok(!JSON.stringify(denied).includes(privateMarker))
        } finally {
          const { code, stderr } = await client.close()
          assert.equal(code, 0, stderr.replaceAll(fx.root, '<fixture>'))
          assert.ok(!stderr.includes(privateMarker))
        }
      }
    }
  })

  test('Round 4: real Stdio redacts malformed frames and input, output and storage shutdown faults', () => {
    const fx = createIsolatedSkillEnv()
    const privateMarker = 'synthetic-private-path-and-request'
    const env = { ...process.env, ...fx.env, BOTS_CONTEXT_HUB_DB: fx.dbPath, BCH_DIAGNOSTIC_MARKER: privateMarker }
    const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n'
    for (const frame of [
      'Bad Name ' + privateMarker + ': ignored\r\nContent-Length: 0\r\n\r\n',
      'Content-Length: ' + privateMarker + '\r\n\r\n',
      '{"invalid" ' + privateMarker + '\n'
    ]) {
      const result = spawnSync(process.execPath, [SERVER_PATH], { env, input: frame, encoding: 'utf8', timeout: 5000 })
      assert.equal(result.status, 0)
      assert.match(result.stdout, /-32700/)
      assert.ok(!result.stdout.includes(privateMarker))
      assert.equal(result.stderr, '')
    }

    const preload = path.join(fx.root, 'diagnostic-fixture.mjs')
    const storeModule = new URL('./store.mjs', import.meta.url).href
    fs.writeFileSync(preload, `
      import { ContextHubStore } from ${JSON.stringify(storeModule)}
      const mode = process.env.BCH_DIAGNOSTIC_MODE
      const fault = () => new Error('C:/secret/' + process.env.BCH_DIAGNOSTIC_MARKER)
      if (mode === 'input') {
        const on = process.stdin.on
        process.stdin.on = function (event, ...args) {
          const result = on.call(this, event, ...args)
          if (event === 'data') queueMicrotask(() => this.emit('error', fault()))
          return result
        }
      }
      if (mode === 'output') process.stdout.write = () => { throw fault() }
      if (mode === 'output-end') process.stdout.end = () => { throw fault() }
      if (mode === 'store-close') ContextHubStore.prototype.close = () => { throw fault() }
    `)
    for (const [mode, input, line] of [
      ['input', ping, 'Context Hub input stream failed.'],
      ['output', ping, 'Context Hub output stream failed.'],
      ['output-end', 'Content-Length: abc\r\n\r\n', 'Context Hub output stream failed.'],
      ['store-close', ping, 'Context Hub storage close failed.']
    ]) {
      const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, SERVER_PATH], {
        env: { ...env, BCH_DIAGNOSTIC_MODE: mode }, input, encoding: 'utf8', timeout: 5000
      })
      assert.equal(result.status, 1, mode)
      assert.equal(result.stderr.trim(), line, mode)
      assert.ok(!result.stdout.includes(privateMarker), mode)
    }
  })

  test('tools/list preserves 6 ctx_* tools + appends skill_search/skill_get in fixed order, and supports CJK search, sectioned get, surrogate BUDGET_TOO_SMALL, reference path traversal guard, and 64KiB wire budget', async () => {
    const fx = createIsolatedSkillEnv()
    seedSkill(
      fx.globalSkillsDir,
      'principle-fix-root-causes',
      [
        '---',
        'name: principle-fix-root-causes',
        'description: Apply when debugging root causes. 根因排查原则。',
        'upstream-version: 1.2.0',
        '---',
        '# 根因排查',
        'SECRET_BODY_SHOULD_NOT_LEAK_IN_SEARCH',
        '## Emoji Section',
        '🚀Rocket and details.',
        '## Wire Budget Section',
        '\t'.repeat(16000)
      ].join('\n'),
      {
        references: {
          'guide.md': '# Reference Guide\n\nDetailed reference notes for root cause analysis.'
        },
        scripts: {
          'check.mjs': 'console.log("ok")'
        }
      }
    )

    // Create an external secret file + escaping symlinks + hardlink inside references/ to test security guards.
    const outsideSecret = path.join(fx.root, 'outside-secret.md')
    fs.writeFileSync(outsideSecret, '# TOP SECRET', 'utf8')
    const refsDir = path.join(fx.globalSkillsDir, 'principle-fix-root-causes', 'references')
    const escapeLink = path.join(refsDir, 'escape.md')
    let fileSymlinkCreated = false
    try {
      fs.symlinkSync(outsideSecret, escapeLink, 'file')
      fileSymlinkCreated = true
    } catch (err) {
      if (process.platform !== 'win32') throw err
      // On Windows without Developer Mode, file symlinks may fail with EPERM; directory junction covers symlink escape too.
    }
    const escapeDirLink = path.join(refsDir, 'escape-dir')
    fs.symlinkSync(fx.root, escapeDirLink, process.platform === 'win32' ? 'junction' : 'dir')

    const hardlinkEscape = path.join(refsDir, 'hardlink.md')
    fs.linkSync(outsideSecret, hardlinkEscape)

    // Seed a skill whose `references` entry is a regular file (not a directory) to verify non-symlink PATH_ESCAPE.
    seedSkill(
      fx.globalSkillsDir,
      'non-dir-refs',
      '---\nname: non-dir-refs\ndescription: Skill with non-directory references file\n---\n# Non Dir Refs\nBody'
    )
    fs.writeFileSync(path.join(fx.globalSkillsDir, 'non-dir-refs', 'references'), 'not a dir', 'utf8')

    const client = createMcpClient(fx.dbPath, fx.env)
    try {
      const init = await client.request('initialize', VALID_INIT_2025)
      assert.equal(init.msg.result.serverInfo.version, '0.10.0')
      client.notify('notifications/initialized', {})

      const listRes = await client.request('tools/list', {})
      const toolNames = listRes.msg.result.tools.map((t) => t.name)
      assert.deepEqual(toolNames, [
        'ctx_put',
        'ctx_index',
        'ctx_get',
        'ctx_search',
        'ctx_ssot_get',
        'ctx_ssot_patch',
        'skill_search',
        'skill_get'
      ])

      // CJK literal search + category filter + no body leakage
      const searchRes = await client.request('tools/call', {
        name: 'skill_search',
        arguments: { query: '根因排查', category: 'pstack-principle', limit: 5 }
      })
      const searchBody = searchRes.msg.result.structuredContent
      assert.equal(searchBody.count, 1)
      assert.equal(searchBody.hits[0].skill_id, 'principle-fix-root-causes')
      assert.equal(searchBody.hits[0].has_references, true)
      assert.equal(searchBody.hits[0].has_scripts, true)
      assert.ok(!JSON.stringify(searchBody).includes('SECRET_BODY_SHOULD_NOT_LEAK_IN_SEARCH'))

      // Sectioned get by heading keyword
      const secRes = await client.request('tools/call', {
        name: 'skill_get',
        arguments: { skill_id: 'principle-fix-root-causes', section: 'Emoji Section' }
      })
      assert.match(secRes.msg.result.structuredContent.text, /🚀Rocket/)

      // Surrogate pair BUDGET_TOO_SMALL when max_chars=1 lands on 🚀
      const emojiText = secRes.msg.result.structuredContent.text
      const rocketOffset = emojiText.indexOf('🚀')
      const budgetErr = await client.request('tools/call', {
        name: 'skill_get',
        arguments: {
          skill_id: 'principle-fix-root-causes',
          section: 'Emoji Section',
          offset: rocketOffset,
          max_chars: 1
        }
      })
      assert.equal(budgetErr.msg.result.isError, true)
      assert.equal(budgetErr.msg.result.structuredContent.error_code, 'BUDGET_TOO_SMALL')
      assert.equal(budgetErr.msg.result.structuredContent.min_required_chars, 2)

      // Read valid references/guide.md
      const refRes = await client.request('tools/call', {
        name: 'skill_get',
        arguments: { skill_id: 'principle-fix-root-causes', reference_path: 'references/guide.md' }
      })
      assert.equal(refRes.msg.result.structuredContent.file_path, 'references/guide.md')
      assert.match(refRes.msg.result.structuredContent.text, /Detailed reference notes/)

      // Block path traversal ../, nested ../.., and absolute paths (-32602 INVALID_PARAMS)
      const travRes = await client.request('tools/call', {
        name: 'skill_get',
        arguments: { skill_id: 'principle-fix-root-causes', reference_path: '../SKILL.md' }
      })
      assert.equal(travRes.msg.error?.code, -32602)

      const nestedTravRes = await client.request('tools/call', {
        name: 'skill_get',
        arguments: { skill_id: 'principle-fix-root-causes', reference_path: 'references/../../outside-secret.md' }
      })
      assert.equal(nestedTravRes.msg.error?.code, -32602)

      const absRes = await client.request('tools/call', {
        name: 'skill_get',
        arguments: { skill_id: 'principle-fix-root-causes', reference_path: outsideSecret }
      })
      assert.equal(absRes.msg.error?.code, -32602)

      // Symlink escape (file symlink on POSIX / Developer Mode, and directory symlink/junction on all platforms) -> SYMLINK_NOT_ALLOWED
      if (process.platform !== 'win32') {
        assert.equal(fileSymlinkCreated, true)
      }
      if (fileSymlinkCreated) {
        const escRes = await client.request('tools/call', {
          name: 'skill_get',
          arguments: { skill_id: 'principle-fix-root-causes', reference_path: 'references/escape.md' }
        })
        assert.equal(escRes.msg.result.isError, true)
        assert.equal(escRes.msg.result.structuredContent.error_code, 'SYMLINK_NOT_ALLOWED')
      }

      const escDirRes = await client.request('tools/call', {
        name: 'skill_get',
        arguments: { skill_id: 'principle-fix-root-causes', reference_path: 'references/escape-dir/outside-secret.md' }
      })
      assert.equal(escDirRes.msg.result.isError, true)
      assert.equal(escDirRes.msg.result.structuredContent.error_code, 'SYMLINK_NOT_ALLOWED')

      // Non-symlink boundary escape (same-volume hardlink & non-directory references entry) -> PATH_ESCAPE
      const hardlinkRes = await client.request('tools/call', {
        name: 'skill_get',
        arguments: { skill_id: 'principle-fix-root-causes', reference_path: 'references/hardlink.md' }
      })
      assert.equal(hardlinkRes.msg.result.isError, true)
      assert.equal(hardlinkRes.msg.result.structuredContent.error_code, 'PATH_ESCAPE')

      const nonDirRefRes = await client.request('tools/call', {
        name: 'skill_get',
        arguments: { skill_id: 'non-dir-refs', reference_path: 'references/guide.md' }
      })
      assert.equal(nonDirRefRes.msg.result.isError, true)
      assert.equal(nonDirRefRes.msg.result.structuredContent.error_code, 'PATH_ESCAPE')

      // 64 KiB wire frame budget on 16K tabs inside skill_get
      const wireRes = await client.request('tools/call', {
        name: 'skill_get',
        arguments: { skill_id: 'principle-fix-root-causes', section: 'Wire Budget Section', max_chars: 16000 }
      })
      assert.equal(wireRes.msg.error, undefined)
      assert.ok(wireRes.frameBytes <= MAX_RESPONSE_FRAME_BYTES)
      assert.equal(wireRes.msg.result.structuredContent.truncated, true)
      assert.match(wireRes.msg.result.structuredContent.truncation_notice, /skill_get/)

      // v0.7.0: ctx_get smart TOC preview for docs > 8192 chars, bypassed by full=true / section / offset / max_chars
      const longDoc = [
        '# Overview',
        'A'.repeat(3000),
        '## Architecture',
        'B'.repeat(3500),
        '## Verification',
        'C'.repeat(3500)
      ].join('\n')
      await client.request('tools/call', {
        name: 'ctx_put',
        arguments: { scope: 'v070', key: 'long-doc', title: 'Long Doc', summary: 'Over 8KiB', content: longDoc }
      })

      const smartRes = await client.request('tools/call', {
        name: 'ctx_get',
        arguments: { handle: 'ctx://v070/long-doc' }
      })
      const smartBody = smartRes.msg.result.structuredContent
      assert.equal(smartBody.smart_toc_preview, true)
      assert.equal(smartBody.truncated, true)
      assert.ok(smartBody.returned_chars <= 4096)
      assert.equal(smartBody.sections.length, 3)
      assert.match(smartBody.truncation_notice, /Smart TOC preview/)
      assert.match(smartBody.truncation_notice, /full=true/)

      const fullRes = await client.request('tools/call', {
        name: 'ctx_get',
        arguments: { handle: 'ctx://v070/long-doc', full: true }
      })
      const fullBody = fullRes.msg.result.structuredContent
      assert.equal(fullBody.smart_toc_preview, undefined)
      assert.equal(fullBody.truncated, false)
      assert.equal(fullBody.returned_chars, longDoc.length)

      const secGetRes = await client.request('tools/call', {
        name: 'ctx_get',
        arguments: { handle: 'ctx://v070/long-doc', section: 'Verification' }
      })
      assert.equal(secGetRes.msg.result.structuredContent.smart_toc_preview, undefined)
      assert.match(secGetRes.msg.result.structuredContent.text, /## Verification/)

      const badFullRes = await client.request('tools/call', {
        name: 'ctx_get',
        arguments: { handle: 'ctx://v070/long-doc', full: 'yes' }
      })
      assert.equal(badFullRes.msg.error?.code, -32602)

      // v0.7.0: 8-tool schema stays trimmed below 7,200 chars (down from 8,221 in v0.6.1)
      assert.ok(JSON.stringify(listRes.msg.result.tools).length < 7200)
    } finally {
      await client.close()
    }
  })
})
