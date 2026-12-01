import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  MEDIA_BLOCK_MAX_PER_MESSAGE,
  baseNameOf,
  mediaBlocksOfMessage,
  mediaBlocksOfText,
  mediaRefsInText,
  mediaTypeForName,
  projectMediaIntoHistory,
  resolveMediaPath,
} from '../src/host/chat/media-blocks.ts'
import { normalizeDshEvent } from '../src/host/chat/access.ts'

/**
 * 媒体块投影（`media-blocks-v1`）。
 *
 * 盯住五件事：识别哪些写法、**不碰文件系统**、历史投影幂等、实时帧带不带 `media`、
 * 以及「块里每个字段都能在正文里找到出处」。
 *
 * 注意这组用例**不建任何文件**：投影是纯文本变换（见 `media-blocks.ts` 文件头的
 * 「不碰文件系统」），所以路径可以指向根本不存在的文件 —— 真要断言"不存在也给块"，
 * 建个临时目录反而是误导。
 */

const sandbox = join(tmpdir(), 'host-media-blocks-fixtures')
const png = join(sandbox, 'frame1s.png')
const mp4 = join(sandbox, 'clip.mp4')
const note = join(sandbox, 'notes.md')

/** 投影输出一律正斜杠（wire 口径），所以断言也要用正斜杠。 */
const fwd = (path: string): string => path.replace(/\\/g, '/')

describe('mediaRefsInText', () => {
  it('picks up markdown images, markdown links and bare absolute paths', () => {
    const text = [
      `看这张：![截图](${png})`,
      `视频在 [clip](${mp4}) 里面`,
      `或者直接 ${mp4}`,
    ].join('\n')
    expect(mediaRefsInText(text)).toEqual([fwd(png), fwd(mp4)])
  })

  it('accepts angle-bracket markdown targets and file:// URLs', () => {
    const spaced = join(sandbox, 'with space.png')
    expect(mediaRefsInText(`![](<${spaced}>)`)).toEqual([fwd(spaced)])
    // 用 `pathToFileURL` 而不是手拼 `file:///${path}`：POSIX 上路径本身以 `/` 开头，
    // 手拼会得到 `file:////tmp/x.png`（多一个斜杠），那是拼 URL 的错，不是被测代码的错。
    expect(mediaRefsInText(pathToFileURL(png).href)).toEqual([fwd(png)])
    // 但正文里真的会出现多斜杠写法，所以也认。这条在 Windows 上走 `/C:/` 还原那支。
    expect(mediaRefsInText(`file:////${fwd(png).replace(/^\/+/, '')}`)).toEqual([fwd(png)])
  })

  it('does not truncate paths at the full-width colon Chinese prose uses', () => {
    expect(mediaRefsInText(`成品：${png}`)).toEqual([fwd(png)])
  })

  it('ignores non-media extensions, http(s) URLs and relative paths', () => {
    expect(mediaRefsInText(`see ${note} and ${sandbox}`)).toEqual([])
    expect(mediaRefsInText('![x](https://example.com/a.png)')).toEqual([])
    expect(mediaRefsInText('![x](assets/a.png)')).toEqual([])
    expect(mediaRefsInText('plain text without paths')).toEqual([])
  })

  it('dedupes the same path mentioned twice', () => {
    expect(mediaRefsInText(`![a](${png}) then ${png} again ${png}`)).toEqual([fwd(png)])
  })
})

describe('mediaTypeForName / baseNameOf', () => {
  it('maps the media whitelist and rejects everything else', () => {
    expect(mediaTypeForName('a.PNG')).toBe('image/png')
    expect(mediaTypeForName('a.mp4')).toBe('video/mp4')
    expect(mediaTypeForName('a.flac')).toBe('audio/flac')
    expect(mediaTypeForName('a.ts')).toBeUndefined()
    expect(mediaTypeForName('noext')).toBeUndefined()
  })

  it('takes the last segment, tolerating both separators', () => {
    expect(baseNameOf('D:/a/b/c.png')).toBe('c.png')
    expect(baseNameOf('D:\\a\\b\\c.png')).toBe('c.png')
    expect(baseNameOf('/tmp/x/')).toBe('x')
  })
})

describe('mediaBlocksOfText', () => {
  it('reports type, absolute path and name — and nothing derived from the filesystem', () => {
    const blocks = mediaBlocksOfText(`![s](${png})`)
    expect(blocks).toEqual([
      { type: 'media', mediaType: 'image/png', path: fwd(png), name: 'frame1s.png' },
    ])
    // `size` 曾经有，2026-11-27 拿掉了：它只能靠 stat 得到，而投影不碰盘。
    expect(blocks[0]).not.toHaveProperty('size')
  })

  it('emits blocks for paths that do not exist — the bridge does not probe the disk', () => {
    const ghost = join(sandbox, 'definitely-not-here', 'missing.mp4')
    expect(mediaBlocksOfText(`![x](${ghost})`)).toEqual([
      { type: 'media', mediaType: 'video/mp4', path: fwd(ghost), name: 'missing.mp4' },
    ])
  })

  it('honours the per-message block cap', () => {
    const many = [png, mp4].map(path => `![x](${path})`).join('\n')
    expect(mediaBlocksOfText(many, { maxBlocks: 1 })).toHaveLength(1)
    expect(MEDIA_BLOCK_MAX_PER_MESSAGE).toBe(8)
  })
})

/**
 * 相对路径（`media-blocks-v1` 的 2026-12-01 增补）。
 *
 * 真机现场：模型让 ComfyUI 出图、自己把图下载到 `data/_vimtmp/preview.png`，然后在回复里
 * 写 `![](data/_vimtmp/preview.png)` —— 桥只认绝对路径，一个块都不产，手机上那张图
 * 静默消失。现在：**调用方递了会话 cwd**（历史那一路递 `ChatSessionView.cwdAbsolute`）
 * 才按它解析，且只解析 markdown 的图片/链接目标。
 *
 * 基准一律用 `join(tmpdir(), …)` 拼，不写 `D:/…` 字面量：POSIX 上 `resolve('D:/x')`
 * 会把 `D:` 当成相对段，字符串断言会在 Linux 上假红。
 */
describe('相对路径按会话 cwd 解析', () => {
  const base = join(sandbox, 'proj')
  const ref = 'data/_vimtmp/preview.png'

  const plain = (text: string, baseDir?: string): string[] =>
    mediaBlocksOfText(text, baseDir === undefined ? {} : { baseDir }).map(block => block.path)

  it('给基准时把 markdown 图片的相对路径解析成绝对路径', () => {
    expect(plain(`![实测出图](${ref})`, base)).toEqual([fwd(join(base, ref))])
    expect(mediaBlocksOfText(`![x](${ref})`, { baseDir: base })[0]).toMatchObject({
      type: 'media',
      mediaType: 'image/png',
      name: 'preview.png',
    })
  })

  it('markdown 链接同样解析（不止图片语法）', () => {
    expect(plain(`[出图](${ref})`, base)).toEqual([fwd(join(base, ref))])
  })

  it('没给基准时维持旧行为：相对路径一个块都不产', () => {
    expect(plain(`![x](${ref})`)).toEqual([])
    expect(plain(`![x](${ref})`, '')).toEqual([])
  })

  it('正文里裸着的相对路径不解析 —— 那多半是叙述，不是引用', () => {
    expect(plain(`图我放在 ${ref} 了`, base)).toEqual([])
  })

  it('越出 cwd 的相对路径不产块（../ 逃逸）', () => {
    expect(plain('![x](../outside.png)', base)).toEqual([])
    expect(plain('![x](../../etc/passwd.png)', base)).toEqual([])
  })

  it('以两个点开头的目录名不算逃逸', () => {
    expect(plain('![x](..stuff/a.png)', base)).toEqual([fwd(join(base, '..stuff/a.png'))])
  })

  it('绝对路径与相对路径同时出现时都收，且解析撞车只留一个', () => {
    const text = `![a](${fwd(join(base, ref))})\n![b](${ref})`
    expect(plain(text, base)).toEqual([fwd(join(base, ref))])
  })

  it('扩展名不在白名单里的相对链接不算媒体', () => {
    expect(plain('![x](data/readme.md)', base)).toEqual([])
    expect(plain('![x](https://example.com/a.png)', base)).toEqual([])
    // 协议相对 URL（`//cdn.…`）以 `/` 开头，走的是**旧的绝对路径那支**，原样透传、
    // 不会被拼到 cwd 下面。这是 `mediaRefsInText` 的既有口径，本次不动它 ——
    // 这里只钉住「新加的相对分支别把它当相对路径去拼」。
    expect(plain('![x](//cdn.example.com/a.png)', base)).toEqual(['//cdn.example.com/a.png'])
  })

  it('resolveMediaPath 的空基准与绝对输入一律拒绝', () => {
    expect(resolveMediaPath(ref, '')).toBeUndefined()
    expect(resolveMediaPath(ref, '   ')).toBeUndefined()
    expect(resolveMediaPath(fwd(join(base, ref)), base)).toBeUndefined()
  })

  it('历史投影把 baseDir 一路传到最后那条字符串 content 上', () => {
    // 真机那条消息的形状：双层包装 + content 是字符串。
    const event = {
      type: 'event',
      event: { type: 'assistant/message', seq: 21, data: { message: { role: 'assistant', content: `![实测出图](${ref})` } } },
    }
    const projected = projectMediaIntoHistory({ events: [event], hasMore: false }, { baseDir: base }) as unknown as {
      events: Array<{ event: { data: { message: { content: Array<Record<string, unknown>> } } } }>
    }
    expect(projected.events[0]?.event.data.message.content[1]).toMatchObject({
      type: 'media',
      path: fwd(join(base, ref)),
      name: 'preview.png',
    })
  })

  it('历史投影不给 baseDir 时保持旧行为（同一个对象返回）', () => {
    const event = {
      type: 'event',
      event: { type: 'assistant/message', seq: 22, data: { message: { role: 'assistant', content: `![x](${ref})` } } },
    }
    const page = { events: [event], hasMore: false }
    expect(projectMediaIntoHistory(page)).toBe(page)
  })
})

describe('mediaBlocksOfMessage', () => {
  it('reads text blocks only — reasoning paths do not count', () => {
    const message = {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: `草稿里写了 ${mp4}` },
        { type: 'text', text: `成品在这里 ${png}` },
        { type: 'tool-call', id: 'c1', name: 'bash' },
      ],
    }
    expect(mediaBlocksOfMessage(message).map(block => block.path)).toEqual([fwd(png)])
  })

  it('tolerates string content and garbage input', () => {
    expect(mediaBlocksOfMessage({ content: `${png}` })).toHaveLength(1)
    expect(mediaBlocksOfMessage(undefined)).toEqual([])
    expect(mediaBlocksOfMessage({ content: 42 })).toEqual([])
  })
})

describe('projectMediaIntoHistory', () => {
  const assistantEvent = (): Record<string, unknown> => ({
    type: 'assistant/message',
    seq: 7,
    data: { message: { role: 'assistant', content: [{ type: 'text', text: `图：${png}` }] } },
  })

  it('appends a media block to assistant messages and leaves other events alone', () => {
    const userEvent = { type: 'user/message', seq: 6, data: { message: { role: 'user', content: [{ type: 'text', text: `${mp4}` }] } } }
    const page = { events: [userEvent, assistantEvent()], hasMore: false }
    const projected = projectMediaIntoHistory(page)
    expect(projected.events[0]).toBe(userEvent)
    const content = (projected.events[1] as { data: { message: { content: unknown[] } } }).data.message.content
    expect(content).toHaveLength(2)
    expect(content[1]).toMatchObject({ type: 'media', mediaType: 'image/png', name: 'frame1s.png' })
  })

  it('is idempotent: projecting twice does not duplicate blocks', () => {
    const once = projectMediaIntoHistory({ events: [assistantEvent()], hasMore: false })
    const twice = projectMediaIntoHistory(once)
    const content = (twice.events[0] as { data: { message: { content: unknown[] } } }).data.message.content
    expect(content).toHaveLength(2)
  })

  it('does not mutate the input page and is a no-op when nothing matches', () => {
    const page = { events: [assistantEvent()], hasMore: false }
    const snapshot = JSON.stringify(page)
    projectMediaIntoHistory(page)
    expect(JSON.stringify(page)).toBe(snapshot)

    const quiet = { events: [{ type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'hello' }] } } }], hasMore: false }
    expect(projectMediaIntoHistory(quiet)).toBe(quiet)
  })

  // 内核历史里 `content` 有时是**纯字符串**（见 `hasReplyContentOf` 的 string 分支）。
  // 早先投影只认数组，这类消息一个块都长不出来 —— 2026-11-30 真机复现：
  // 手机端只能看到 markdown 渲染器把 `![](D:/…x.png)` 当坏图。
  it('接受字符串 content：补一个 text 块并追加媒体块', () => {
    const text = `![左人放大](${png})`
    const event = { type: 'assistant/message', seq: 9, data: { message: { role: 'assistant', content: text } } }
    // `as unknown as`：入参的事件形状与实际投影后的形状不同（content 从字符串变数组），
    // 直接断言会被 TS 判成「两个类型不相干」，故先过一层 unknown。
    const projected = projectMediaIntoHistory({ events: [event], hasMore: false }) as unknown as {
      events: Array<{ data: { message: { content: Array<Record<string, unknown>> } } }>
    }
    const content = projected.events[0]?.data.message.content ?? []
    expect(content).toHaveLength(2)
    expect(content[0]).toEqual({ type: 'text', text })
    expect(content[1]).toMatchObject({ type: 'media', mediaType: 'image/png', name: 'frame1s.png', path: fwd(png) })
  })

  it('字符串里没有媒体路径时原样返回同一个事件', () => {
    const event = { type: 'assistant/message', seq: 10, data: { message: { role: 'assistant', content: 'hello' } } }
    const page = { events: [event], hasMore: false }
    expect(projectMediaIntoHistory(page)).toBe(page)
  })

  // 真机（2026-11-30，一加 13T）上 `/api/v1/chat/sessions/{id}/messages` 回的每条事件都是
  // **双层包装**：`{type:'event', event:{type:'assistant/message', …}}`。只认扁平形状时
  // 589 条事件里一个媒体块都长不出来 —— 这是「手机上正文图片不显示」的真因。
  it('认双层包装：{type:event, event:{type:assistant/message}} 也能投影，且外层原样保留', () => {
    const wrapped = { type: 'event', event: assistantEvent() }
    const projected = projectMediaIntoHistory({ events: [wrapped], hasMore: false }) as unknown as {
      events: Array<{ type: string; event: { data: { message: { content: Array<Record<string, unknown>> } } } }>
    }
    const outer = projected.events[0]
    expect(outer?.type).toBe('event')
    const content = outer?.event.data.message.content ?? []
    expect(content).toHaveLength(2)
    expect(content[1]).toMatchObject({ type: 'media', mediaType: 'image/png', name: 'frame1s.png' })
  })

  it('双层包装里没有媒体路径时保持同一个对象（不白拷一层）', () => {
    const wrapped = {
      type: 'event',
      event: { type: 'assistant/message', seq: 11, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } } },
    }
    const page = { events: [wrapped], hasMore: false }
    expect(projectMediaIntoHistory(page)).toBe(page)
  })
})

describe('chat.message.committed 带上 media', () => {
  /** `normalizeDshEvent(frame, fallback)`：frame 是 `{rpcId, payload}`，payload 是内核推送壳。 */
  const normalize = (event: Record<string, unknown>): ReturnType<typeof normalizeDshEvent> =>
    normalizeDshEvent({ rpcId: 'r1', payload: { type: 'session/event', sessionId: 'S1', event } }, 'mux', 0)

  it('includes media for an assistant message that points at a media file', () => {
    const committed = normalize({
      type: 'assistant/message',
      seq: 12,
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: `成品 ${png}` }] } },
    })
    expect(committed.type).toBe('chat.message.committed')
    const data = committed.data as { media?: unknown[]; hasReplyContent?: boolean }
    expect(data.hasReplyContent).toBe(true)
    expect(data.media).toEqual([
      { type: 'media', mediaType: 'image/png', path: fwd(png), name: 'frame1s.png' },
    ])
  })

  it('omits the field entirely when there is no media', () => {
    const committed = normalize({
      type: 'assistant/message',
      seq: 13,
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '没有媒体' }] } },
    })
    expect(Object.hasOwn(committed.data as object, 'media')).toBe(false)
  })

  it('never adds media to user messages', () => {
    const committed = normalize({
      type: 'user/message',
      seq: 14,
      data: { turn: 1, message: { role: 'user', content: [{ type: 'text', text: `看这个 ${png}` }] } },
    })
    expect(Object.hasOwn(committed.data as object, 'media')).toBe(false)
  })
})
