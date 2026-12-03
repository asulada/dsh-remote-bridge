/**
 * `sessions` / `models` 的短 TTL 缓存（`src/host/chat/session-cache.ts`）。
 *
 * 盯两件事：
 *
 * 1. **它真的省了活**：同一 principal 在保鲜期内的第二次 `listSessions(… { cached: true })`
 *    不再问内核（`sessions.list` / `workspace.list` 的调用次数就是证据）。
 * 2. **它不会让人怀疑人生**：所有写路径（归档 / 改选择 / 开关切换的调用点）都主动作废；
 *    而**不带** `cached` 的调用（`requireSession()`、订阅补推走的正是这条）永远真的算 ——
 *    那条是授权判据，迟 3 秒就等于越权。
 *
 * 上半段直接打模块（TTL、分桶、上限），下半段走真的 `DshChatAdapter` + 内存库，
 * 确认接线没接错、作废点确实在写路径上。
 */
import { mkdir, mkdtemp, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TestCleanup } from './test-cleanup.ts'
import type { ChatSessionView } from '../src/host/chat-contracts.ts'
import type { DevicePrincipal } from '../src/shared/contracts.ts'
import { DshChatAdapter } from '../src/host/chat-adapter.ts'
import { WorkspaceDatabase } from '../src/host/database.ts'
import {
  MAX_PRINCIPALS,
  MODELS_TTL_MS,
  SESSIONS_TTL_MS,
  cachedModels,
  cachedSessions,
  invalidateModels,
  invalidateSessions,
} from '../src/host/chat/session-cache.ts'

const cleanup = new TestCleanup()

afterEach(async () => {
  vi.useRealTimers()
  await cleanup.dispose()
})

beforeEach(() => {
  // 模块级状态在同一文件的用例之间是共享的。
  invalidateSessions()
})

function principalWith(id: string, roots: string[] = ['root-1']): DevicePrincipal {
  return {
    kind: 'device',
    allowAllPaths: false,
    id,
    name: id,
    scopes: new Set(['chat.read', 'chat.write']),
    rootIds: new Set(roots),
  }
}

/** 只关心 id 的占位会话行：缓存原样存回行本身，不读行内字段。 */
function row(id: string): ChatSessionView {
  return { id } as unknown as ChatSessionView
}

describe('会话列表缓存', () => {
  it('保鲜期内只加载一次，过期后重新加载', async () => {
    vi.useFakeTimers()
    let loads = 0
    const load = async () => {
      loads += 1
      return [row('s1')]
    }

    const principal = principalWith('phone')
    await expect(cachedSessions(principal, false, load)).resolves.toEqual([row('s1')])
    await expect(cachedSessions(principal, false, load)).resolves.toEqual([row('s1')])
    expect(loads).toBe(1)

    // 差 1 毫秒还在保鲜期内 —— TTL 是「从加载完成算起」，不是「从请求发起算起」。
    vi.advanceTimersByTime(SESSIONS_TTL_MS - 1)
    await cachedSessions(principal, false, load)
    expect(loads).toBe(1)

    vi.advanceTimersByTime(1)
    await cachedSessions(principal, false, load)
    expect(loads).toBe(2)
  })

  it('已归档与未归档各用各的桶', async () => {
    let loads = 0
    const principal = principalWith('phone')
    await cachedSessions(principal, false, async () => { loads += 1; return [] })
    await cachedSessions(principal, true, async () => { loads += 1; return [] })
    await cachedSessions(principal, false, async () => { loads += 1; return [] })
    await cachedSessions(principal, true, async () => { loads += 1; return [] })
    expect(loads).toBe(2)
  })

  it('分片键含 principal 与授权根：换设备、换根都不复用', async () => {
    let loads = 0
    const load = async () => {
      loads += 1
      return []
    }
    await cachedSessions(principalWith('phone'), false, load)
    await cachedSessions(principalWith('tablet'), false, load)
    // 同一台设备、根集合变了（刚被授权/收回某个根）→ 必须重算。
    await cachedSessions(principalWith('phone', ['root-1', 'root-2']), false, load)
    // 集合的**插入顺序**不该产生新桶。
    await cachedSessions(principalWith('phone', ['root-3', 'root-2', 'root-1']), false, load)
    await cachedSessions(principalWith('phone', ['root-1', 'root-2', 'root-3']), false, load)
    expect(loads).toBe(4)
  })

  it('invalidateSessions 让下一次调用重新加载', async () => {
    let loads = 0
    const load = async () => {
      loads += 1
      return []
    }
    const principal = principalWith('phone')
    await cachedSessions(principal, false, load)
    invalidateSessions()
    await cachedSessions(principal, false, load)
    expect(loads).toBe(2)
  })

  it('加载抛错不落表（不会把失败缓存成空列表）', async () => {
    const principal = principalWith('phone')
    let attempts = 0
    const failing = async () => {
      attempts += 1
      throw new Error('kernel down')
    }
    await expect(cachedSessions(principal, false, failing)).rejects.toThrow('kernel down')
    await expect(cachedSessions(principal, false, async () => { attempts += 1; return [row('s1')] }))
      .resolves.toEqual([row('s1')])
    expect(attempts).toBe(2)
  })

  it('分片数到顶时丢最老的', async () => {
    let loads = 0
    const load = async () => {
      loads += 1
      return []
    }
    for (let index = 0; index <= MAX_PRINCIPALS; index += 1) {
      await cachedSessions(principalWith(`device-${index}`), false, load)
    }
    expect(loads).toBe(MAX_PRINCIPALS + 1)
    // 最早那个桶已被挤掉 → 再来一次要重算；而最后进来的那个仍在。
    await cachedSessions(principalWith('device-0'), false, load)
    expect(loads).toBe(MAX_PRINCIPALS + 2)
    await cachedSessions(principalWith(`device-${MAX_PRINCIPALS}`), false, load)
    expect(loads).toBe(MAX_PRINCIPALS + 2)
  })
})

describe('模型清单缓存', () => {
  it('10 秒保鲜期，且按会话分桶', async () => {
    vi.useFakeTimers()
    let loads = 0
    const load = async () => {
      loads += 1
      return {
        current: { provider: 'deepseek', model: 'deepseek-v3' },
        routable: true,
        groups: [],
        failures: [],
      }
    }
    const principal = principalWith('phone')
    await cachedModels(principal, 's1', load)
    await cachedModels(principal, 's1', load)
    expect(loads).toBe(1)
    await cachedModels(principal, 's2', load)
    expect(loads).toBe(2)
    vi.advanceTimersByTime(MODELS_TTL_MS)
    await cachedModels(principal, 's1', load)
    expect(loads).toBe(3)
  })

  it('invalidateModels 只清那一个会话', async () => {
    let loads = 0
    const load = async () => {
      loads += 1
      return {
        current: { provider: 'deepseek', model: 'deepseek-v3' },
        routable: true,
        groups: [],
        failures: [],
      }
    }
    // 换一个 principal：模块级状态在同一文件里是共享的，上一条用例留下的条目还在。
    const principal = principalWith('phone-models')
    await cachedModels(principal, 's1', load)
    await cachedModels(principal, 's2', load)
    invalidateModels(principal, 's1')
    await cachedModels(principal, 's1', load)
    await cachedModels(principal, 's2', load)
    expect(loads).toBe(3)
  })
})

/** 只回会话缓存用例需要的那几支内核方法，其余一律不实现（调到了就是接线错了）。 */
function countingApi(projectPath: string) {
  const counts = { sessionsList: 0, workspaceList: 0, models: 0 }
  const ok = <T>(value: T) => ({ result: { ok: true as const, value } })
  let archived = false
  return {
    counts,
    api: {
      sessions: {
        list: async () => {
          counts.sessionsList += 1
          return ok({ items: [{ sessionId: 's1', updatedAt: 1, running: false, blank: false, cwd: projectPath }] })
        },
        models: async () => {
          counts.models += 1
          return ok({
            current: { provider: 'deepseek', model: 'deepseek-v3' },
            routable: true,
            groups: [],
            failures: [],
          })
        },
        selectModel: async (request: { payload: Record<string, unknown> }) => ok({
          selected: {
            provider: request.payload.provider,
            model: request.payload.model,
          },
        }),
        create: async () => ok({ sessionId: 'created' }),
      },
      workspace: {
        list: async () => {
          counts.workspaceList += 1
          return ok({ items: [], archivedSessionIds: archived ? ['s1'] : [], pinnedSessionIds: [] })
        },
        archiveSession: async () => {
          archived = true
          return ok({ archivedSessionIds: ['s1'] })
        },
      },
    },
  }
}

describe('接到 DshChatAdapter 上', () => {
  async function setup() {
    const base = await mkdtemp(path.join(os.tmpdir(), 'daw-cache-'))
    cleanup.dir(base)
    const project = path.join(base, 'project')
    // 授权根必须是**已存在**的目录（`addRoot` 会 realpath + stat）。
    await mkdir(project, { recursive: true })
    const database = cleanup.db(new WorkspaceDatabase(path.join(base, 'state')))
    const root = await database.addRoot(project, 'Project')
    const { api, counts } = countingApi(await realpath(project))
    const adapter = new DshChatAdapter(api as never, database)
    const principal: DevicePrincipal = {
      kind: 'device',
      allowAllPaths: false,
      id: 'phone',
      name: 'Phone',
      scopes: new Set(['chat.read', 'chat.write']),
      rootIds: new Set([root.id]),
    }
    return { adapter, principal, counts }
  }

  it('带 cached 的列表复用一次内核往返，写路径立刻作废', async () => {
    const { adapter, principal, counts } = await setup()

    const first = await adapter.listSessions(principal, { cached: true })
    expect(first.map(item => item.id)).toEqual(['s1'])
    expect(counts.sessionsList).toBe(1)
    expect(counts.workspaceList).toBe(1)

    await adapter.listSessions(principal, { cached: true })
    expect(counts.sessionsList).toBe(1)
    expect(counts.workspaceList).toBe(1)

    // 不带 cached 的调用永远真的算：`requireSession()` 走的正是这条，它要的是此刻的可见性。
    await adapter.listSessions(principal)
    expect(counts.sessionsList).toBe(2)

    // 归档是写路径 → 缓存作废，下一次带 cached 也要重算（并且换到另一个桶）。
    const beforeArchive = counts.sessionsList
    await adapter.archiveSession(principal, 's1')
    const before = counts.sessionsList
    expect(before).toBeGreaterThan(beforeArchive)
    await expect(adapter.listSessions(principal, { cached: true })).resolves.toEqual([])
    expect(counts.sessionsList).toBe(before + 1)
  })

  it('模型清单带 cached 复用，selectModel 立刻作废', async () => {
    const { adapter, principal, counts } = await setup()

    await adapter.models(principal, 's1', { cached: true })
    await adapter.models(principal, 's1', { cached: true })
    expect(counts.models).toBe(1)

    const selected = await adapter.selectModel(principal, 's1', { provider: 'deepseek', model: 'deepseek-r1' })
    expect(selected).toEqual({ provider: 'deepseek', model: 'deepseek-r1' })

    await adapter.models(principal, 's1', { cached: true })
    expect(counts.models).toBe(2)
    // 不带 cached 的模型查询同样永远真的算。
    await adapter.models(principal, 's1')
    expect(counts.models).toBe(3)
  })
})
