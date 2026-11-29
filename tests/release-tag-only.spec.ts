/**
 * `bump-release.sh tag` 的回归（tag 模式，2026-11-29 加）。
 *
 * 缺口是发 v2.19.1-asulada.1 时撞出来的：版本号已经随功能提交写好、门禁也绿了，但默认的
 * bump 只会把版本再抬一格 —— `2.19.1` 变成 `2.19.2`，而 `2.19.1` 一版都没发过。手打
 * `git tag` 能绕过去，可那样脚本自带的自查（tag 名 = package.json 版本、CHANGELOG 有这一版
 * 的条目）就没人跑了。
 *
 * 这里钉四件事：
 *
 * 1. **只打 tag、不动别的**：打完之后工作区没有改动、提交数不变，tag 指向 HEAD；
 * 2. **PUSH_TAG 照旧说了算**：0 → 远端没有这个 tag；1 → 远端有；
 * 3. **判据会拒**：工作区脏、CHANGELOG 没有这一版条目时拒绝，且拒绝时不留半个 tag；
 * 4. **不在版本号不存在的地方打 tag**：tag 名取自 `package.json`，不是猜的。
 *
 * 为什么要真跑脚本：它的判据是多步 `grep`/`git` 组合，静态断言只能证明「字面量还在」，
 * 证明不了「该拒的时候真的拒了」。远端用本地 bare 仓库冒充，零网络零凭据。
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = path.resolve(import.meta.dirname, '..')
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'bump-release.sh')

const created: string[] = []

afterEach(() => {
  for (const dir of created.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

type Fixture = {
  work: string
  remote: string
  git: (...args: string[]) => string
  /** 跑一次脚本；返回退出码与合并输出。 */
  run: (args: string[], env?: Record<string, string>) => { code: number; output: string }
  /** 本地 tag 解引用到哪个提交（不存在返回空串）。 */
  tagCommit: (tag: string) => string
  remoteHasTag: (tag: string) => boolean
  headCommit: () => string
  commitCount: () => string
}

/**
 * 造一个能跑脚本的最小仓：脚本要的 7 个文件都在，版本 `1.2.3-asulada.1`，
 * CHANGELOG 里就有这一版的条目标题。`node_modules/.bin/tsx` 故意不放 ——
 * 脚本会跳过文档门禁（CI 兜住），测试不必为它装依赖。
 */
function makeFixture(options: { changelogVersion?: string } = {}): Fixture {
  const base = mkdtempSync(path.join(tmpdir(), 'release-tag-only-'))
  created.push(base)

  const remote = path.join(base, 'remote.git')
  const work = path.join(base, 'work')

  const gitFrom = (cwd: string) => (...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

  const gitBase = gitFrom(base)
  gitBase('init', '--bare', '--quiet', remote)
  gitBase('init', '--quiet', work)

  const git = gitFrom(work)
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'user.name', 'release-tag-only test')
  git('config', 'commit.gpgsign', 'false')
  git('checkout', '--quiet', '-b', 'main')

  const write = (rel: string, body: string) => {
    const full = path.join(work, rel)
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, body)
  }

  mkdirSync(path.join(work, 'scripts'), { recursive: true })
  copyFileSync(SCRIPT, path.join(work, 'scripts', 'bump-release.sh'))

  write('package.json', `${JSON.stringify({ name: 'fixture', version: '1.2.3-asulada.1' }, null, 2)}\n`)
  write('src/shared/version.ts', "export const PLUGIN_VERSION = '1.2.3-asulada.1'\n")
  write('docs/api/openapi.yaml', 'info:\n  version: 1.2.3-asulada.1\n')
  write('docs/api/asyncapi.yaml', 'info:\n  version: 1.2.3-asulada.1\n')
  write('README.md', '当前版本：v1.2.3-asulada.1\n')
  write('README.en.md', 'Current version: v1.2.3-asulada.1\n')
  write(
    'docs/project/CHANGELOG-DEV.md',
    `## v${options.changelogVersion ?? '1.2.3-asulada.1'} · fixture\n\n一句话说明。\n`,
  )

  git('add', '-A')
  git('commit', '--quiet', '-m', 'fixture')
  git('remote', 'add', 'origin', remote)
  git('push', '--quiet', 'origin', 'main')

  const run = (args: string[], env: Record<string, string> = {}) => {
    try {
      const output = execFileSync('bash', ['scripts/bump-release.sh', ...args], {
        cwd: work,
        encoding: 'utf8',
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      return { code: 0, output }
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string }
      return { code: typeof e.status === 'number' ? e.status : 1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` }
    }
  }

  const tagCommit = (tag: string): string => {
    try {
      return git('rev-list', '-n1', tag).trim()
    } catch {
      return ''
    }
  }

  const remoteHasTag = (tag: string): boolean => {
    try {
      return git('ls-remote', '--tags', remote, `refs/tags/${tag}`).trim().length > 0
    } catch {
      return false
    }
  }

  return {
    work,
    remote,
    git,
    run,
    tagCommit,
    remoteHasTag,
    headCommit: () => git('rev-parse', 'HEAD').trim(),
    commitCount: () => git('rev-list', '--count', 'HEAD').trim(),
  }
}

describe('bump-release.sh tag 模式：只打 tag，不抬版本', () => {
  it('在 HEAD 上打 tag，tag 名取自 package.json；工作区与提交数都不变', () => {
    const fx = makeFixture()
    const head = fx.headCommit()
    const before = fx.commitCount()

    const { code, output } = fx.run(['tag'], { PUSH_TAG: '0' })
    expect(code, output).toBe(0)

    expect(fx.tagCommit('v1.2.3-asulada.1')).toBe(head)
    expect(fx.headCommit()).toBe(head)
    expect(fx.commitCount()).toBe(before)
    expect(fx.git('status', '--porcelain', '--untracked-files=no').trim()).toBe('')
    // PUSH_TAG=0：一个字节都没推。
    expect(fx.remoteHasTag('v1.2.3-asulada.1')).toBe(false)
    expect(output).toContain('已打 tag：v1.2.3-asulada.1')
  })

  it('PUSH_TAG=1 时把 tag 推到 origin（分支不动）', () => {
    const fx = makeFixture()

    const { code, output } = fx.run(['tag'], { PUSH_TAG: '1' })
    expect(code, output).toBe(0)

    expect(fx.remoteHasTag('v1.2.3-asulada.1')).toBe(true)
    expect(fx.tagCommit('v1.2.3-asulada.1')).toBe(fx.headCommit())
  })

  it('--dry-run 只打印：不留 tag，也不推送', () => {
    const fx = makeFixture()

    const { code, output } = fx.run(['tag', '--dry-run'], { PUSH_TAG: '1' })
    expect(code, output).toBe(0)

    expect(output).toContain('DRY_RUN=1')
    expect(fx.tagCommit('v1.2.3-asulada.1')).toBe('')
    expect(fx.remoteHasTag('v1.2.3-asulada.1')).toBe(false)
  })

  it('工作区有 tracked 改动时拒绝，且不留半个 tag', () => {
    const fx = makeFixture()
    writeFileSync(path.join(fx.work, 'README.md'), '当前版本：v1.2.3-asulada.1（改过）\n')

    const { code, output } = fx.run(['tag'], { PUSH_TAG: '0' })
    expect(code).not.toBe(0)
    expect(output).toContain('工作区不干净')
    expect(fx.tagCommit('v1.2.3-asulada.1')).toBe('')
  })

  it('CHANGELOG 没有这个版本的条目时拒绝（tag 名不能凭空来的）', () => {
    const fx = makeFixture({ changelogVersion: '1.2.2-asulada.1' })

    const { code, output } = fx.run(['tag'], { PUSH_TAG: '0' })
    expect(code).not.toBe(0)
    expect(output).toContain('没有 1.2.3-asulada.1 的条目标题')
    expect(fx.tagCommit('v1.2.3-asulada.1')).toBe('')
  })

  it('同名 tag 已存在时拒绝（重发得先删）', () => {
    const fx = makeFixture()
    fx.git('tag', '-a', 'v1.2.3-asulada.1', '-m', 'existing')

    const { code, output } = fx.run(['tag'], { PUSH_TAG: '0' })
    expect(code).not.toBe(0)
    expect(output).toContain('已存在')
  })
})
