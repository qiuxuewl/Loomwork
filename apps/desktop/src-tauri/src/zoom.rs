//! 主窗口的界面缩放：页面经 `window_set_zoom` 设置主窗口 WebView 的整页缩放比例（`apps/web` 的
//! `store/appearance/zoom.ts`），文字、方框、图标与间距一起变化。
//!
//! 只作用于调用方自身的 WebView，而本命令只授权给主窗口（`capabilities/default.json` 按 webview 授权）：
//! 宠物窗口与内置浏览器的子视图都无法调用，也不随之缩放。
//! WebView 自带的缩放快捷键保持关闭（主窗口不设置 `zoom_hotkeys_enabled`，Tauri 默认为 false），
//! Ctrl 加减号与 Ctrl+滚轮由页面处理后调用本命令。
//!
//! 同步命令在主线程上执行（自定义协议的请求在主线程上分派），主线程上的 `set_zoom` 直接设置缩放比例后才返回，
//! 不经事件循环排队：页面启动时等待本命令返回之后再渲染。

use tauri::Webview;

/// 缩放比例的范围，与 `@qywork/core` 的 `UI_ZOOM_RANGE` 相同，修改时两处一并修改。
pub const ZOOM_RANGE: (f64, f64) = (0.9, 2.0);

/// 校验缩放比例：只接受 `ZOOM_RANGE` 之内的有限数值，其余返回错误，不改为最近的端点。
/// 界面偏好的校验（`parseUiPreferences`）拒绝同样的值，两处结论一致。
fn checked(factor: f64) -> Result<f64, String> {
    let (min, max) = ZOOM_RANGE;
    if (min..=max).contains(&factor) {
        Ok(factor)
    } else {
        Err(format!("缩放比例必须是 {min} 到 {max} 之间的数值，收到 {factor}"))
    }
}

#[tauri::command]
pub fn window_set_zoom(webview: Webview, factor: f64) -> Result<(), String> {
    let factor = checked(factor)?;
    webview.set_zoom(factor).map_err(|e| {
        log::warn!("界面缩放未能设置：{e}");
        e.to_string()
    })
}

#[cfg(test)]
mod tests {
    use super::{checked, ZOOM_RANGE};

    #[test]
    fn factors_within_the_range_are_accepted() {
        for factor in [ZOOM_RANGE.0, 1.0, 1.15, ZOOM_RANGE.1] {
            assert_eq!(checked(factor), Ok(factor));
        }
    }

    #[test]
    fn factors_outside_the_range_or_not_finite_are_rejected() {
        for factor in [
            0.0,
            -1.0,
            0.89,
            2.01,
            5.0,
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
        ] {
            assert!(checked(factor).is_err(), "{factor} 应被拒绝");
        }
    }
}
