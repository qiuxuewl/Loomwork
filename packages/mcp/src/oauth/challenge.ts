/**
 * `WWW-Authenticate` 中 Bearer 质询的解析。传输层据此判断 401 是否要求 OAuth 登录，发现流程据此取得资源元数据的地址。
 */

export interface BearerChallenge {
  /** 受保护资源元数据的地址。 */
  resourceMetadata?: string
  /** 访问该资源所需的 scope，以空格分隔。 */
  scope?: string
}

/**
 * 解析 `WWW-Authenticate` 中的 Bearer 质询（RFC 6750 第 3 节）；没有 Bearer 质询时返回 null。
 * 同一个头可以含多个质询（`Basic realm="a", Bearer …`），参数读取到下一个质询的方案名为止。
 */
export function bearerChallenge(header: string | null): BearerChallenge | null {
  if (!header) return null
  const scheme = /(?:^|,)\s*Bearer(?=\s|,|$)/i.exec(header)
  if (!scheme) return null
  let rest = header.slice(scheme.index + scheme[0].length)
  const params: Record<string, string> = {}
  const param = /^\s*,?\s*([A-Za-z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]*))/
  for (let m = param.exec(rest); m; m = param.exec(rest)) {
    params[(m[1] as string).toLowerCase()] =
      m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : (m[3] ?? '')
    rest = rest.slice(m[0].length)
  }
  return {
    ...(params.resource_metadata ? { resourceMetadata: params.resource_metadata } : {}),
    ...(params.scope ? { scope: params.scope } : {}),
  }
}
