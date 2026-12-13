/**
 * 覆盖范围：`pairing.ts`（进程令牌与设备令牌的鉴权范围）、`lan/devices.ts`（设备清单的落盘与哈希）。
 */
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodePairingUrl, encodePairingUrl } from '@qywork/core'
import { DeviceRegistry, deviceLabel, LAN_DEVICES_SCHEMA_VERSION } from './lan/devices.ts'
import { Pairing } from './pairing.ts'

const devicesFile = () => join(mkdtempSync(join(tmpdir(), 'qywork-devices-')), 'lan-devices.json')

describe('配对令牌', () => {
  test('令牌可自行校验，错误令牌被拒绝', () => {
    const p = new Pairing()
    expect(p.verify(p.token, 'process')).toEqual({ device: null })
    expect(p.verify('0'.repeat(p.token.length), 'process')).toBeNull()
    expect(p.verify('', 'process')).toBeNull()
    expect(p.verify(null, 'process')).toBeNull()
  })

  test('外部注入的令牌被原样采用：鉴权只接受这一个持有者', () => {
    const p = new Pairing({ token: 'injected-by-desktop' })
    expect(p.token).toBe('injected-by-desktop')
    expect(p.verify('injected-by-desktop', 'process')).toEqual({ device: null })
    expect(p.verify('injected-by-deskto', 'process')).toBeNull()
  })

  test('设备令牌只在设备范围内有效，进程令牌只在进程范围内有效', () => {
    const devices = new DeviceRegistry(devicesFile())
    const p = new Pairing({ devices })
    const { device, token } = devices.add('iPhone · Safari', 1000)
    expect(p.verify(token, 'device', 2000)).toEqual({ device: device.id })
    expect(p.verify(token, 'process')).toBeNull()
    expect(p.verify(p.token, 'device')).toBeNull()
    devices.remove(device.id, 3000)
    expect(p.verify(token, 'device')).toBeNull()
  })

  test('设备页面地址的入口为 `/`，令牌放在 fragment 中，不放入 query（不会被日志与 Referer 捕获）', () => {
    const p = new Pairing({ deviceName: 'testbox' })
    const url = encodePairingUrl({
      url: 'https://abc.example.com',
      token: p.token,
      deviceName: p.deviceName,
    })
    const [beforeHash] = url.split('#')
    expect(beforeHash).toBe('https://abc.example.com/')
    expect(url).toContain('#')

    const decoded = decodePairingUrl(url)
    expect(decoded?.token).toBe(p.token)
    expect(decoded?.deviceName).toBe('testbox')
  })
})

describe('设备清单', () => {
  test('文件中只有令牌的哈希；重新加载后同一令牌仍然有效，记录最近访问时刻', () => {
    const path = devicesFile()
    const first = new DeviceRegistry(path)
    const { device, token } = first.add('Android · Chrome', 1000)
    const raw = readFileSync(path, 'utf8')
    expect(raw).not.toContain(token)
    expect(JSON.parse(raw).version).toBe(LAN_DEVICES_SCHEMA_VERSION)

    const second = new DeviceRegistry(path)
    expect(second.list()).toEqual([device])
    // 距上次写入满 60 秒才写入最近访问时刻；退出前由 flush 写入。
    expect(second.verify(token, 2000)).toBe(device.id)
    expect(new DeviceRegistry(path).list()[0]?.lastSeenAt).toBeNull()
    expect(second.verify(token, 70_000)).toBe(device.id)
    expect(new DeviceRegistry(path).list()[0]?.lastSeenAt).toBe(70_000)
    second.verify(token, 80_000)
    second.flush(80_000)
    expect(new DeviceRegistry(path).list()[0]?.lastSeenAt).toBe(80_000)
  })

  test('吊销后令牌失效并写入文件；文件格式不符时按空清单处理，服务照常运行', () => {
    const path = devicesFile()
    const reg = new DeviceRegistry(path)
    const a = reg.add('Windows · Edge', 1)
    const b = reg.add('Mac · Safari', 2)
    expect(reg.remove(a.device.id, 3)).toBe(true)
    expect(reg.remove(a.device.id, 4)).toBe(false)
    expect(reg.verify(a.token, 5)).toBeNull()
    expect(new DeviceRegistry(path).list().map((d) => d.id)).toEqual([b.device.id])

    writeFileSync(path, '{"version": 999, "devices": []}')
    expect(new DeviceRegistry(path).list()).toEqual([])
    writeFileSync(path, 'not json')
    expect(new DeviceRegistry(path).list()).toEqual([])
  })

  test('设备名取自 User-Agent 中的系统与浏览器', () => {
    expect(
      deviceLabel(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('iPhone · Safari')
    expect(
      deviceLabel(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
      ),
    ).toBe('Android · Chrome')
    expect(
      deviceLabel(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0',
      ),
    ).toBe('Windows · Edge')
    expect(deviceLabel('')).toBe('未知设备')
  })
})
