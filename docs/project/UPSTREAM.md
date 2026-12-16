# 上游核对基线

> 核心号（`2.20.0` 里的 `2.20.0`）**恒等于已核对并视为并入的上游版本**。口径见
> [`docs/decisions/2026-12.md`](../decisions/2026-12.md) 的「核对等价即视为已并入」、
> 以及 [`2026-11.md`](../decisions/2026-11.md) 的「核心号恒等于所含上游版本」。

```
upstream-verified: 3.0.1
```

**上面那一行是给脚本读的，格式别改**（`scripts/bump-release.sh` 用
`grep -E '^upstream-verified: *[0-9]+\.[0-9]+\.[0-9]+ *$'` 取它）：

- `rev`（默认）：核心号取这一行、本仓次数归 1 —— 所以核对完上游只要改这一行，
  `bash scripts/bump-release.sh` 就会给出 `2.20.0-asulada.1`，不会说小成 `2.19.0-asulada.7`。
- `upstream X.Y.Z`：要求这一行**已经**等于 `X.Y.Z`，否则拒绝（先核对、再抬号，
  顺序反了就是先宣称并入、后补漏）。`SKIP_VERIFIED_CHECK=1` 可跳过，但要在提交信息里说明理由。

## 为什么是"一行声明"而不是让脚本自己推断

「已并入」是人的判断：本仓是 fork，**功能等价与 git merge 是两件事**。
2026-12-03 之前，这个判断只存在于人的脑子里 —— 核实过 `git merge-base --is-ancestor` 全 false 之后，
`rev` 仍然给出 `2.19.0-asulada.7`，等于把已经核对完的事实说小一号。反过来让脚本"自动"跟在
`git tag` 后面更糟：本地 tag 表里就有上游的 `v2.20.0`（`git fetch westanke --tags` 带回来的），
它指向上游独有的提交，跟着它走会直接谎报并入。

所以分工是：**人负责核对并写这一行，脚本负责照它算号**。核对台账在
[`CHANGELOG-DEV.md`](CHANGELOG-DEV.md) 与决策记录里，每条结论都带 `文件:行号` 或测试名。

## 核对台账

| 上游版本 | 核对日期 | 结论 | 详情 |
|---|---|---|---|
| `3.0.1` | 2026-12-16 | **真 merge 进来**，在已合入的 v3.0.0 之上再并入 8 个提交（`02d952a..a64b1b2`）：DS Bot 读写面（`snapshot()` / `ensureFresh()`、`ds-bot/failed` / `ds-bot/unavailable` / `ds-bot/invalid-response`）、`dsBotAutoGrantAllRoots` 开关、cloudflared 限流退避、iroh Linux 改 musl 静态编；版本号不跟上游（仍 2.24.1-asulada.1） | [CHANGELOG-DEV.md](CHANGELOG-DEV.md) 的「未发布 · 合并上游 v3.0.1」一节（2026-12-16） |
| `3.0.0` | 2026-12-15 | **真 merge 进来**，41 个提交（`4fbd5a5..02d952a`），15 个冲突文件逐个取舍：上游 2.25.0–2.28.0 + 3.0.0 的能力照收（iroh 隧道 `iroh.ts`/`iroh-bin.ts`、`/tunnel` 并入 `/remote` 功能后缀、会合多服务端、客户端申报 `X-DSH-Client` + `Accept-Language` + `client-brief`、`session-read-v1` 三帧、翻译 `translation-v1`、28 条 REST 标 deprecated）；**内核基线跟上游抬到 `>=0.3.0-rc.1 <0.4.0`**（只认 `models/catalog` / `models/initializeDefaultModel` / `desktopFiles/canOpen`，不做双端点回落）；App 下载 / 识图两张卡仍由本仓保留（主列表 4 张 + 高级组 2 张）；版本号不跟上游（仍 2.24.1-asulada.1） | [CHANGELOG-DEV.md](CHANGELOG-DEV.md) 的合并上游 v3.0.0 一节（2026-12-15）、[`decisions/2026-12.md`](../decisions/2026-12.md) |
| `2.24.1` | 2026-12-09 | **真 merge 进来**，`v2.23.0` + `v2.24.1` 两个 tag（`ce19b0b`），24 个冲突文件逐项取舍：自动配对（`rendezvous-v1`）、REST 字节读分桶限流 + `ETag`、`expectedModifiedAt` 写冲突前置校验（`fs-conflict-v1`）、附件流式传输、跨平台路径规范化全部照收；**上游 `chat/assistant-media.ts` 不收**（本仓 `media-blocks.ts` 已是等价投影，收进来同一条消息会投两次）；**上游删掉的「App 下载」与「识图」两张卡本仓保留**（`image_handoff_subdir` 的后端与 `api.ts` 都在，收下来这个设置就再改不了）；版本号不跟上游 | [`CHANGELOG-DEV.md`](CHANGELOG-DEV.md) 的「未发布 · 合并上游 v2.24.1」（2026-12-09） |
| `2.23.0` | 2026-12-09 | 与 `2.24.1` 同批 merge 进来：会合服务四个模块 + `/manage/rendezvous/*` 六条 + 隧道卡里的 `RendezvousSection`、`POST /api/v1/devices/auto-pair`（`security: []`，`key` 16–64 位、5 次/分钟/IP）、帧 `device.sync` / `device.pair`；面板改版（3 张主卡 + 高级组只剩根目录）**部分不采用**，见上一行 | 同上 |
| `2.22.0` | 2026-12-05 | **真 merge 进来**，12 个提交（`264804b..ad4db52`），43 个冲突文件逐个处理：代码/测试取上游（它收走了本仓对应的那批实现），文档手工并集；**媒体块投影是本仓独有的，保留不撤**（上游 ADR-0011 走相反路线：桥侧字节 + `attachmentId`） | [`CHANGELOG-DEV.md` 的「未发布」段](CHANGELOG-DEV.md) 的「同步上游 v2.22.0」小节 |
| `2.21.0` | 2026-12-04 | **真 merge 进来**，14 个提交（`7a8682e..264804b`），21 个冲突文件逐个处理：本仓重写过的三处取本仓版、`assistant-images.ts` 保留但不接历史、帧词表取并集 | [`CHANGELOG-DEV.md` 的「未发布」段](CHANGELOG-DEV.md) 的「同步上游 v2.21.0」小节 |
| `2.20.0` | 2026-12-03 | 五个提交逐条核对：缓存已自实现、附图 registry **不采用**、版本号/哈希无需、两处测试修复已有、`frame-fixtures` 的 realpath 本次补上 | [`CHANGELOG-DEV.md` 的「未发布」段](CHANGELOG-DEV.md)、[`decisions/2026-12.md`](../decisions/2026-12.md) |

> 抬核心号**不需要**先 `git merge`（本仓是 fork，功能等价与 git merge 是两件事）。真去 merge
> 一份自己已经重写过的代码，只会在冲突里把两边实现搅在一起 —— 这也是这条口径要写下来的原因。
> `2.21.0` 是例外：它新增的是**我们没有的那批能力**（分信道、二进制分帧、图片通道、设备工具），
> 没有可等价的替代实现，所以只能真合并。
