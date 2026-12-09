//! 外壳以管理员身份运行时的文件拖放。
//!
//! Windows 不把完整性级别较低的进程（资源管理器）发起的拖放交给级别较高的接收方。Tauri 的拖放处理把接收方登记在
//! 外壳进程中，外壳提升运行时从资源管理器拖入文件，界面没有任何反应。WebView2 的浏览器进程不随外壳提升，以中等完整性级别
//! 运行，与资源管理器相同；因此提升时主窗口关闭 Tauri 的拖放处理（`lib.rs` 的 `build_main_window`），拖放由 WebView2
//! 交给页面的 HTML5 事件。页面无法读取文件的绝对路径：落下时以 `chrome.webview.postMessageWithAdditionalObjects`
//! 把文件交给外壳，本模块从消息附带的文件对象取得路径，经 `DROP_EVENT` 送回页面
//! （`apps/web/src/lib/store/shell.ts` 的 `installShellDrop`）。
//!
//! 未提升时 Tauri 截获拖放，页面的 HTML5 拖放事件不触发，不发出该消息。
//!
//! 三条约束：
//!
//! 1. 提升时不要保留 Tauri 的拖放处理：它关闭 WebView2 的外部拖放，并把外壳进程中的接收方登记到 WebView2 的各个窗口上，
//!    拖放的目标随之成为外壳进程，系统不投递。
//! 2. 不要改为由主窗口接收 `WM_DROPFILES`：主窗口带 `WS_EX_ACCEPTFILES` 并放行 `WM_DROPFILES`、`WM_COPYDATA` 与 `0x0049` 时，
//!    从资源管理器拖入文件，主窗口没有收到其中任何一条。
//! 3. 页面发送的消息必须是字符串：同一事件的各个处理按登记顺序调用，Tauri 先登记的处理遇到非字符串消息时返回错误，
//!    其后登记的处理（本模块）不再被调用。字符串消息同时被 Tauri 按命令调用解析，解析失败时页面控制台记录一条错误。

use serde::{Deserialize, Serialize};
use tauri::webview::PlatformWebview;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2File, ICoreWebView2WebMessageReceivedEventArgs,
    ICoreWebView2WebMessageReceivedEventArgs2,
};
use webview2_com::{take_pwstr, WebMessageReceivedEventHandler};
use windows::core::{Interface, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

/// 送回路径的事件名称，与 `apps/web/src/lib/store/shell.ts` 的 `FILE_DROP_EVENT` 一致。
const DROP_EVENT: &str = "qywork://file-drop";
/// 页面传入拖入文件时消息的 `type`，与 `shell.ts` 的 `FILE_DROP_MESSAGE` 一致。
const DROP_MESSAGE: &str = "qywork-file-drop";

/// 页面传入拖入文件时的消息，以 JSON 文本发送。落点为 CSS 像素，原样送回。
#[derive(Debug, PartialEq, Deserialize)]
struct DropMessage {
    #[serde(rename = "type")]
    kind: String,
    x: f64,
    y: f64,
}

#[derive(Clone, Serialize)]
struct Dropped {
    paths: Vec<String>,
    position: Position,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
struct Position {
    x: f64,
    y: f64,
}

/// 本进程是否以管理员身份运行（令牌已提升）。无法读取令牌时按未提升处理：保留 Tauri 的拖放处理。
pub fn elevated() -> bool {
    // SAFETY: 令牌句柄在读取后关闭；输出参数都是本函数的局部变量。
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let mut info = TOKEN_ELEVATION::default();
        let mut size = 0u32;
        let read = GetTokenInformation(
            token,
            TokenElevation,
            Some(std::ptr::from_mut(&mut info).cast()),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut size,
        );
        let _ = CloseHandle(token);
        read.is_ok() && info.TokenIsElevated != 0
    }
}

/// 在 `window` 的 WebView 上登记接收页面所交文件的处理。失败只写日志：拖放不可用不应阻止启动。
pub fn attach(window: &WebviewWindow) {
    let app = window.app_handle().clone();
    let scheduled = window.with_webview(move |platform| {
        if let Err(e) = register(&platform, app) {
            log::warn!("文件拖放：{e}");
        }
    });
    if let Err(e) = scheduled {
        log::warn!("文件拖放：无法访问主窗口的 WebView：{e}");
    }
}

/// 注册 `WebMessageReceived`。在主线程上执行。
fn register(platform: &PlatformWebview, app: AppHandle) -> Result<(), String> {
    let mut token = 0i64;
    // SAFETY: `with_webview` 的闭包在主线程上执行，控制器在调用期间有效。
    unsafe {
        platform
            .controller()
            .CoreWebView2()
            .map_err(|e| format!("无法取得 CoreWebView2：{e}"))?
            .add_WebMessageReceived(
                &WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()) };
                    match dropped(&args) {
                        Ok(Some(dropped)) => {
                            log::info!(
                                "文件拖放：{} 个，落点 {},{}",
                                dropped.paths.len(),
                                dropped.position.x,
                                dropped.position.y
                            );
                            if let Err(e) = app.emit(DROP_EVENT, dropped) {
                                log::warn!("文件拖放未能交给界面：{e}");
                            }
                        }
                        Ok(None) => {}
                        Err(e) => log::warn!("文件拖放：{e}"),
                    }
                    Ok(())
                })),
                &mut token,
            )
            .map_err(|e| format!("注册网页消息事件失败：{e}"))
    }
}

/// 消息是页面传入的拖入文件时，取出各文件的路径与落点；其他消息返回 `Ok(None)`。
/// 无法取得路径的对象跳过并写日志：文件以外的对象没有 `ICoreWebView2File` 接口。
fn dropped(args: &ICoreWebView2WebMessageReceivedEventArgs) -> Result<Option<Dropped>, String> {
    // SAFETY: 各接口在本次事件期间有效；`take_pwstr` 释放系统分配的字符串。
    unsafe {
        let mut raw = PWSTR::null();
        if args.TryGetWebMessageAsString(&mut raw).is_err() {
            return Ok(None);
        }
        let Some(message) = parse(&take_pwstr(raw)) else {
            return Ok(None);
        };
        let objects = args
            .cast::<ICoreWebView2WebMessageReceivedEventArgs2>()
            .and_then(|args| args.AdditionalObjects())
            .map_err(|e| format!("无法读取消息附带的文件：{e}"))?;
        let mut count = 0u32;
        objects
            .Count(&mut count)
            .map_err(|e| format!("无法读取消息附带的文件数：{e}"))?;
        let mut paths = Vec::with_capacity(count as usize);
        for index in 0..count {
            let path = objects.GetValueAtIndex(index).and_then(|object| {
                let file = object.cast::<ICoreWebView2File>()?;
                let mut path = PWSTR::null();
                file.Path(&mut path)?;
                Ok(take_pwstr(path))
            });
            match path {
                Ok(path) => paths.push(path),
                Err(e) => log::warn!("文件拖放：第 {} 个对象无法取得路径：{e}", index + 1),
            }
        }
        Ok(Some(Dropped {
            paths,
            position: Position {
                x: message.x,
                y: message.y,
            },
        }))
    }
}

/// 解析页面的消息。`type` 不符或格式不符时返回 `None`：同一事件也收到 Tauri 的命令调用等其他消息。
fn parse(json: &str) -> Option<DropMessage> {
    serde_json::from_str::<DropMessage>(json)
        .ok()
        .filter(|message| message.kind == DROP_MESSAGE)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 只接受类型相符的拖放消息() {
        assert_eq!(
            parse(r#"{"type":"qywork-file-drop","x":10,"y":600.5}"#),
            Some(DropMessage {
                kind: DROP_MESSAGE.to_owned(),
                x: 10.0,
                y: 600.5
            })
        );
        // Tauri 的命令调用经同一事件到达。
        assert_eq!(parse(r#"{"cmd":"x","callback":1,"error":2,"payload":{}}"#), None);
        assert_eq!(parse("qywork-file-drop"), None);
        assert_eq!(parse(r#"{"type":"other","x":1,"y":2}"#), None);
        assert_eq!(parse(r#"{"type":"qywork-file-drop"}"#), None);
    }
}
