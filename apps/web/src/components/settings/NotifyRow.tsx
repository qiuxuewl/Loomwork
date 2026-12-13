import { Show } from 'solid-js'
import {
  notifyBlocked,
  notifyEnabled,
  notifySupported,
  setNotifyEnabled,
} from '../../lib/store/index.ts'
import { OnOff } from './OnOff.tsx'
import { Row } from './Row.tsx'

/**
 * 「任务完成时通知」开关，按设备记录（`store/notify.ts`）。
 *
 * 当前端无法显示系统通知时不显示（B5）：浏览器不支持 Web Notification，包括经局域网 http 地址打开的页面
 * （Web Notification 只在安全上下文中可用）。浏览器已拒绝通知权限时写明：开关打开也不会显示通知，
 * 界面上没有第二处说明这件事。
 */
export function NotifyRow() {
  return (
    <Show when={notifySupported()}>
      <Row label="任务完成时通知">
        <OnOff label="任务完成时通知" on={notifyEnabled()} onPick={setNotifyEnabled} />
      </Row>
      <Show when={notifyBlocked()}>
        <div class="settings-error">浏览器已阻止本站的通知</div>
      </Show>
    </Show>
  )
}
