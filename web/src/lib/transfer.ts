/**
 * 传图完整性（第五批，纯逻辑可单测）：
 * 空文件（0 字节）在发送前就拦下，不落盘、不进暂存、不推手机；
 * push 后查手机端实际字节数与源大小对账，对不上（截断/0 字节/查不到）
 * 就删掉手机上的残文件重试，最多 3 次；最终失败也清理残文件，
 * 手机相册里不留 0 字节坏图。源大小未知（本机路径选图拿不到大小）时
 * 至少保证手机端 >0 字节。
 */

/** 传图最多尝试次数（含第一次）：完整性失败自动重试，封顶防死循环。 */
export const IMAGE_PUSH_MAX_ATTEMPTS = 3;

/** 空文件拦截文案：size 已知且为 0 返回人话问题，否则 null（未知大小放行到对账环节）。 */
export function emptyImageProblem(name: string, size: number | null): string | null {
  if (size !== null && Number.isFinite(size) && size <= 0) {
    return `「${name}」是空文件（0 字节），没有发送。下一步：换一张完整的图片再发`;
  }
  return null;
}

export type ImageIntegrityVerdict = "ok" | "retry" | "fail";

/**
 * 一次 push 后的完整性判定：
 * - 手机端大小 >0 且（源大小未知或与源一致）→ ok；
 * - 其余（0 字节/截断/查不到/push 本身失败传 null）→ 还有次数就 retry，
 *   用完次数 fail（调用方负责删残文件）。
 */
export function imageIntegrityVerdict(input: {
  expectedSize: number | null;
  remoteSize: number | null;
  attempt: number;
  maxAttempts?: number;
}): ImageIntegrityVerdict {
  const { expectedSize, remoteSize, attempt } = input;
  const maxAttempts = input.maxAttempts ?? IMAGE_PUSH_MAX_ATTEMPTS;
  const intact =
    remoteSize !== null &&
    remoteSize > 0 &&
    (expectedSize === null || expectedSize <= 0 || remoteSize === expectedSize);
  if (intact) return "ok";
  return attempt < maxAttempts ? "retry" : "fail";
}

/** 完整性失败的人话原因（日志/回执用）：说清期望与实际字节数。 */
export function imageIntegrityProblem(
  name: string,
  expectedSize: number | null,
  remoteSize: number | null,
): string {
  if (remoteSize === null) return `「${name}」传完后在手机上查不到文件`;
  if (remoteSize === 0) return `「${name}」传到手机上变成了 0 字节空文件`;
  return `「${name}」传到手机上大小对不上（源 ${expectedSize ?? "?"} 字节，手机上 ${remoteSize} 字节）`;
}
