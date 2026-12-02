/**
 * `release-body.mjs` 的类型声明。
 *
 * 为什么实现是 `.mjs` 而不是 `.ts`：`scripts/release.sh`（本机发版）和 `.github/workflows/ci.yml`
 * （tag 那趟）都直接调 `node scripts/release-body.mjs` —— 发版链路上不该先装一层 `tsx`，
 * 也不能指望跑发版的机器开着 Node 的类型擦除开关。所以逻辑留在纯 ESM 里，类型单独声明。
 *
 * 只声明测试真正用到的那三个导出；契约细节见 `release-body.mjs` 顶部注释。
 */

export interface ChangelogSection {
  /** 段标题行，含 `## ` 前缀（例如 `## v2.19.0-asulada.4 · …（2026-12-01）`）。 */
  heading: string
  /** 标题之后、下一个 `## ` 之前的正文（已去掉首尾空行）。`###` 小节属于正文。 */
  body: string
}

/** 按 `## ` 切段；第一个 `## ` 之前的导言不属于任何一段。 */
export function splitSections(text: string): ChangelogSection[]

/** 从标题里读版本号（`## v2.19.0-asulada.4 · …` → `2.19.0-asulada.4`）；读不到返回 undefined。 */
export function headingVersion(heading: string): string | undefined

/**
 * 取某一版的正文。省略 version 时取最上面一段。
 * 同一个版本号被写成多个 `## ` 标题时并成一段；找不到该版本抛错（宁可让发版停下）。
 */
export function releaseBody(text: string, version?: string): string
