/**
 * 「授权全部路径」开关与它的合成根。
 *
 * ## 这个开关解决什么
 *
 * 桥的默认模型是**白名单**：用户登记授权根，设备再逐根授权（`device_roots`），
 * 所有文件接口、会话列表、工作区列表都在这份交集里过滤。它挡住了越权，也带来一个
 * 反复出现的摩擦：agent 在根外干活（`D:\Programs\Toonflow-app\data\…` 这种），
 * 手机端就既看不到这个会话，也点不开它产出的图。
 *
 * 开关打开后**不再按根过滤**：所有会话/工作区可见，文件读写按用户给的绝对路径走。
 * 默认关闭，且只能由**回环管理员**（DSH 设置面板）打开 —— 这是本仓第一条
 * 「一键取消白名单」的开关，所以它必须显式、可追溯（走 `audit`）、可立刻关回去。
 *
 * ## 合成根是什么
 *
 * 下游（`path-policy.ts` 的 `resolveAuthorizedPath`、`files.*`、`/roots/{id}/content`）
 * 全都只认「一个 `StoredRoot` + 相对路径」。所以最省事也最不容易漏的做法，是把
 * **盘符根**（Windows 的 `D:\`、POSIX 的 `/`）伪造成一条 `StoredRoot`：
 *
 * - id 形如 `all-paths:D` / `all-paths:root`，能编进 URL 路径段；
 * - `realPath` 是盘符根，越界与符号链接校验因此照常生效（`..` 逃逸、中间段 symlink 仍被拒）；
 * - **不落 `roots` 表**。落表会污染授权根列表、还会被设备根授权/删除逻辑牵连；
 *   而 `trash.root_id` / `audit.root_id` 都没有外键（见 `db/migrations.ts`），
 *   所以回收站与审计可以直接记合成根 id。
 *
 * ## 最长匹配优先
 *
 * `matchAuthorizedRootResolved()` 取最长匹配，合成根的 `realPath` 一定比已登记的
 * 具体根短，所以已登记的根永远优先 —— 同一个文件既在 `D:\` 下又在
 * `D:\Programs\Toonflow-app` 下时，仍然报后者（客户端拿到的 rootId 更具体）。
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { Principal } from '../shared/contracts.ts'
import type { StoredRoot } from './database.ts'

/** 设置键（`settings` 表，与 `remote_enabled` / `listener_host` 同族）。 */
export const ALL_PATHS_SETTING = 'allow_all_paths'

/** 合成根 id 前缀。 */
export const ALL_PATHS_ROOT_PREFIX = 'all-paths:'

/** 只要读得到这个键就够了（测试里常传一个假对象）。 */
export interface SettingsSource {
  getSetting(key: string): string | undefined
}

export interface RootSource extends SettingsSource {
  listRoots(): StoredRoot[]
}

/**
 * 开关开着吗。
 *
 * 允许 `source` 缺省：有些 WS 入口把 `database` 声明成可选的（例如会话网关的建会话分支），
 * 拿不到库时就等于「开关不可知」，按默认关处理 —— 宁可少放行，不可少挡。
 */
export function allowAllPaths(source: SettingsSource | undefined): boolean {
  return source?.getSetting(ALL_PATHS_SETTING) === 'true'
}

export function writeAllowAllPaths(source: { setSetting(key: string, value: string): void }, enabled: boolean): void {
  source.setSetting(ALL_PATHS_SETTING, enabled ? 'true' : 'false')
}

export function isAllPathsRootId(rootId: string): boolean {
  return rootId.startsWith(ALL_PATHS_ROOT_PREFIX)
}

/**
 * 盘符探测结果缓存 30 秒。
 *
 * 为什么要有缓存：`rootsForPrincipal()` 在每个文件帧、每次会话列表里都会被调，
 * 而盘符探测是 26 次 `existsSync`。Windows 上不存在的盘符返回很快，但没必要
 * 每帧都问一遍；30 秒的陈旧窗口对「插上 U 盘」这种场景也够用。
 */
const VOLUME_CACHE_MS = 30_000
let volumeCache: { at: number; roots: StoredRoot[] } | undefined

function probeVolumeRoots(): string[] {
  if (path.sep !== '\\') return [path.parse(process.cwd()).root || '/']
  const found: string[] = []
  for (let code = 65; code <= 90; code += 1) {
    const volume = `${String.fromCharCode(code)}:\\`
    if (existsSync(volume)) found.push(volume)
  }
  // 一个都没探到（极少见：容器里 cwd 在 UNC 路径上）就退回 cwd 所在卷，
  // 保证开关打开后至少还能读到自己所在的盘，而不是变成一个空列表。
  if (found.length === 0) found.push(path.parse(process.cwd()).root)
  return found
}

/** 盘符根 → 合成根 id 的尾段。盘符只留字母（`D:\` → `D`）。 */
function volumeKey(volumeRoot: string): string {
  return path.sep === '\\' ? volumeRoot.slice(0, 1).toUpperCase() : 'root'
}

/** 当前存在的合成根（Windows：每个盘符一条；POSIX：`/` 一条）。 */
export function allPathsRoots(): StoredRoot[] {
  const now = Date.now()
  if (volumeCache !== undefined && now - volumeCache.at < VOLUME_CACHE_MS) return volumeCache.roots
  const roots = probeVolumeRoots().map(volumeRoot => ({
    id: ALL_PATHS_ROOT_PREFIX + volumeKey(volumeRoot),
    label: volumeRoot,
    realPath: volumeRoot,
    createdAt: 0,
  }))
  volumeCache = { at: now, roots }
  return roots
}

/** 合成根 id → 根；不是合成根就返回 undefined。 */
export function syntheticRootFor(rootId: string): StoredRoot | undefined {
  if (!isAllPathsRootId(rootId)) return undefined
  return allPathsRoots().find(root => root.id === rootId)
}

/**
 * 解析绝对路径时可以用的**全部**根（不看 principal）。
 *
 * 用在「这个会话/这条路径落在哪个根里」这类**与设备无关**的推导上：
 * `sessionRootId()` 会把它算出来的 rootId 缓存起来给所有 principal 复用，
 * 所以它只能用 host 级的根集合 —— 一旦按设备算，先连上的那台手机就会把答案钉死给所有人
 * （`rootIds` 不再被读，见 `chat-adapter.ts` 的缓存说明）。
 */
export function rootsForResolution(source: RootSource): StoredRoot[] {
  const all = source.listRoots()
  if (!allowAllPaths(source)) return all
  const seen = new Set(all.map(root => root.id))
  return [...all, ...allPathsRoots().filter(root => !seen.has(root.id))]
}

/**
 * principal 能看到的根。
 *
 * 这是**所有根列表的唯一来源**：路由层、WS 层、会话列表、工作区列表都走它。
 * 开关关闭时行为与以前逐字相同（只是换了写法）。
 *
 * 开关打开时**整份忽略设备根授权**（`device_roots` 与 `rootIds`），返回「所有已登记根 +
 * 合成根」。为什么不只是末尾追加合成根：那样设备会处在一个自相矛盾的位置 ——
 * `D:\Programs\Toonflow-app` 明明经 `all-paths:D` 读得到，却因为它不在自己的
 * `device_roots` 里而看不见这个根、也看不见根里的会话。开关的语义是「不再按根过滤」，
 * 半过滤半放行只会让客户端无从解释自己看到的东西。
 */
export function rootsForPrincipal(source: RootSource, principal: Principal): StoredRoot[] {
  if (allowAllPaths(source)) return rootsForResolution(source)
  const all = source.listRoots()
  return principal.rootIds === 'all' ? all : all.filter(root => principal.rootIds.has(root.id))
}
