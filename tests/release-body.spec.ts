/**
 * `scripts/release-body.mjs` 的回归用例。
 *
 * 这条脚本决定**每个 Release 的正文**。2026-12-02 之前的实现（三份各自为政的取法）
 * 会把前面几版的说明一起发出去，导致正文越滚越长 —— 用户报的就是这个。用例钉住三件事：
 *
 * 1. 只取**这一版**那一段（`###` 小节算同一段，不会被切断）；
 * 2. 同一个版本号被写成多个 `## ` 标题时（`bump-release.sh` 曾经踩过），**并成一段**而不是只取第一段；
 * 3. 版本号对不上一律抛错 —— 宁可让发版停下，也不发一份「别的版本」的说明。
 */
import { describe, expect, it } from 'vitest'
import { headingVersion, releaseBody, splitSections } from '../scripts/release-body.mjs'

const CHANGELOG = `> 文件开头的历史说明，不属于任何一段。

## v2.0.0 · 新的一版（2027-01-02）

这一版的正文。

### 小节也算这一版

小节里的内容不能被切走。

## v1.0.0 · 旧的一版（2027-01-01）

上一版的正文。
`

describe('releaseBody', () => {
  it('takes exactly one version, keeping its ### subsections', () => {
    const body = releaseBody(CHANGELOG, 'v1.0.0')
    expect(body).toContain('## v1.0.0 · 旧的一版')
    expect(body).toContain('上一版的正文。')
    expect(body).not.toContain('新的一版')
  })

  it('stops at the next ## heading instead of spilling into older versions', () => {
    const body = releaseBody(CHANGELOG, '2.0.0')
    expect(body).toContain('小节里的内容不能被切走。')
    expect(body).not.toContain('上一版的正文。')
  })

  it('merges several headings that carry the same version', () => {
    const duplicated = `## v2.19.0-asulada.3 · 甲（2026-11-30）

甲的内容。

## v2.19.0-asulada.3 · 乙（2026-11-30）

乙的内容。

## v2.19.0-asulada.2 · 丙（2026-11-29）

丙的内容。
`
    const body = releaseBody(duplicated, 'v2.19.0-asulada.3')
    expect(body).toContain('甲的内容。')
    expect(body).toContain('乙的内容。')
    expect(body).not.toContain('丙的内容。')
  })

  it('defaults to the topmost section when no version is given', () => {
    const body = releaseBody(CHANGELOG, undefined)
    expect(body).toContain('## v2.0.0 · 新的一版')
    expect(body).not.toContain('上一版的正文。')
  })

  it('refuses to invent a body for an unknown version', () => {
    expect(() => releaseBody(CHANGELOG, 'v9.9.9')).toThrow(/没有 v9\.9\.9/)
  })

  it('ignores the preamble before the first ## heading', () => {
    const [first] = splitSections(CHANGELOG)
    expect(first?.heading).toBe('## v2.0.0 · 新的一版（2027-01-02）')
    expect(first?.body.startsWith('这一版的正文。')).toBe(true)
  })

  it('reads the version out of a heading without cutting at the suffix hyphen', () => {
    // `-asulada.N` 里的连字符属于版本号：按连字符切会得到一堆 `2.19.0`，于是「取这一版」变成「取所有 2.19.0」。
    expect(headingVersion('## v2.19.0-asulada.4 · 「授权全部路径」开关（2026-12-01）')).toBe('2.19.0-asulada.4')
    expect(headingVersion('## 2.18.0 · 并入上游（2026-11-20）')).toBe('2.18.0')
    expect(headingVersion('## 未发布 · 某件事')).toBeUndefined()
  })
})
