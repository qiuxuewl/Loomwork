/**
 * 网络响应正文的解码，`web_fetch` 与插件的 `net.fetch` 共用。
 *
 * 不要一律按 UTF-8 解码：GBK、Big5 等编码的网页按 UTF-8 解码后每个汉字都变为 U+FFFD，
 * 落盘与投递的都是这份乱码，原字节无法从中恢复。
 */

/** 判定是否为二进制时检查的开头字节数，取 WHATWG MIME Sniffing 的资源头长度。 */
const SNIFF_BYTES = 1445

/** WHATWG MIME Sniffing 的二进制数据字节：文本中不会出现的控制字符。 */
function binaryByte(b: number): boolean {
  return b <= 0x08 || b === 0x0b || (b >= 0x0e && b <= 0x1a) || (b >= 0x1c && b <= 0x1f)
}

/** 声明为文本的类型：`text/*`、JSON、XML 与 JavaScript。其余类型（含未声明）按开头的字节判定。 */
function declaredText(type: string): boolean {
  return (
    type.startsWith('text/') ||
    /[/+](json|xml)$/.test(type) ||
    /^application\/(x-)?(javascript|ecmascript)$/.test(type)
  )
}

function bomCharset(body: Uint8Array): string | null {
  if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) return 'utf-8'
  if (body[0] === 0xff && body[1] === 0xfe) return 'utf-16le'
  if (body[0] === 0xfe && body[1] === 0xff) return 'utf-16be'
  return null
}

function headerCharset(contentType: string): string | null {
  return /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(contentType)?.[1] ?? null
}

/**
 * HTML 开头 1024 字节中 meta 声明的编码，覆盖 `<meta charset>` 与 `http-equiv` 两种写法。
 * 按 latin1 读取：声明本身只含 ASCII，任何 ASCII 兼容的编码在这一段中字节相同。
 */
function metaCharset(body: Uint8Array): string | null {
  const head = Buffer.from(body.subarray(0, 1024)).toString('latin1')
  return /<meta\b[^>]*?charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(head)?.[1] ?? null
}

/**
 * 按 BOM、`Content-Type` 的 charset、HTML 的 meta 声明依次确定编码并解码，都没有时按 UTF-8。
 * 声明的编码名不被支持时按 UTF-8：编码名来自对端，不能因此使请求失败。
 *
 * 不是文本时返回 null（类型未声明为文本，且开头含二进制数据字节）：按文本解码二进制只得到乱码。
 */
export function decodeResponse(body: Uint8Array, contentType: string | null): string | null {
  const declared = contentType ?? ''
  const type = (declared.split(';')[0] ?? '').trim().toLowerCase()
  const bom = bomCharset(body)
  if (bom === null && !declaredText(type) && body.subarray(0, SNIFF_BYTES).some(binaryByte)) {
    return null
  }
  const label =
    bom ?? headerCharset(declared) ?? (type.includes('html') ? metaCharset(body) : null) ?? 'utf-8'
  let decoder: TextDecoder
  try {
    decoder = new TextDecoder(label as ConstructorParameters<typeof TextDecoder>[0])
  } catch {
    decoder = new TextDecoder('utf-8')
  }
  return decoder.decode(body)
}
