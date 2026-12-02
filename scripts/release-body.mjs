#!/usr/bin/env node
/**
 * 从 `docs/project/CHANGELOG-DEV.md` 里取出**一个版本**的正文，给发版脚本与 CI 共用。
 *
 * ## 为什么要单独立一个文件
 *
 * 2026-12-02 之前，Release 正文有三份各自为政的取法，而且**都取多了**：
 *
 * | 位置 | 旧写法 | 后果 |
 * | --- | --- | --- |
 * | `scripts/release.sh:208`（Gitee 兜底） | `awk 'f\|\|/^## /{f=1; if(n++<60) print}'` | 从第一个 `##` 起取满 60 行，短条目会连带后面好几版 |
 * | `scripts/release.sh:264`（AtomGit 兜底） | `split(/^## /m).slice(1,3)` | 稳定地取「两段」，必然含上一版 |
 * | `.github/workflows/ci.yml:100` | 同一句 awk 复制品 | 同第一行 |
 *
 * 症状就是「每发一版，正文都戴着前面所有版本的说明，越滚越长」。三处各写一遍，
 * 于是三处一起错 —— 所以收敛成这一个实现，两处脚本只调用它。
 *
 * ## 取法
 *
 * 一段 = 一个 `## ` 开头的标题行 + 到下一个 `## ` 之前的全部内容（`###` 不切，它是段内小节）。
 * 传了 `--version` 就取**标题版本号完全等于它**的那些段；历史上同一个版本号被写进过
 * 两个 `## ` 标题（`bump-release.sh` 曾经把所有「未发布」标题一起改名，见
 * `PITFALLS.md` §发版正文带上历史版本），所以这里**把所有同版本的段并成一段**输出，
 * 而不是只取第一段 —— 只取第一段会静默漏掉那次发布的另一半内容。
 *
 * 不传 `--version` 时取文件里最上面那一段（「未发布」条目就是这种用法）。
 *
 * ## 找不到就失败，不要兜底
 *
 * 版本号对不上说明这条链已经断了（tag 与 package.json 不一致、或 CHANGELOG 少了条目），
 * 此时发一份「别的版本的说明」比发空正文更糟 —— 宁可让发版脚本停下。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const DEFAULT_FILE = 'docs/project/CHANGELOG-DEV.md'

/**
 * 按 `## ` 切成段。第一段是文件开头的说明（第一个 `##` 之前的内容），调用方都不需要它。
 *
 * @param {string} text
 * @returns {{heading: string, body: string}[]}
 */
export function splitSections(text) {
  const lines = text.split(/\r?\n/)
  /** @type {{heading: string, body: string}[]} */
  const sections = []
  /** @type {{heading: string, body: string} | undefined} */
  let current
  for (const line of lines) {
    if (/^## /.test(line)) {
      if (current !== undefined) sections.push(current)
      current = { heading: line, body: [] }
      continue
    }
    if (current !== undefined) current.body.push(line)
  }
  if (current !== undefined) sections.push(current)
  return sections.map(section => ({
    heading: section.heading.trimEnd(),
    body: section.body.join('\n').trim().replace(/\n{3,}/g, '\n\n'),
  }))
}

/**
 * 标题里的版本号（`## v2.19.0-asulada.4 · …` → `2.19.0-asulada.4`）。
 *
 * 只以空白与 `·` 为界 —— **不能把 `-` 当界**：`-asulada.N` 里的连字符属于版本号本身，
 * 按连字符切会得到一堆 `2.19.0`，于是「取这一版」变成「取所有 2.19.0」。
 */
export function headingVersion(heading) {
  const match = /^##\s+v?([0-9][^\s·]*)/.exec(heading)
  return match?.[1]
}

/**
 * 取一版的正文。
 *
 * @param {string} text CHANGELOG 全文
 * @param {string | undefined} version 只要这一版；缺省 = 最上面一段
 * @returns {string}
 */
export function releaseBody(text, version) {
  const sections = splitSections(text)
  if (version === undefined) {
    const first = sections[0]
    if (first === undefined) throw new Error('CHANGELOG 里一个 `## ` 标题都没有')
    return first.body === '' ? first.heading : `${first.heading}\n\n${first.body}`
  }
  const wanted = version.replace(/^v/, '')
  const matched = sections.filter(section => headingVersion(section.heading) === wanted)
  if (matched.length === 0) {
    throw new Error(`CHANGELOG 里没有 v${wanted} 的条目标题（形如 "## v${wanted} · …"）—— 先把这一版的变更记录补上`)
  }
  const [first, ...rest] = matched
  // 同版本出现在多个标题下是历史遗留：并成一段，标题用第一个，其余段正文按文件顺序接在后面。
  const body = [first.body, ...rest.map(section => section.body)].filter(part => part !== '').join('\n\n')
  return body === '' ? first.heading : `${first.heading}\n\n${body}`
}

function main(argv) {
  let version
  let file = DEFAULT_FILE
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--version') { version = argv[index + 1]; index += 1; continue }
    if (arg.startsWith('--version=')) { version = arg.slice('--version='.length); continue }
    if (arg === '--file') { file = argv[index + 1]; index += 1; continue }
    if (arg.startsWith('--file=')) { file = arg.slice('--file='.length); continue }
    throw new Error(`不认识的参数：${arg}`)
  }
  const text = readFileSync(file, 'utf8')
  process.stdout.write(`${releaseBody(text, version)}\n`)
}

// 只有被直接当脚本跑时才读文件；被测试 import 时不去碰 cwd 里的 CHANGELOG。
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (cause) {
    console.error(`release-body: ${cause instanceof Error ? cause.message : String(cause)}`)
    process.exit(1)
  }
}
