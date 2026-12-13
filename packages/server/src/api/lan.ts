/**
 * 远程访问（局域网直连）的管理：设置、配对码与设备清单。
 *
 * 只供本机的界面使用：两个远程监听器对 `LAN_API_PATH` 下的全部路径返回 404（`server.ts`）。
 * 已配对的设备不能生成配对码或吊销设备：令牌被他人取得时，对方无法借此登记新的设备，吊销该设备即可撤销访问。
 */

import { type ApiHandler, json } from './types.ts'

export const LAN_API_PATH = '/api/lan'

export const handleLanApi: ApiHandler = async (url, req, d) => {
  const p = url.pathname

  if (p === LAN_API_PATH && req.method === 'GET') return json(d.lan.snapshot())

  if (p === LAN_API_PATH && req.method === 'PUT') {
    const problems = await d.lan.update(await req.json().catch(() => null))
    if (problems) return json({ error: 'invalid', problems }, 422)
    return json(d.lan.snapshot())
  }

  if (p === `${LAN_API_PATH}/code` && req.method === 'POST') {
    const snapshot = d.lan.issueCode()
    if (!snapshot) return json({ error: 'conflict', message: '远程访问未开启' }, 409)
    return json(snapshot)
  }

  const device = /^\/api\/lan\/devices\/([^/]+)$/.exec(p)?.[1]
  if (device && req.method === 'DELETE') {
    if (!d.lan.revoke(decodeURIComponent(device))) {
      return json({ error: 'not found', message: '设备不存在' }, 404)
    }
    return json(d.lan.snapshot())
  }

  return null
}
