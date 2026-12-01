/**
 * 助手正文里的**媒体引用** → 结构化块（issue「助手回复里的图片/视频路径，手机端看不到」）。
 *
 * ## 为什么桥要做这件事，而不是让客户端自己解析
 *
 * 模型回复里出现图片/视频路径的方式至少三种（markdown 图片、markdown 链接、正文裸路径），
 * 各客户端的 markdown 渲染器能力又不同：`host-Chat` 的 Flutter 渲染器**没有图片能力**
 * （`app/lib/ui/md_view.dart` 全文无 image），鸿蒙那边同理。让每个客户端各自解析一遍
 * 路径 = 同一套规则写两遍、还都是"只认 `/` 开头的绝对路径"那种半吊子实现
 * （`app/lib/ui/workspace_link.dart:44` 就是这么把 Windows 的 `D:/…` 判成相对路径的）。
 *
 * 桥在**出网前一次**把路径变成 `{type:'media', mediaType, path, name}`，客户端
 * 只需按 `mediaType` 选渲染器、按 `path` 走已有的 `/roots/resolve` → `/roots/{id}/content`
 * 取字节。一处实现，所有客户端受益。
 *
 * ## 边界（都是刻意的）
 *
 * - **不碰文件系统**：投影是**纯文本变换**，不 `stat`、不探测、不读任何文件。
 *   这一条是安全性的地基，三件事同时成立才敢这么写：① 桥的事件泵是**全局**的
 *   （`access.ts` 的 `startEvents` 一次映射、按订阅者扇出，根本不知道"现在是谁在看"），
 *   在那里 `stat` 就等于**替所有设备去探任意路径**，探测结果（存在性、大小）还会
 *   随帧发给没有该根授权的设备；② 映射是同步纯函数，一次 `statSync` 落在慢盘或
 *   掉线的网络映射盘上会把整个事件循环卡住；③ 块里**不该有任何"只有碰了盘才知道"
 *   的信息 —— 块只复述模型自己写出来的那个路径**,客户端要大小就走 `/roots/resolve`
 *   （那条路由本来就会返回 `size`/`modifiedAt`，且过了授权）。
 * - **只认白名单扩展名**：见 `MEDIA_TYPES`。不在表里的一律不当媒体 —— 宁可少给一个块，
 *   也不要把 `main.ts` 当"未知媒体"塞给客户端。
 * - **绝对路径直接认；相对路径只在调用方递了会话 cwd 基准时才认**：相对路径的基准是
 *   会话 cwd，而历史里没有任何地方写着"这条消息当时的 cwd 是什么"（会话可以换根，
 *   见 `access.ts` 的会话根缓存注释）。所以基准只能由**调用方**给：历史的入口递
 *   `ChatSessionView.cwdAbsolute`。而且只解析 **markdown 图片/链接的目标** ——
 *   正文里裸着的 `data/x.png` 更像人在叙述，拿 cwd 拼成绝对就是凭空造引用。
 *   残余风险仍在：换过根的会话，旧消息里的相对路径会指到新根下的同名文件（见
 *   `resolveMediaPath` 的说明）。这个代价比"模板/脚本产出的相对图一律不显示"
 *   小得多（2026-12-01 真机：模型自己下载出图后用 `![](data/_vimtmp/preview.png)`
 *   引用，手机上什么都没有），且客户端取字节时还会按授权与存在性再挡一次。
 * - **不搬文件、不复制**：`path` 指回原文件。搬进会话目录会复制大文件，而用户要的是
 *   "看到它"，不是"多一份"。
 * - **失败一律静默**：投影是**锦上添花**，不许因为它让整条历史读不出来。
 *   文件不存在/超权限都由客户端在取字节那一步发现（`PATH_NOT_FOUND`/`PATH_OUTSIDE_ROOTS`），
 *   桥不预判、不缓存判断结果。
 * - **`path` 是服务器绝对路径**：与既有的 `deliverables/presented.files[].path`、
 *   `[Image: source: …]` 占位同口径（本插件一直这么传，客户端用 `/roots/resolve` 换 rootId，
 *   那条路由刻意不回绝对根路径，见 `routes/files.ts:23-47`）。这也意味着**授权根外的路径
 *   客户端取不到字节**：块照给，客户端按 `PATH_OUTSIDE_ROOTS` 显示"无法读取"即可。
 */

import { isAbsolute, relative, resolve, sep } from 'node:path'

/** 视为「媒体」的扩展名 → wire 上的 `mediaType`（客户端靠它选渲染器）。 */
const MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
}

/**
 * 单条消息最多投影这么多块。
 *
 * 为什么要有上限：识别是**对每条助手消息的正文做正则扫描**，而历史一次可能返回上百条
 * 消息。模型偶尔会吐一大段路径清单（比如 `ls` 的输出），不设闸就是一条消息几十个块、
 * 读一次历史多出几百个块，白白挤占 2 MiB 的历史字节预算。
 */
export const MEDIA_BLOCK_MAX_PER_MESSAGE = 8

/** 投影选项。`baseDir` 有值才会去解析正文里的相对媒体路径（见文件头）。 */
export interface MediaProjectionOptions {
  /** 单条消息最多投影多少块，缺省 `MEDIA_BLOCK_MAX_PER_MESSAGE`。 */
  maxBlocks?: number
  /**
   * 会话工作目录的**绝对路径**（`ChatSessionView.cwdAbsolute`）。
   *
   * 实时事件那一路**故意不递**：事件泵是全局的（`access.ts` 的 `startEvents` 一次映射、
   * 按订阅者扇出），那里拿不到"这条消息属于哪个会话的哪个 cwd"，硬猜就是把 A 会话的
   * 基准套到 B 上。客户端在 `chat.message.committed` 之后会重拉历史，历史那一路补齐。
   */
  baseDir?: string
}

/** 投影出来的媒体块（wire 形状，见 `API.md` 的「媒体块」一节）。 */
export interface MediaBlockView {
  type: 'media'
  mediaType: string
  path: string
  name: string
}

/**
 * 从正文里挑出**媒体候选路径**（未做 stat，纯文本层）。
 *
 * 三种写法都认：
 * 1. markdown 图片 `![alt](path)` / `![alt](<path with space>)`；
 * 2. markdown 链接 `[text](path)`（只有扩展名命中白名单才算）；
 * 3. 正文裸路径（`D:/…`、`C:\…`、`/…`），前后必须是空白或标点边界。
 *
 * URL（`http://…`）一律不算 —— 那是网络资源，客户端不该拿它去 `/roots/resolve`。
 */
export function mediaRefsInText(text: string): string[] {
  const found: string[] = []
  const push = (raw: string): void => {
    const cleaned = cleanupCandidate(raw)
    if (cleaned !== undefined && !found.includes(cleaned)) found.push(cleaned)
  }

  // ① / ② markdown 的链接目标：`]( … )`，允许 `<…>` 包裹（含空格的路径必须这么写）。
  for (const match of text.matchAll(/!?\[[^\]]*\]\(\s*(?:<([^>\n]+)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)/g)) {
    push(match[1] ?? match[2] ?? '')
  }

  // ③ 裸路径：前后是行首/空白/常见定界符。左定界符里刻意**没有**半角冒号：
  //    加了它 `https://host/a.png` 的 `/host/a.png` 会混进来；全角 `：` 必须有，
  //    中文正文写「图：D:/…」太常见。
  for (const match of text.matchAll(/(?:^|[\s"'`(（【「[｜|：])((?:[A-Za-z]:[\\/]|\/)[^\s"'`()<>[\]（）【】「」，。；、]*)/g)) {
    push(match[1] ?? '')
  }

  // ④ `file://` 前缀的写法（`file:///D:/x.png`）。必须单列一条，因为裸路径那支的
  //    左定界符是空白/引号：`file:` 后面的 `/` 前面是 `:`，那支匹配不到；而把 `:`
  //    加进左定界符又会让 `https://host/a.png` 的 `/host/a.png` 混进来。
  for (const match of text.matchAll(/file:\/\/[^\s"'`()<>[\]（）【】「」，。；、]+/gi)) {
    push(match[0])
  }

  return found.filter(isMediaPath)
}

/**
 * markdown 图片/链接目标里的**相对**路径（绝对路径那批由 `mediaRefsInText` 收走）。
 *
 * 为什么只扫 markdown 目标：正文里裸着的 `data/x.png` 多半是人在叙述"我把图放这儿了"，
 * 拿 cwd 去拼就是凭空造一个指向可疑位置的块；而 `![](…)` / `[…](…)` 是**明确的引用**，
 * 模型写它就是想让读者点开看（2026-12-01 真机的 `![](data/_vimtmp/preview.png)` 正是这种）。
 */
function relativeMediaRefsInText(text: string): string[] {
  const found: string[] = []
  for (const match of text.matchAll(/!?\[[^\]]*\]\(\s*(?:<([^>\n]+)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)/g)) {
    const cleaned = cleanupCandidate(match[1] ?? match[2] ?? '')
    if (cleaned === undefined) continue
    // 绝对路径、协议相对 URL（`//host/a.png`）、页内锚点（`#x`）都不归这支管。
    if (cleaned.startsWith('/') || cleaned.startsWith('#') || cleaned.includes('://')) continue
    if (/^[A-Za-z]:\//.test(cleaned)) continue
    if (mediaTypeForName(cleaned) === undefined) continue
    if (!found.includes(cleaned)) found.push(cleaned)
  }
  return found
}

/**
 * 相对媒体路径 → 会话 cwd 下的绝对路径（`/` 分隔，与块里其它 `path` 同口径）。
 *
 * 越出 cwd（`../..`）返回 `undefined`：解析出来客户端也会以 `PATH_OUTSIDE_ROOTS`
 * 拒掉，不如不给块。`baseDir` 为空同样返回 `undefined`。
 *
 * **已知的取舍**：会话换过根时，旧消息里的相对路径会用"今天的 cwd"当基准，可能指到
 * 新根下的同名文件。选这个而不是"一律不显示"，是因为绝大多数会话（包括真机这条）
 * 从建立到归档只在同一个目录里跑；而相对路径在交付脚本/出图流程里是常态写法。
 */
export function resolveMediaPath(ref: string, baseDir: string): string | undefined {
  const base = baseDir.trim()
  if (base === '') return undefined
  if (isAbsolute(ref)) return undefined
  const root = resolve(base)
  const absolute = resolve(root, ...ref.split('/'))
  const rel = relative(root, absolute)
  if (rel === '') return undefined
  // `..foo` 这种以两个点开头的目录名不算越界，所以比的是整段 `..`。
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
  return absolute.replace(/\\/g, '/')
}

/** 候选串的清理：去掉 `file://` 前缀、尾随标点，反斜杠归一成 `/`。 */
function cleanupCandidate(raw: string): string | undefined {
  let value = raw.trim()
  if (value === '') return undefined
  if (value.toLowerCase().startsWith('file://')) {
    value = value.slice('file://'.length)
    // URL 的路径段按 URL 规则编码过：`pathToFileURL('C:/Users/RUNNER~1/a.png')` 给出的是
    // `file:///C:/Users/RUNNER%7E1/a.png`。要还原成文件系统路径，就得先解码；解不开
    // （正文里写着 `file:///C:/100%.png`，`%` 后面不是合法转义）就原样留着。
    value = decodePercentEscapes(value)
    // `file://` 之后若是已经带前导斜杠的路径（POSIX 全是这种：`file://` + `/tmp/x.png`），
    // 拼出来就是 `file:////tmp/x.png`，剥前缀后剩 `//tmp/x.png` —— 与 `/tmp/x.png` 不等，
    // 于是正文里那种写法一个都认不出来。统一折成一个前导斜杠。
    value = value.replace(/^\/+/, '/')
  }
  // `file:///D:/x` → `/D:/x`，Windows 上这种多一个斜杠的写法必须还原。
  value = value.replace(/^\/([A-Za-z]:[\\/])/, '$1')
  // 尾随标点：句号/逗号/分号/右括号等在正文里很常见，但不属于路径。
  value = value.replace(/[.,;:!?]+$/, '')
  if (value === '') return undefined
  return value.replace(/\\/g, '/')
}

/**
 * 百分号解码，解不开就原样返回。
 *
 * `decodeURIComponent` 遇到孤立的 `%`（正文里写 `100%.png`、日志里 `%` 被当占位符）会抛
 * `URIError` —— 一个坏字符不该让整条消息的识别失败，所以吞掉异常退回原串。
 */
function decodePercentEscapes(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** 绝对路径 + 扩展名命中媒体白名单。 */
function isMediaPath(path: string): boolean {
  if (path.includes('://')) return false
  if (!(path.startsWith('/') || /^[A-Za-z]:\//.test(path))) return false
  return mediaTypeForName(path) !== undefined
}

/** 按扩展名给媒体类型；不在白名单里返回 `undefined`。 */
export function mediaTypeForName(name: string): string | undefined {
  const dot = name.lastIndexOf('.')
  if (dot < 0) return undefined
  return MEDIA_TYPES[name.slice(dot).toLowerCase()]
}

/** 路径的最后一段（`name` 字段，客户端拿它显示标题）。两种分隔符都认。 */
export function baseNameOf(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '')
  const at = normalized.lastIndexOf('/')
  return at < 0 ? normalized : normalized.slice(at + 1)
}

/**
 * 把候选路径变成媒体块：**纯文本层**完成，不碰文件系统（理由见文件头「不碰文件系统」）。
 *
 * 于是「文件不存在」「没权限」「是个 100 GB 的视频」都不在这里判 —— 这些由客户端
 * 取字节那一步的授权与上限去卡（`/roots/resolve` 回 `PATH_NOT_FOUND`，`file-download`
 * 回 `file-too-large`）。桥只保证一件事：**块里每个字都能在正文里找到出处**。
 */
export function mediaBlocksOfText(
  text: string,
  options: MediaProjectionOptions = {},
): MediaBlockView[] {
  const maxBlocks = options.maxBlocks ?? MEDIA_BLOCK_MAX_PER_MESSAGE
  const blocks: MediaBlockView[] = []
  const add = (path: string): void => {
    if (blocks.length >= maxBlocks) return
    // 去重：正文里既写绝对路径又写相对路径时，两条可能解析成同一个文件。
    if (blocks.some(block => block.path === path)) return
    const mediaType = mediaTypeForName(path)
    if (mediaType === undefined) return
    blocks.push({ type: 'media', mediaType, path, name: baseNameOf(path) })
  }
  for (const path of mediaRefsInText(text)) add(path)
  const baseDir = options.baseDir
  if (baseDir !== undefined) {
    for (const ref of relativeMediaRefsInText(text)) {
      const resolved = resolveMediaPath(ref, baseDir)
      if (resolved !== undefined) add(resolved)
    }
  }
  return blocks
}

/**
 * 一条助手消息 → 媒体块。只读 `content` 里的 `text` 块（`reasoning` 不算：
 * 那是模型的思考过程，里面的路径往往是它**打算**写、最终没写的）。
 */
export function mediaBlocksOfMessage(
  message: unknown,
  options: MediaProjectionOptions = {},
): MediaBlockView[] {
  if (message === null || typeof message !== 'object') return []
  const content = (message as { content?: unknown }).content
  if (typeof content === 'string') return mediaBlocksOfText(content, options)
  if (!Array.isArray(content)) return []
  const texts: string[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const record = block as { type?: unknown; kind?: unknown; text?: unknown }
    const kind = typeof record.type === 'string' ? record.type : record.kind
    if (kind === 'text' && typeof record.text === 'string') texts.push(record.text)
  }
  if (texts.length === 0) return []
  return mediaBlocksOfText(texts.join('\n\n'), options)
}

/**
 * 历史投影：给每条 `assistant/message` 的 `content` **追加**媒体块。
 *
 * 幂等：已经带同 `path` 的 `media` 块不再追加（客户端重复拉同一页、
 * 或者这段历史被投影两次都不会长出重复块）。
 *
 * 不改原对象：内核回的那份 `events` 还可能被别处读到（预算/摘要都基于它），
 * 因此逐层浅拷贝，只替换真正被改到的那一层。
 */
export function projectMediaIntoHistory<T extends { events: unknown[] }>(
  page: T,
  options: MediaProjectionOptions = {},
): T {
  let changed = false
  const events = page.events.map((event) => {
    const projected = projectIntoEvent(event, options)
    if (projected === event) return event
    changed = true
    return projected
  })
  // `as T`：只换了 `events` 数组（元素形状不变），泛型收窄不了「元素类型没变」这件事，
  // 于是显式断言 —— 不用 `any`，也不用把整个函数退化成非泛型。
  return changed ? ({ ...page, events } as T) : page
}

function projectIntoEvent(event: unknown, options: MediaProjectionOptions): unknown {
  if (event === null || typeof event !== 'object') return event
  const record = event as { type?: unknown; data?: unknown; event?: unknown }
  // 历史里每条事件是**双层包装**：`{type:'event', event:{type:'assistant/message', …}}`
  // （`/api/v1/chat/sessions/{id}/messages` 回的就是这个形状，真机 589 条事件全是）。
  // 早先这里只认扁平形状，于是真机上一个媒体块都长不出来：手机端正文里的
  // `![](D:/…/x.png)` 只能被 markdown 渲染器当成坏图（2026-11-30 真机复现）。
  // 处理方式是「剥一层、投影、再包回去」—— 外层字段（`type`/`event`）原样保留，
  // 客户端继续按 `event.event` 解，所以这是纯加性的。
  if (record.type === 'event') {
    const inner = projectIntoEvent(record.event, options)
    return inner === record.event ? event : { ...record, event: inner }
  }
  if (record.type !== 'assistant/message') return event
  const data = record.data
  if (data === null || typeof data !== 'object') return event
  const message = (data as { message?: unknown }).message
  if (message === null || typeof message !== 'object') return event
  const content = (message as { content?: unknown }).content
  // 内核历史里 `content` 有时是**纯字符串**（不是块数组）—— `hasReplyContentOf`
  // 就是为这个形状留了分支（access.ts 的 `typeof content === 'string'`）。
  // 早先这里只认数组，于是这类消息一个媒体块都长不出来：手机端正文里的
  // `![](D:/…/x.png)` 只能被 markdown 渲染器当成坏图（2026-11-30 真机复现）。
  // 统一转成「一个 text 块 + 追加的媒体块」，形状与数组分支一致。
  if (typeof content === 'string') {
    const fresh = mediaBlocksOfText(content, options)
    if (fresh.length === 0) return event
    return {
      ...record,
      data: {
        ...(data as Record<string, unknown>),
        message: {
          ...(message as Record<string, unknown>),
          content: [{ type: 'text', text: content }, ...fresh],
        },
      },
    }
  }
  if (!Array.isArray(content)) return event

  const existing = new Set<string>()
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const candidate = block as { type?: unknown; path?: unknown }
    if (candidate.type === 'media' && typeof candidate.path === 'string') existing.add(candidate.path)
  }
  const fresh = mediaBlocksOfMessage(message, options).filter(block => !existing.has(block.path))
  if (fresh.length === 0) return event

  return {
    ...record,
    data: {
      ...(data as Record<string, unknown>),
      message: { ...(message as Record<string, unknown>), content: [...content, ...fresh] },
    },
  }
}
