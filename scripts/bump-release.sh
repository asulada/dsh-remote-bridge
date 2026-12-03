#!/usr/bin/env bash
# 一条命令发版（本仓 fork 版）：抬版本号 → 把 CHANGELOG 顶部的「未发布」抬成这一版 →
# 跑文档门禁 → 提交 → 打 tag → **只推 tag**（`PUSH_TAG=0` 连 tag 也不推，全留在本地）。
# 分支（main）由你自己推，脚本不碰：
# 顺序是「你先 push 分支 → 等 ci.yml 绿 → 再跑本脚本」，脚本只把发版这一步推出去。
# tag 推上去之后 GitHub Actions 干活：tag 那趟（ubuntu + node 24 一格）跑 `pnpm pack`
# （= prepack 的完整 `pnpm check`）打包 tgz 并建 GitHub Release。
#
# ## 为什么不复用 scripts/release.sh / pack-release.sh
#
# 那两份是**上游**的两阶段发版：本机打产物 + 发 Gitee 主站 + AtomGit 备站 + `npm publish`
# （`push-all.sh` / `sync-gitee-release.sh` / `release.sh` 里的坐标全是 `westanke/*`）。
# 本仓是 fork：没有那两个远端，也没有那个 npm 包的发布权。打包交给 GitHub Actions，
# 这里只负责把版本口径改对、tag 打对。
#
# ## 版本号要改 7 处（少一处 `pnpm docs:check` 就红）
#
#   package.json 的 `version`                       ← 门禁的真值
#   src/shared/version.ts 的 `PLUGIN_VERSION`
#   docs/api/openapi.yaml 的 `info.version`
#   docs/api/asyncapi.yaml 的 `info.version`
#   README.md 的「项目信息」小节（`vX.Y.Z-asulada.N` + 页眉 badge）
#   README.en.md 的「Project」小节（同上）
#   docs/project/CHANGELOG-DEV.md 的条目标题 `## vX.Y.Z-asulada.N · …`
#
# 前四处与 README 的中英两站由 scripts/check-project-docs.ts 严格核对；
# CHANGELOG 那条要求「有一条标题以该版本号开头」。所以脚本会把**最上面那条**
# `## 未发布 · …` 抬成 `## vX.Y.Z-asulada.N · …`（其余「未发布」条目留着，
# 它们是下一版的内容）。
#
# ## 版本号怎么算（核心号 = 所含上游版本，2026-11-30 用户定，收紧 11-28 那版）
#
# 形如 `X.Y.Z-asulada.N`：`X.Y.Z` **恒等于已并入的上游版本**，`-asulada.N` 是本仓在这个上游
# 版本上的第 N 次发布。口径与理由见 docs/decisions/2026-11.md 的「核心号恒等于所含上游版本」。
#
#   rev（默认）        核心号不动、N +1：2.19.0-asulada.1 → 2.19.0-asulada.2
#   upstream X.Y.Z     换了上游版本：核心号换成 X.Y.Z、N 归 1：2.19.0-asulada.2 → 2.20.0-asulada.1
#
# 没有 `patch` / `minor` / `major`：那三个抬的是「本仓自己的语义版本」，会让核心号与上游脱钩
# （2026-11-30 之前就漂成了 `2.19.2-asulada.1`，而上游停在 2.19.0），所以删掉了。
#
# ## 核对结论落在 `docs/project/UPSTREAM.md` 的一行上（2026-12-03）
#
# **「并入」不要求 git merge**：上游每个提交在本仓能指出等价物就算 —— 功能已实现、查明无需、
# 或**设计上不采用并写明理由**（见 docs/decisions/2026-12.md 的「核对等价即视为已并入」）。
# 这条是为了避免「为了凑核心号去 merge 一份自己已经重写过的代码」。
#
# 核对的产物是 `docs/project/UPSTREAM.md` 里的 `upstream-verified: X.Y.Z` 那一行：
#   - `rev` 读它：核心号直接抬到这个已核对版本（否则核对完上游，rev 还会把事实说小一号）；
#   - `upstream X.Y.Z` 要求它**已经**等于 `X.Y.Z`，不相等就拒绝（先核对、再抬号）；
#     确实要跳过用 `SKIP_VERIFIED_CHECK=1`，并在提交信息里写明理由。
# 脚本只照这一行算号，**不替你判断等价**：核对台账在 CHANGELOG-DEV.md 与决策记录里，
# 每条结论带 `文件:行号` 或测试名。核对撞出的缺口先补、再抬号 —— 顺序反了就是先宣称并入、
# 后补漏。
#
# 后缀不改变任何运行时行为：客户端的能力判断走 `connection.ready` 的能力位，「最低版本」
# 只是安装门槛（AGENTS.md §1）；本仓也不发 npm 包（发布者是上游）。同核心号的无后缀正式版
# （`2.19.0`）本仓永远不会发布，所以 `2.19.0-asulada.1 < 2.19.0` 这条排序对我们没有副作用。
#
# ## 三道拒绝
#
#   - 工作区有 tracked 改动 → 拒绝（上面那 7 个文件除外；`ALLOW_DIRTY=1` 放行并打印清单）
#   - tag 已存在 → 拒绝（重发同一版：`git tag -d vX` + `git push origin :refs/tags/vX`）
#   - 当前分支不是 `main` → 拒绝（`BRANCH=<名字>` 覆盖）
#
# 用法：
#   bash scripts/bump-release.sh                 # rev（默认）：同一个上游版本再发一次，N +1
#   bash scripts/bump-release.sh rev             # 同上，写出来更明确
#   bash scripts/bump-release.sh upstream 2.20.0 # 并入新的上游版本：核心号换、N 归 1
#   bash scripts/bump-release.sh tag             # 版本号已经写好、只差发版：不抬版本、不提交，只打 tag
#   bash scripts/bump-release.sh --dry-run  # 只算、只打印，不动任何文件、不推
#   PUSH_TAG=0 bash scripts/bump-release.sh # 提交与 tag 都留在本地，一个字节都不推
#
# ## tag 模式（版本号已经落盘的时候）
#
# `tag` 子命令不碰版本号、不写任何文件、不提交。它只验四件事 —— tag 名等于 package.json 的
# 版本、该版本在 CHANGELOG 里有条目、文档门禁绿、工作区 tracked 改动为零 —— 然后在当前 HEAD
# 上打 annotated tag，按 `PUSH_TAG` 决定推不推。用在「版本号已经随功能提交写好、门禁也绿了，
# 只差把 tag 推上去」：`v2.19.0-asulada.2` 就是这么发的（再跑一次 rev 会把它跳成 -asulada.3，
# 而那一版其实一次都没发过）。
set -euo pipefail
cd "$(dirname "$0")/.."

PKG="package.json"
VER_TS="src/shared/version.ts"
OPENAPI="docs/api/openapi.yaml"
ASYNCAPI="docs/api/asyncapi.yaml"
README_ZH="README.md"
README_EN="README.en.md"
CHANGELOG="docs/project/CHANGELOG-DEV.md"
BRANCH="${BRANCH:-main}"
# 默认 rev：核心号不动、后缀 +1。换上游版本要显式 `upstream X.Y.Z`。
LEVEL="rev"
UPSTREAM_VER=""
DRY_RUN=0
# 1 = tag 模式：不抬版本号、不改文件、不提交，只给 package.json 里现有的版本打 tag。
TAG_ONLY=0
# 版本后缀的固定字（`X.Y.Z-asulada.N`）：换它就等于换一套版本号口径，别随手改。
STEM="asulada"
# 1 = 打 tag 后推 origin（默认）；0 = 连 tag 都不推，全留在本地（本机没网/没授权时用）。
PUSH_TAG="${PUSH_TAG:-1}"

say() { printf '\033[36m%s\033[0m\n' "$*"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
warn() { printf '\033[33m! %s\033[0m\n' "$*" >&2; }

# 从 remote URL 取 `owner/repo`。
# 不用 sed 的 lazy 量词（`+?`）：BSD sed 不认，macOS 上会报
# `RE error: repetition-operator operand invalid` 并让整个脚本非零退出 ——
# 功能已经做完了、tag 也打上了，却在最后一句打印提示时失败（2026-11-30 撞到）。
remote_slug() { # $1=remote url
  local url="${1%.git}" repo rest owner
  url="${url%/}"
  repo="${url##*[/:]}"
  rest="${url%[/:]*}"
  owner="${rest##*[/:]}"
  if [ -n "${owner}" ] && [ -n "${repo}" ] && [ "${repo}" != "${url}" ]; then
    printf '%s/%s' "${owner}" "${repo}"
  else
    printf '%s' "${url}"
  fi
}

# 打完 tag 之后的收尾：推不推、以及告诉人接下来看哪里。bump 模式与 tag 模式共用一份，
# 免得两条路径对「分支要不要自己推」说法不一致。
finish_tag() { # $1=tag 名
  local tag="$1" remote slug ahead
  if [ "${PUSH_TAG}" = "1" ]; then
    say "推 tag ${tag} …（tag 那趟会跑 pnpm pack，把 tgz 挂上 GitHub Release）"
    git push origin "$tag"
  else
    warn "PUSH_TAG=0：tag ${tag} 只在本机，没推。要发版时自己跑：git push origin ${tag}"
  fi
  remote="$(git remote get-url origin 2>/dev/null || echo '')"
  slug="$(remote_slug "$remote")"
  # 分支落后就明说：tag 已经指到这个提交上了，但 origin 的 main 还没走到它。
  if git rev-parse --verify --quiet "origin/${BRANCH}" >/dev/null 2>&1; then
    ahead="$(git rev-list --count "origin/${BRANCH}..HEAD" 2>/dev/null || echo 0)"
    if [ "${ahead:-0}" -gt 0 ]; then
      warn "origin/${BRANCH} 比本地少 ${ahead} 个提交（含这次的提交）；本脚本不推分支，记得自己 git push origin ${BRANCH}"
    fi
  fi
  if [ "${PUSH_TAG}" = "1" ]; then
    say "tag 推完了。看进度：https://github.com/${slug}/actions"
    say "Release 会落在：https://github.com/${slug}/releases/tag/${tag}"
    say "分工：分支那趟跑 pnpm check（你自己推触发），tag 那趟 pnpm pack + 发版。"
  else
    say "一个字节都没推。要发版就先把分支推上去让 ci.yml 绿，再 git push origin ${tag}"
    say "Release 会落在：https://github.com/${slug}/releases/tag/${tag}"
  fi
}

# 用 while + 下标而不是 `for arg in "$@"`：`upstream` 要吃下一个参数。
ARGS=("$@")
i=0
while [ "$i" -lt "${#ARGS[@]}" ]; do
  arg="${ARGS[$i]}"
  case "$arg" in
    tag) TAG_ONLY=1 ;;
    rev) LEVEL="rev" ;;
    upstream)
      i=$((i + 1))
      [ "$i" -lt "${#ARGS[@]}" ] || die "upstream 后面要跟版本号，例如：upstream 2.20.0"
      UPSTREAM_VER="${ARGS[$i]}"
      LEVEL="upstream"
      ;;
    major|minor|patch)
      die "本仓没有 ${arg}：核心号恒等于所含上游版本。本仓自己的第 N 次发布用 rev（默认），并入新上游用 upstream X.Y.Z"
      ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help) awk 'NR > 1 && /^set -euo pipefail/ { exit } NR > 1 { sub(/^# ?/, ""); print }' "$0"; exit 0 ;;
    *) die "不认识的参数：${arg}（只接 tag|rev|upstream X.Y.Z、--dry-run）" ;;
  esac
  i=$((i + 1))
done

for f in "$PKG" "$VER_TS" "$OPENAPI" "$ASYNCAPI" "$README_ZH" "$README_EN" "$CHANGELOG"; do
  [ -f "$f" ] || die "找不到 ${f}（请在仓根跑，或让脚本自己在仓根）"
done

# ── 1. 现状 ────────────────────────────────────────────────────────────
CUR_VER="$(grep -m1 '"version"' "$PKG" | sed -E 's/.*"version": *"([^"]+)".*/\1/')"
[ -n "$CUR_VER" ] || die "${PKG} 里没有 version 字段"

# 拆成「核心号 X.Y.Z」+「后缀计数器 N」：2.19.0-asulada.2 → 核心 2.19.0、N=2。
# 上游原样的 2.19.0（没有后缀）N 视为 0：第一次 rev 就从 -asulada.1 起。
CORE="${CUR_VER%%-*}"
SUF=""
if [ "$CUR_VER" != "$CORE" ]; then
  PRE="${CUR_VER#"$CORE"-}"
  case "$PRE" in
    "$STEM".*) SUF="${PRE#"$STEM".}" ;;
    *) die "${PKG} 的版本后缀是 ${PRE}，不是本仓的 ${STEM}.N（要按上游口径发版请用上游脚本）" ;;
  esac
fi
case "$CORE" in
  [0-9]*.[0-9]*.[0-9]*) ;;
  *) die "${PKG} 里的版本核心号不是 X.Y.Z：${CUR_VER}" ;;
esac
case "${SUF:-0}" in
  *[!0-9]*) die "后缀计数器不是整数：${CUR_VER}" ;;
esac

# ── 0. tag 模式：版本号已经落盘，只打 tag ─────────────────────────────────
# 不抬版本号、不写任何文件、不提交。四条判据全过才打 tag：工作区 tracked 改动为零、
# tag 名等于 package.json 的版本、CHANGELOG 有这一版的条目、文档门禁绿。
if [ "$TAG_ONLY" = 1 ]; then
  NEW_VER="$CUR_VER"
  NEW_TAG="v$NEW_VER"
  say "tag 模式：不抬版本号、不改文件、不提交 —— 只给 ${PKG} 里现有的 ${NEW_VER} 打 tag"
  say "目标：${NEW_TAG} ｜ 分支 ${BRANCH} ｜ PUSH_TAG=${PUSH_TAG}（1 = 打完就推）"
  if [ "$DRY_RUN" = 1 ]; then
    say "DRY_RUN=1：到此为止，没打 tag、没推送。"
    exit 0
  fi
  DIRTY="$(git status --porcelain --untracked-files=no || true)"
  if [ -n "$DIRTY" ]; then
    printf '%s\n' "$DIRTY" >&2
    die "工作区不干净。tag 模式不提交任何东西，要求 tracked 改动为零（先提交或 stash）。"
  fi
  CUR_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
  [ "$CUR_BRANCH" = "$BRANCH" ] || die "当前在 ${CUR_BRANCH}，不是 ${BRANCH}（用 BRANCH=$CUR_BRANCH 覆盖）"
  if git rev-parse -q --verify "refs/tags/$NEW_TAG" >/dev/null; then
    die "tag ${NEW_TAG} 已存在。重发同一版请先 git tag -d ${NEW_TAG} && git push origin :refs/tags/${NEW_TAG}"
  fi
  grep -qE "^## v?$NEW_VER([ ·-]|$)" "$CHANGELOG" ||
    die "${CHANGELOG} 里没有 ${NEW_VER} 的条目标题 —— 先把这一版的变更记录补上，再打 tag。"
  say "自查：tag 名 = package.json 版本、CHANGELOG 有 ${NEW_VER} 条目"
  if [ -x node_modules/.bin/tsx ]; then
    say "跑文档门禁：node_modules/.bin/tsx scripts/check-project-docs.ts"
    node_modules/.bin/tsx scripts/check-project-docs.ts || die "文档门禁红了，tag 没打。"
    say "文档门禁通过"
  else
    warn "没找到 node_modules/.bin/tsx（没装依赖？），跳过文档门禁 —— tag 那趟 CI 会兜住"
  fi
  git tag -a "$NEW_TAG" -m "$NEW_TAG" "$(git rev-parse HEAD)"
  say "已打 tag：${NEW_TAG} → $(git rev-parse --short HEAD)"
  finish_tag "$NEW_TAG"
  exit 0
fi

LAST_TAG="$(git tag --list 'v[0-9]*' --sort=-v:refname | head -n1 || true)"

# 比较两个 X.Y.Z 核心号：$1 大于 $2 打 1、相等 0、小于 -1。
# 纯 bash 比，不依赖 `sort -V`（GNU 才有；BSD 上行为不同 —— 见 PITFALLS 里 sed 的 lazy 量词那条）。
ver_cmp() { # $1 $2 = X.Y.Z
  local -a A B
  local i x y
  IFS=. read -r -a A <<<"$1"
  IFS=. read -r -a B <<<"$2"
  for i in 0 1 2; do
    x="${A[$i]:-0}"
    y="${B[$i]:-0}"
    if [ "$((10#$x))" -gt "$((10#$y))" ]; then echo 1; return 0; fi
    if [ "$((10#$x))" -lt "$((10#$y))" ]; then echo -1; return 0; fi
  done
  echo 0
}

# ── 1.5 上游核对基线：让 rev 跟着「已核对的版本」走 ────────────────────────
# 「核对等价即视为已并入」是人的判断，但**结论**可以落成一行机器可读的声明：
#   docs/project/UPSTREAM.md 里的 `upstream-verified: X.Y.Z`
# 有声明时，rev 的「核心号不动」= 抬到这个已核对版本；没有就退回 package.json
# 的核心号（与 2026-12-03 之前一致）并说一声。
# 为什么不让脚本自己推断：本地 tag 表里就躺着上游的 v2.20.0（`git fetch westanke --tags`
# 带回来的），跟着 tag 走会把「没合并」谎报成「已合并」。核对只能由人做，脚本只管照声明算号。
BASELINE="docs/project/UPSTREAM.md"
VERIFIED=""
if [ -f "$BASELINE" ]; then
  VERIFIED="$(grep -m1 -E '^upstream-verified: *[0-9]+\.[0-9]+\.[0-9]+ *$' "$BASELINE" | sed -E 's/.*: *//; s/ *$//' || true)"
fi
if [ -z "$VERIFIED" ]; then
  warn "${BASELINE} 里没有 \`upstream-verified: X.Y.Z\` —— rev 只能按 package.json 的核心号 ${CORE} 走（核对完上游记得补这一行）"
elif [ "$(ver_cmp "$VERIFIED" "$CORE")" = -1 ]; then
  warn "核对基线 ${VERIFIED} 比 package.json 的核心号 ${CORE} 还小 —— 这一行没跟上，先确认它是不是忘了改"
elif [ "$LEVEL" = rev ] && [ "$(ver_cmp "$VERIFIED" "$CORE")" = 1 ]; then
  PROMOTE_NOTE="核对基线：上游 ${VERIFIED} 已核对并入（${BASELINE}）→ 核心号 ${CORE} 抬到 ${VERIFIED}，本仓次数归 1"
  CORE="$VERIFIED"
  SUF=""
  PROMOTED=1
fi

case "$LEVEL" in
  rev)
    if [ -n "${PROMOTED:-}" ]; then
      NEW_VER="${CORE}-${STEM}.1"
      REASON="核对基线里 ${CORE} 已核对并入，本仓在该上游版本上第一次发布"
    elif [ -n "$SUF" ]; then
      NEW_VER="${CORE}-${STEM}.$((SUF + 1))"
      REASON="核心号 ${CORE} 不动（= 所含上游版本），本仓次数 ${SUF} 抬到 $((SUF + 1))"
    else
      NEW_VER="${CORE}-${STEM}.1"
      REASON="核心号 ${CORE} 不动（= 所含上游版本），本仓在该上游版本上第一次发布"
    fi
    ;;
  upstream)
    case "$UPSTREAM_VER" in
      *[!0-9.]*|*..*|.*|*.) die "upstream 的版本号只能是 X.Y.Z（数字和点）：${UPSTREAM_VER}" ;;
      [0-9]*.[0-9]*.[0-9]*) ;;
      *) die "upstream 的版本号要写成 X.Y.Z：${UPSTREAM_VER}" ;;
    esac
    case "$(ver_cmp "$UPSTREAM_VER" "$CORE")" in
      1) ;;
      *) die "upstream ${UPSTREAM_VER} 不比当前核心号 ${CORE} 大 —— 并入上游才用这个模式；本仓自己的改动请用 rev" ;;
    esac
    # 先核对、再抬号：核对结论落在 $BASELINE 的那一行上，没写就不许抬。
    if [ "${SKIP_VERIFIED_CHECK:-0}" != 1 ] && [ "$VERIFIED" != "$UPSTREAM_VER" ]; then
      die "核对基线没跟上：${BASELINE} 里写的是 \`upstream-verified: ${VERIFIED:-（没有这一行）}\`，
     而你要并入 ${UPSTREAM_VER}。先在 ${BASELINE} 写上 ${UPSTREAM_VER} 并补核对台账，
     再跑这条命令；确实要跳过判据用 SKIP_VERIFIED_CHECK=1，并在提交信息里写明理由。"
    fi
    NEW_VER="${UPSTREAM_VER}-${STEM}.1"
    REASON="并入上游 ${UPSTREAM_VER}：核心号 ${CORE} 抬到 ${UPSTREAM_VER}，本仓次数归 1"
    ;;
esac
NEW_TAG="v$NEW_VER"

say "当前：package.json ${CUR_VER} ｜最近 tag：${LAST_TAG:-无}"
[ -n "${PROMOTE_NOTE:-}" ] && say "${PROMOTE_NOTE}"
say "算法：${REASON}"
say "目标：${NEW_VER} ｜ tag ${NEW_TAG} ｜ 分支 ${BRANCH}"

# CHANGELOG 顶部那条「未发布」抬成这一版；先算出来给 dry-run 看。
ENTRY_LINE="$(grep -nE '^## 未发布 · ' "$CHANGELOG" | head -n1 || true)"
# 只能有一条「未发布」。多条时 **必须** 先并成一条再发版：
# 2026-12-02 之前的 `replace_line` 会把**所有**匹配行一起改名，于是同一版本号
# 出现两个 `## vX` 标题（v2.19.0-asulada.3 / .4 都这样），而取正文的脚本只认
# 其中一段 —— 要么漏一半内容，要么干脆把后续几版也发出去。
UNRELEASED_COUNT="$(grep -cE '^## 未发布 · ' "$CHANGELOG" || true)"
if [ "${UNRELEASED_COUNT:-0}" -gt 1 ]; then
  die "$CHANGELOG 里有 ${UNRELEASED_COUNT} 条「## 未发布 · …」。
     先把它们并成一条（保留各段正文、标题只留一个），再跑这个脚本 ——
     否则改名后同一版本号会出现多个 ## 标题，Release 正文会取错段。"
fi
if [ -z "$ENTRY_LINE" ]; then
  if [ "$DRY_RUN" = 1 ]; then
    warn "$CHANGELOG 顶部没有「## 未发布 · …」条目 —— 这一版不会有变更记录，门禁会红。"
  else
    die "$CHANGELOG 顶部没有「## 未发布 · …」条目。
     门禁要求「有一条标题以新版本号开头」。先在 CHANGELOG 顶部写一条
     「## 未发布 · <一句话>」，再跑这个脚本 —— 它会把那条抬成 \`## $NEW_TAG · …\`。"
  fi
  NEW_ENTRY=""
else
  LINENO_OF_ENTRY="${ENTRY_LINE%%:*}"
  OLD_ENTRY="${ENTRY_LINE#*:}"
  NEW_ENTRY="## $NEW_TAG${OLD_ENTRY#\## 未发布}"
  say "CHANGELOG 第 $LINENO_OF_ENTRY 行："
  say "  旧：$OLD_ENTRY"
  say "  新：$NEW_ENTRY"
fi

if [ "$DRY_RUN" = 1 ]; then
  say "DRY_RUN=1：到此为止，没有改动任何文件、没有推送。"
  exit 0
fi

# ── 2. 安全闸 ──────────────────────────────────────────────────────────
DIRTY="$(git status --porcelain --untracked-files=no | grep -vE "^ M ($PKG|$VER_TS|$OPENAPI|$ASYNCAPI|$README_ZH|$README_EN|$CHANGELOG)$" || true)"
if [ -n "$DIRTY" ]; then
  if [ "${ALLOW_DIRTY:-0}" = "1" ]; then
    warn "工作区有未提交的 tracked 改动，ALLOW_DIRTY=1 放行（它们不会进这次提交）："
    printf '%s\n' "$DIRTY" >&2
  else
    printf '%s\n' "$DIRTY" >&2
    die "工作区不干净。先提交/暂存，或用 ALLOW_DIRTY=1 明确放行。"
  fi
fi

CUR_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
[ "$CUR_BRANCH" = "$BRANCH" ] || die "当前在 ${CUR_BRANCH}，不是 ${BRANCH}（用 BRANCH=$CUR_BRANCH 覆盖）"

if git rev-parse -q --verify "refs/tags/$NEW_TAG" >/dev/null; then
  die "tag $NEW_TAG 已存在。重发同一版请先 git tag -d $NEW_TAG && git push origin :refs/tags/$NEW_TAG"
fi

# ── 3. 写回版本号（保留原文件行尾：这些文件在本机是 CRLF，sed 会把 \r 吃掉）────
replace_line() { # $1=文件 $2=匹配用的 ERE $3=新行内容（不含行尾）
  local file="$1" pat="$2" new="$3" cr="" tmp
  if grep -q $'\r' "$file" 2>/dev/null; then cr=$'\r'; fi
  tmp="$(mktemp)"
  awk -v pat="$pat" -v new="$new" -v cr="$cr" \
    '$0 ~ pat { print new cr; next } { print }' "$file" >"$tmp"
  cat "$tmp" >"$file"   # 不用 mv：mv 换 inode，会丢权限位与硬链接
  rm -f "$tmp"
}

replace_first_line() { # 同 replace_line，但只换**第一处**匹配（CHANGELOG 的「未发布」用它）
  local file="$1" pat="$2" new="$3" cr="" tmp
  if grep -q $'\r' "$file" 2>/dev/null; then cr=$'\r'; fi
  tmp="$(mktemp)"
  awk -v pat="$pat" -v new="$new" -v cr="$cr" \
    '$0 ~ pat && !hit { print new cr; hit = 1; next } { print }' "$file" >"$tmp"
  cat "$tmp" >"$file"
  rm -f "$tmp"
}

replace_sub() { # $1=文件 $2=字面量（正则元字符会被转义） $3=替换文本；行尾原样保留
  local file="$1" needle="$2" new="$3" tmp
  needle="$(printf '%s' "$needle" | sed 's/[][\\.^$*+?(){}|]/\\&/g')"
  tmp="$(mktemp)"
  # 走 ENVIRON 而不是 `awk -v`：-v 会把 `\.` 这层转义吃掉（还会报 warning），
  # ENVIRON 的字符串按字面进入 awk，正则里的 `\.` 才真的表示「字面点」。
  REPL_NEEDLE="$needle" REPL_NEW="$new" \
    awk 'BEGIN { n = ENVIRON["REPL_NEEDLE"]; w = ENVIRON["REPL_NEW"] } { gsub(n, w); print }' "$file" >"$tmp"
  cat "$tmp" >"$file"
  rm -f "$tmp"
}

replace_sub "$PKG" "\"version\": \"$CUR_VER\"" "\"version\": \"$NEW_VER\""
say "写入 ${PKG}：$NEW_VER"

replace_line "$VER_TS" '^export const PLUGIN_VERSION' "export const PLUGIN_VERSION = '$NEW_VER'"
say "写入 ${VER_TS}：PLUGIN_VERSION $NEW_VER"

# 两个 schema 的 info.version 都是文件里的第一处 `  version:`（缩进两格）。
replace_line "$OPENAPI" '^  version: ' "  version: $NEW_VER"
replace_line "$ASYNCAPI" '^  version: ' "  version: $NEW_VER"
say "写入 $OPENAPI / ${ASYNCAPI}：info.version $NEW_VER"

# README 两站各有两处：页眉 badge 与「项目信息 / Project」里的当前版本行。
replace_sub "$README_ZH" "v$CUR_VER" "v$NEW_VER"
replace_sub "$README_EN" "v$CUR_VER" "v$NEW_VER"
say "写入 $README_ZH / ${README_EN}：v$CUR_VER → v$NEW_VER"

if [ -n "$NEW_ENTRY" ]; then
  # 只抬第一条：`replace_line` 是「全部匹配行都换」，用它会让同时存在的其它
  # 「## 未发布」标题也被改成同一个版本号（2026-12-02 前就是这样埋下重复标题的）。
  replace_first_line "$CHANGELOG" '^## 未发布 · ' "$NEW_ENTRY"
  say "写入 ${CHANGELOG}：顶部「未发布」→「${NEW_TAG}」"
fi

# 自查：三处硬判据（门禁会红的那三条，先自己看一眼）
grep -q "\"version\": \"$NEW_VER\"" "$PKG" || die "写回后 $PKG 不是 $NEW_VER"
grep -q "PLUGIN_VERSION = '$NEW_VER'" "$VER_TS" || die "写回后 $VER_TS 不是 $NEW_VER"
grep -qE "^## v?$NEW_VER([ ·-]|$)" "$CHANGELOG" || die "写回后 $CHANGELOG 里没有 $NEW_VER 的条目标题"

# ── 4. 文档门禁（本机能跑的那道；typecheck/test 交给 CI）─────────────────────
if [ -x node_modules/.bin/tsx ]; then
  say "跑文档门禁：node_modules/.bin/tsx scripts/check-project-docs.ts"
  node_modules/.bin/tsx scripts/check-project-docs.ts || die "文档门禁红了，已改的文件留在工作区，自己看一眼再重跑"
  say "文档门禁通过"
else
  warn "没找到 node_modules/.bin/tsx（没装依赖？），跳过文档门禁 —— CI 会兜住，但本地先绿更省事"
fi

# ── 5. 提交 + 打 tag + 推 ──────────────────────────────────────────────
git add "$PKG" "$VER_TS" "$OPENAPI" "$ASYNCAPI" "$README_ZH" "$README_EN" "$CHANGELOG"
git commit --quiet -m "chore(release): $NEW_TAG"
say "已提交：chore(release): $NEW_TAG"

git tag -a "$NEW_TAG" -m "$NEW_TAG" "$(git rev-parse HEAD)"
say "已打 tag：$NEW_TAG"

# 推送与后续提示交给 finish_tag：它只推 tag（分支由你自己推，好让「什么时候发版」由人定），
# tag 模式走同一份，两条路径对「分支还要自己推」的说法才不会漂。
finish_tag "$NEW_TAG"
