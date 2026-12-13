//! 系统通知：页面在窗口不在前台时请求显示一条通知（`apps/web` 的 `store/notify.ts`），由通知插件在 Rust 侧显示。
//!
//! 插件不注入页面脚本（`WithoutScript`），页面也不获得插件命令的授权，只能调用本命令，理由同 lib.rs 中的
//! 其他插件：插件的脚本会改写每个 WebView 的 `window.Notification`，包括内置浏览器打开的外部网页。
//!
//! 桌面端插件只提供显示，不提供点击回调：点击通知后的行为由操作系统决定，页面无法得知点击了哪一条。

use tauri::AppHandle;
use tauri_plugin_notification::NotificationExt;

#[tauri::command]
pub fn system_notify(app: AppHandle, title: String, body: String) -> Result<(), String> {
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| {
            log::warn!("系统通知未能显示：{e}");
            e.to_string()
        })
}
