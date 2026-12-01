/**
 * 「授权全部路径」开关（`src/host/all-paths.ts`）的回归用例。
 *
 * 这条开关的意义是**一键取消授权根白名单**，所以用例分三段钉住它：
 *
 * 1. 默认关：行为与以前逐字相同（根外路径 404 / 403，设备根授权照旧生效）；
 * 2. 打开后：根外的绝对路径能解析、能读字节、能列目录，且 `..` 逃逸仍然被拒；
 * 3. 开关本身只能从 `/manage/all-paths` 改，每次改动落一条 `paths.allow_all` 审计。
 *
 * 用假的 `res` 直接调路由函数，不起 HTTP 服务器 —— 这一层要验的是**判据**，
 * 传输层（回环管理员门禁）由 `admin-loopback-escalation.spec.ts` 覆盖。
 */
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { TestCleanup } from './test-cleanup.ts'
import {
  ALL_PATHS_SETTING,
  allPathsRoots,
  allowAllPaths,
  isAllPathsRootId,
  rootsForPrincipal,
  syntheticRootFor,
} from '../src/host/all-paths.ts'
import { AuthService } from '../src/host/auth.ts'
import { WorkspaceDatabase } from '../src/host/database.ts'
import { FileService } from '../src/host/file-service.ts'
import { ApiError } from '../src/host/errors.ts'
import { authorizedRoots, manageRoots, requireRoot, rootsApi } from '../src/host/routes/files.ts'
import { type ApiRouteCtx } from '../src/host/routes/shared.ts'
import { type DevicePrincipal, DEVICE_SCOPES } from '../src/shared/contracts.ts'

const cleanup = new TestCleanup()

afterEach(async () => {
  await cleanup.dispose()
})

interface FakeResponse {
  status: number
  body: string
  headers: Record<string, string>
  /** 流式响应读完（`pipe` 触发 `end` 之后）才 resolve；非流式用例不用等它。 */
  done: Promise<void>
}

/**
 * 只实现路由用到的那几个方法，够断言状态码与 body。
 *
 * 必须是**真的可写流**：`dispatchContent` 读文件那条路是
 * `files.streamContent(descriptor).pipe(res)`（`src/host/routes/files.ts:417`），
 * 一个只有 `end()` 的普通对象会炸在 `dest.on is not a function`。
 * 写完的字节攒在 `chunks` 里，`end()` 时拼成 `out.body`。
 */
function fakeRes(): { res: unknown; out: FakeResponse } {
  const chunks: Buffer[] = []
  let markDone = (): void => {}
  const out: FakeResponse = {
    status: 0,
    body: '',
    headers: {},
    done: new Promise<void>(resolve => { markDone = resolve }),
  }
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      chunks.push(Buffer.from(chunk))
      done()
    },
    final(done) {
      out.body = Buffer.concat(chunks).toString('utf8')
      markDone()
      done()
    },
  })
  const streamEnd = sink.end.bind(sink) as (...args: unknown[]) => unknown
  const res = Object.assign(sink, {
    setHeader: (name: string, value: string) => { out.headers[name.toLowerCase()] = value },
    writeHead: (status: number, headers?: Record<string, string>) => {
      out.status = status
      for (const [name, value] of Object.entries(headers ?? {})) out.headers[name.toLowerCase()] = value
      return res
    },
    end: (chunk?: unknown) => {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      return streamEnd()
    },
  })
  return { res, out }
}

async function harness() {
  const base = await mkdtemp(path.join(os.tmpdir(), 'daw-allpaths-'))
  cleanup.dir(base)
  const database = cleanup.db(new WorkspaceDatabase(path.join(base, 'state')))
  const files = new FileService(database, () => undefined)
  const auth = new AuthService(database)
  /** 授权根：只有 base/root 这一棵，根外的 base/outside 默认碰不到。 */
  const rootDir = path.join(base, 'root')
  const outsideDir = path.join(base, 'outside')
  await mkdir(rootDir)
  await mkdir(outsideDir)
  await writeFile(path.join(rootDir, 'inside.txt'), 'inside')
  await writeFile(path.join(outsideDir, 'outside.txt'), 'outside')
  const root = await database.addRoot(rootDir, 'Root')
  const options = { database, auth, files, maxUploadBytes: 1024 * 1024 }
  /** 造一份路由上下文：假 `res` 会跟着返回，断言时直接读 `out`。`body` 走异步迭代器，与 `readBytes` 的读法一致。 */
  const callWith = (principal: DevicePrincipal, pathname: string, method = 'GET', body?: unknown) => {
    const { res, out } = fakeRes()
    const text = body === undefined ? '' : JSON.stringify(body)
    const req = body === undefined
      ? { method, headers: {} }
      : {
          method,
          headers: { 'content-length': String(Buffer.byteLength(text)) },
          async *[Symbol.asyncIterator]() {
            yield Buffer.from(text)
          },
        }
    const ctx = {
      options,
      bff: {} as never,
      req,
      res,
      url: new URL(`http://127.0.0.1${pathname}`),
      method,
      pathname: new URL(`http://127.0.0.1${pathname}`).pathname,
      requestId: 'req-1',
      principal,
    } as unknown as ApiRouteCtx
    return { ctx, out }
  }
  const device: DevicePrincipal = {
    kind: 'device',
    id: 'device-1',
    name: 'Phone',
    scopes: new Set(DEVICE_SCOPES),
    rootIds: new Set([root.id]),
  }
  return { base, database, files, options, root, rootDir, outsideDir, device, callWith }
}

function resolveQuery(target: string): string {
  return `/api/v1/roots/resolve?path=${encodeURIComponent(target)}`
}

describe('all-paths switch', () => {
  it('is off by default and leaves the root list untouched', async () => {
    const h = await harness()
    expect(allowAllPaths(h.database)).toBe(false)
    expect(rootsForPrincipal(h.database, h.device).map(root => root.id)).toEqual([h.root.id])
    expect(allPathsRoots().length).toBeGreaterThan(0)
    expect(allPathsRoots().every(root => isAllPathsRootId(root.id))).toBe(true)
  })

  it('appends one synthetic root per volume when enabled', async () => {
    const h = await harness()
    h.database.setSetting(ALL_PATHS_SETTING, 'true')
    const ids = rootsForPrincipal(h.database, h.device).map(root => root.id)
    expect(ids[0]).toBe(h.root.id)
    expect(ids.slice(1).every(id => isAllPathsRootId(id))).toBe(true)
    // 合成根按正斜杠拼进 URL 也要能反解出来
    for (const id of ids.slice(1)) {
      const synthetic = syntheticRootFor(id)
      expect(synthetic?.realPath).toBeTypeOf('string')
      expect(path.isAbsolute(synthetic?.realPath ?? '')).toBe(true)
    }
  })

  it('keeps rejecting an outside path while the switch is off', async () => {
    const h = await harness()
    const { ctx } = h.callWith(h.device, resolveQuery(path.join(h.outsideDir, 'outside.txt')))
    await expect(rootsApi(ctx)).rejects.toMatchObject({ code: 'PATH_OUTSIDE_ROOTS' })
    const { ctx: contentCtx } = h.callWith(
      h.device,
      `/api/v1/roots/${encodeURIComponent(allPathsRoots()[0]!.id)}/content?path=outside.txt`,
    )
    await expect(rootsApi(contentCtx)).rejects.toMatchObject({ status: 403, code: 'ROOT_FORBIDDEN' })
  })

  it('resolves and serves an outside path once enabled', async () => {
    const h = await harness()
    h.database.setSetting(ALL_PATHS_SETTING, 'true')
    const target = path.join(h.outsideDir, 'outside.txt')
    const { ctx, out } = h.callWith(h.device, resolveQuery(target))
    await rootsApi(ctx)
    expect(out.status).toBe(200)
    const body = JSON.parse(out.body) as { rootId: string; path: string }
    expect(isAllPathsRootId(body.rootId)).toBe(true)

    // 解析出来的 rootId + 相对路径必须真能取到字节 —— 这才是「图片能显示」的判据。
    const { ctx: contentCtx, out: contentOut } = h.callWith(
      h.device,
      `/api/v1/roots/${encodeURIComponent(body.rootId)}/content?path=${encodeURIComponent(body.path)}`,
    )
    await rootsApi(contentCtx)
    await contentOut.done
    expect(contentOut.status).toBe(200)
    expect(contentOut.body).toBe('outside')
  })

  it('still refuses .. escapes through a synthetic root', async () => {
    const h = await harness()
    h.database.setSetting(ALL_PATHS_SETTING, 'true')
    const rootId = encodeURIComponent(allPathsRoots()[0]!.id)
    const { ctx } = h.callWith(h.device, `/api/v1/roots/${rootId}/content?path=../../etc/passwd`)
    await expect(rootsApi(ctx)).rejects.toMatchObject({ status: 400, code: 'PATH_INVALID' })
  })

  it('lets a device that was never granted the root see it, and only while enabled', async () => {
    const h = await harness()
    const stranger: DevicePrincipal = { ...h.device, rootIds: new Set(['some-other-root']) }
    const target = h.rootDir
    await expect(
      rootsApi(h.callWith(stranger, resolveQuery(target)).ctx),
    ).rejects.toMatchObject({ code: 'PATH_OUTSIDE_ROOTS' })

    h.database.setSetting(ALL_PATHS_SETTING, 'true')
    const { ctx, out } = h.callWith(stranger, resolveQuery(target))
    await rootsApi(ctx)
    expect(out.status).toBe(200)
    // 设备根授权被忽略，但它仍然能拿到那个已登记的根（最长匹配）
    expect(authorizedRoots(ctx, stranger).map(root => root.id)).toContain(h.root.id)
    expect(requireRoot(ctx, stranger, h.root.id).id).toBe(h.root.id)
  })

  it('only changes through /manage/all-paths and records an audit row', async () => {
    const h = await harness()
    const { ctx, out } = h.callWith(h.device, '/manage/all-paths')
    await manageRoots(ctx)
    expect(out.status).toBe(200)
    expect(JSON.parse(out.body)).toEqual({ enabled: false })

    const { ctx: putCtx, out: putOut } = h.callWith(h.device, '/manage/all-paths', 'PUT', { enabled: true })
    await manageRoots(putCtx)
    expect(putOut.status).toBe(200)
    expect(JSON.parse(putOut.body)).toEqual({ enabled: true })
    expect(h.database.getSetting(ALL_PATHS_SETTING)).toBe('true')
    expect(h.database.listAudit(50).some(row => row.action === 'paths.allow_all')).toBe(true)

    const { ctx: badCtx } = h.callWith(h.device, '/manage/all-paths', 'PUT', { enabled: 'yes' })
    await expect(manageRoots(badCtx)).rejects.toBeInstanceOf(ApiError)
  })
})
