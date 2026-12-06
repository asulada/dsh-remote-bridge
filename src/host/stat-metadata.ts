/**
 * 对外发的时间戳一律**取整毫秒**。
 *
 * Node 的 `stat.mtimeMs` 是 `number`：在 NTFS（100ns 精度）这类文件系统上带小数，
 * 本机实测 `{size:43607, modifiedAt:1796516878223.6611}`。而 wire 上 `modifiedAt`
 * 声明的是 `integer`（`src/shared/contracts.ts` 的 `FileEntryView`、
 * `docs/api/openapi.yaml` 的 `/roots/resolve` 与 `listEntries`），客户端也按整数读。
 *
 * JSON 本身没有整数类型：`1796516878223.6611` 进了 Dart 就是 `double`，
 * dsh-Chat 的 `gateway_rest.dart` 最早写的是 `j['modifiedAt'] as int?`，
 * 一撞就是 `_TypeError: type 'double' is not a subtype of type 'int?' in type cast`
 * （客户端随后改成 `_intOrNull` 兜 `num`，但那是客户端替桥圆谎，不是桥做对了）。
 *
 * 取整方向用 `Math.floor`（与 `file-service.ts` 的 `etagFromStat` 一致）：时间戳不是
 * 时长，向下取整不会把「还没发生」的时刻报成未来；同一文件在同一秒内两次 stat
 * 也得到同一个整数，弱验证器不会因此漂。
 */
export function modifiedAtOf(info: { readonly mtimeMs: number }): number {
  return Math.floor(info.mtimeMs)
}
