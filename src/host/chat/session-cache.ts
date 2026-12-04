/**
 * `sessions` / `models` 帧的短 TTL 缓存。
 *
 * ## 它解决什么
 *
 * 手机端打开大厅、切换分组、从会话返回，都会重发一次 `sessions` 帧；而
 * `listSessions()` 每次要做三件重活：问内核 `sessions.list` + `workspace.list`、
 * 对**每一条**会话 `await matchRootResolved()`（每条一到两次 `realpath`），
 * 再按工作区拼视图。连着刷几下，几百毫秒就落在事件循环里。
 *
 * `models` 同理：一个会话的模型清单在一次浏览里会被问好几遍（进会话、切模型面板、
 * 回来再看），而它几乎不变。
 *
 * ## 为什么用 TTL 而不是失效通知
 *
 * 内核**没有**「会话列表变了」这类全局事件（事件是逐会话的），桥只能猜。TTL 是**有界**的
 * 猜：最坏情况下客户端看到 3 秒前的列表。真正的坑不在这里 —— 是「我刚改完，列表没变」，
 * 所以所有写操作（新建 / fork / 改名 / 归档 / 置顶 / 工作区改名删除 / 选模型 / 选预设）
 * 都**主动作废**，缓存只剩下「别人在别处改的东西最多晚 3 秒」这一种迟到。
 *
 * ## 谁不许用它（重要）
 *
 * 入口是**显式开关**：调用方必须传 `cached: true`，默认不吃缓存。以下几条路径一律不传：
 *
 * - `requireSession()` / `isSessionAuthorized()`（`access.ts`）：那是**授权判据**，
 *   不是列表。吃了 3 秒旧的可见性 = 让「刚被移出授权根」的会话多活 3 秒。
 * - `pushSessionStatus()`（`ws-handler.ts`）：订阅后补推要的是**此刻**的 `running`，
 *   迟到的快照会把正在跑的轮次判成「已结束」，手机上表现为回复被吞。
 * - `ws-file-transfer.ts` 的取字节前置判可见性：同上，属于授权。
 *
 * ## 键与上限
 *
 * 键 = `<kind>:<id>:<roots>`。`roots` 进键是必须的：可见会话集合由授权根决定，
 * 不带上它就会让「刚被加了一根」的设备读到另一份列表。`allow_all_paths` 开关不显式进键
 * （它一开，所有 principal 都拿到同一份 host 级根集合），由写入口直接作废（见
 * `routes/files.ts`）。桶数上限 {@link MAX_PRINCIPALS}，按插入顺序丢最老的 —— 这是
 * 「进程里连过一百台设备」时的兜底，不是常态。
 */
import type { Principal } from '../../shared/contracts.ts'
import type { ChatSessionView, SessionModelsView } from '../chat-contracts.ts'

/** 会话列表的保鲜期。比一次大厅刷新的节奏略长，又不至于让人察觉「没变」。 */
export const SESSIONS_TTL_MS = 3_000

/** 模型清单的保鲜期。它由用户逐个选，变化比会话列表慢得多。 */
export const MODELS_TTL_MS = 10_000

/** 分片上限（每个 principal 一份）。超过就丢最老的。 */
export const MAX_PRINCIPALS = 64

interface Entry<T> {
  expiresAt: number
  value: T
}

interface SessionBucket {
  active?: Entry<ChatSessionView[]>
  archived?: Entry<ChatSessionView[]>
}

const sessionBuckets = new Map<string, SessionBucket>()
const modelEntries = new Map<string, Entry<SessionModelsView>>()

/**
 * principal 分片键。
 *
 * `rootIds` 排序后 join：`Set` 的插入顺序会随授权操作变，不排序就会因为
 * 「同一个授权集合、两种顺序」各占一份缓存。`'all'`（回环管理员）单独一个标记。
 *
 * 「授权全部路径」那一位**必须进键**：它逐设备存在 `devices.allow_all_paths`
 * 里，不体现在 `rootIds` 上。漏掉的话，同一台设备关掉授权位之后 3 秒内仍会命中
 * 关掉之前那个桶 —— 看得见盘符外的东西。见 `PITFALLS.md` §缓存把授权判据一起吃掉。
 */
function principalKey(principal: Principal): string {
  const roots = principal.rootIds === 'all' ? '*' : [...principal.rootIds].sort().join(',')
  const allPaths = principal.kind === 'device' && principal.allowAllPaths === true ? ':all-paths' : ''
  return `${principal.kind}:${principal.id}:${roots}${allPaths}`
}

/** 桶数到顶时丢最老的（Map 保持插入顺序）。 */
function trimBuckets<T>(map: Map<string, T>): void {
  while (map.size >= MAX_PRINCIPALS) {
    const oldest = map.keys().next()
    if (oldest.done === true) return
    map.delete(oldest.value)
  }
}

function live<T>(entry: Entry<T> | undefined, now: number): T | undefined {
  if (entry === undefined || entry.expiresAt <= now) return undefined
  return entry.value
}

/**
 * 会话列表（按 `archived` 分桶）。
 *
 * 抛错**不落表**：内核 RPC 失败没有结果可缓存，把异常吞成一份空列表才是真事故
 * （手机上表现为「所有会话凭空消失」）。
 */
export async function cachedSessions(
  principal: Principal,
  archived: boolean,
  load: () => Promise<ChatSessionView[]>,
): Promise<ChatSessionView[]> {
  const key = principalKey(principal)
  const bucket = sessionBuckets.get(key)
  const hit = live(archived ? bucket?.archived : bucket?.active, Date.now())
  if (hit !== undefined) return hit
  const value = await load()
  const entry: Entry<ChatSessionView[]> = { expiresAt: Date.now() + SESSIONS_TTL_MS, value }
  if (bucket === undefined) {
    trimBuckets(sessionBuckets)
    sessionBuckets.set(key, archived ? { archived: entry } : { active: entry })
  } else if (archived) {
    bucket.archived = entry
  } else {
    bucket.active = entry
  }
  return value
}

/** 会话列表变了（新建 / fork / 改名 / 归档 / 置顶 / 工作区变动 / 开关切换）。 */
export function invalidateSessions(): void {
  // 整份清掉而不是只清某个 principal：写操作的可见性影响是**跨设备**的
  // （一台手机改了名，另一台也该看到），只清自己那份就会变成两台设备各说各话。
  sessionBuckets.clear()
}

/** 会话的模型清单（键里带 sessionId，不同会话各自一份）。 */
export async function cachedModels(
  principal: Principal,
  sessionId: string,
  load: () => Promise<SessionModelsView>,
): Promise<SessionModelsView> {
  const key = `${principalKey(principal)}\u0000${sessionId}`
  const hit = live(modelEntries.get(key), Date.now())
  if (hit !== undefined) return hit
  const value = await load()
  trimBuckets(modelEntries)
  modelEntries.set(key, { expiresAt: Date.now() + MODELS_TTL_MS, value })
  return value
}

/** 这个会话的模型选择变了（`selectModel`）。 */
export function invalidateModels(principal: Principal, sessionId: string): void {
  modelEntries.delete(`${principalKey(principal)}\u0000${sessionId}`)
}
