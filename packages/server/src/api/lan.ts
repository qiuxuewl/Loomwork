/**
 * 远程访问（局域网直连）的管理：设置、配对码与设备清单。
 *
 * 只供本机的界面使用：两个远程监听器对 `LAN_API_PATH` 下的全部路径返回 404（`server.ts`），配置写接口不写入 `lanAccess`
 * （`config.ts` 的 `mergeConfig`）。已配对的设备不能生成配对码、吊销设备或修改远程访问的设置，也不能写入钩子、
 * 全局层 MCP 配置与安装插件（`ApiDeps.caller`）：令牌被他人取得时，对方无法借此登记新的设备，吊销该设备即撤销其令牌与连接。
 * 设备此前经会话执行的命令对本机做出的修改不随吊销撤销。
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
