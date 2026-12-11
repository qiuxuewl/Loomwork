//! 回环 WebSocket 客户端：握手、收发文本帧、应答控制帧。宿主连接共用本实现，
//! 不按平台区分。
//!
//! 只覆盖宿主连接需要的形式：明文 `ws://127.0.0.1`、文本帧、客户端掩码。
//! 不实现扩展协商、permessage-deflate、分片发送。
//!
//! 读写使用两个 `TcpStream` 句柄：读取在专用线程上阻塞，写入由每个连接的发送线程执行。
//! 发送线程关闭 socket 时读线程随之从阻塞中返回，不依赖标志位轮询。

use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const OP_CONTINUATION: u8 = 0x0;
const OP_TEXT: u8 = 0x1;
const OP_BINARY: u8 = 0x2;
const OP_CLOSE: u8 = 0x8;
const OP_PING: u8 = 0x9;
const OP_PONG: u8 = 0xA;

/// 单帧上限。宿主连接上的帧是状态快照与动作回执，远小于该值；
/// 超限即判定为协议错误并断开，不为畸形帧分配任意大的缓冲区。
const MAX_FRAME_BYTES: u64 = 8 * 1024 * 1024;

/// 发送线程写出一帧的期限。对端在本机，超过该时长仍无法写出说明对端已停止读取：发送线程关闭连接，
/// 连接按断开处理，由宿主的连接线程重连。不要去掉期限：没有期限时发送线程无限期阻塞，连接既不断开也不再发出任何帧。
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);

/// 待写出的一帧：操作码与载荷。
type Outgoing = (u8, Vec<u8>);

/// 发送端。帧放入队列后立即返回，由该连接唯一的发送线程按入队顺序写出，一帧的头部与正文之间不会插入另一帧。
///
/// 不要改为在调用线程上加锁写入：对端停止读取时写入无限期阻塞，而 WebView2 的事件回调在主线程上发送事件帧，
/// 主线程随之阻塞；`shutdown` 也会阻塞于同一把锁。
pub struct WsSender {
    /// 为 `None` 表示已关闭，此后的发送立即失败。锁只在入队与关闭时持有，不在写入期间持有。
    queue: Mutex<Option<Sender<Outgoing>>>,
}

pub struct WsClient {
    reader: BufReader<TcpStream>,
    sender: Arc<WsSender>,
}

/// 掩码源。掩码用于防范中间代理缓存，不承担机密性：机密性由宿主凭据负责。
fn next_mask(state: &mut u64) -> [u8; 4] {
    *state ^= *state << 13;
    *state ^= *state >> 7;
    *state ^= *state << 17;
    let v = state.to_le_bytes();
    [v[0], v[1], v[2], v[3]]
}

fn base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { TABLE[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[n as usize & 63] as char } else { '=' });
    }
    out
}

fn io_err(msg: impl Into<String>) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidData, msg.into())
}

impl WsSender {
    /// 在 `stream` 上启动发送线程。`mask_state` 是掩码源的当前值，`write_timeout` 是写出一帧的期限。
    fn start(stream: TcpStream, mask_state: u64, write_timeout: Duration) -> std::io::Result<Arc<Self>> {
        stream.set_write_timeout(Some(write_timeout))?;
        let (queue, frames) = channel();
        std::thread::Builder::new()
            .name("ws-writer".into())
            .spawn(move || write_frames(stream, mask_state, frames))?;
        Ok(Arc::new(Self {
            queue: Mutex::new(Some(queue)),
        }))
    }

    /// 把一条文本帧放入发送队列。不等待写出；连接已关闭时返回错误。
    pub fn send_text(&self, text: &str) -> std::io::Result<()> {
        self.send_frame(OP_TEXT, text.as_bytes())
    }

    fn send_frame(&self, opcode: u8, payload: &[u8]) -> std::io::Result<()> {
        let guard = self.queue.lock().map_err(|_| io_err("发送队列锁被污染"))?;
        match guard.as_ref() {
            Some(queue) if queue.send((opcode, payload.to_vec())).is_ok() => Ok(()),
            _ => Err(std::io::Error::new(ErrorKind::NotConnected, "连接已关闭")),
        }
    }

    /// 关闭连接：不再接受新的帧，发送线程写完已入队的帧（每帧至多 `WRITE_TIMEOUT`）后关闭 socket，
    /// 读线程随之从阻塞中返回。立即返回，不等待写出，可以在主线程调用；可重复调用。
    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.queue.lock() {
            guard.take();
        }
    }
}

/// 发送线程：按入队顺序写出各帧。队列关闭（`shutdown`）或写入失败（含超过期限）后关闭 socket；
/// 线程结束时队列的接收端随之释放，此后的发送返回错误。
fn write_frames(mut stream: TcpStream, mut mask_state: u64, frames: Receiver<Outgoing>) {
    for (opcode, payload) in frames {
        if let Err(e) = write_frame(&mut stream, &mut mask_state, opcode, &payload) {
            log::warn!("WebSocket 写入失败，关闭连接：{e}");
            break;
        }
    }
    let _ = stream.shutdown(Shutdown::Both);
}

fn write_frame(
    stream: &mut TcpStream,
    mask_state: &mut u64,
    opcode: u8,
    payload: &[u8],
) -> std::io::Result<()> {
    let mask = next_mask(mask_state);
    let mut frame = Vec::with_capacity(payload.len() + 14);
    frame.push(0x80 | opcode);
    let len = payload.len();
    if len < 126 {
        frame.push(0x80 | len as u8);
    } else if len <= u16::MAX as usize {
        frame.push(0x80 | 126);
        frame.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        frame.push(0x80 | 127);
        frame.extend_from_slice(&(len as u64).to_be_bytes());
    }
    frame.extend_from_slice(&mask);
    frame.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
    stream.write_all(&frame)?;
    stream.flush()
}

impl WsClient {
    /// 连接回环端口并完成升级。宿主凭据放在 `headers` 中，不放入 URL。
    pub fn connect(
        port: u16,
        path: &str,
        headers: &[(&str, String)],
        seed: u64,
    ) -> std::io::Result<Self> {
        let stream = TcpStream::connect(("127.0.0.1", port))?;
        stream.set_nodelay(true)?;
        let write_half = stream.try_clone()?;

        let mut mask_state = seed | 1;
        let mut nonce = [0u8; 16];
        for slot in nonce.chunks_mut(4) {
            slot.copy_from_slice(&next_mask(&mut mask_state));
        }
        let key = base64(&nonce);

        let mut request = format!(
            "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n"
        );
        for (name, value) in headers {
            request.push_str(&format!("{name}: {value}\r\n"));
        }
        request.push_str("\r\n");
        {
            let mut w = &stream;
            w.write_all(request.as_bytes())?;
            w.flush()?;
        }

        let mut reader = BufReader::new(stream);
        let mut status = String::new();
        reader.read_line(&mut status)?;
        if !status.contains(" 101") {
            return Err(io_err(format!("升级被拒绝：{}", status.trim_end())));
        }
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line)? == 0 {
                return Err(io_err("升级应答在头部结束前断开"));
            }
            if line.trim_end().is_empty() {
                break;
            }
        }

        Ok(Self {
            reader,
            sender: WsSender::start(write_half, mask_state, WRITE_TIMEOUT)?,
        })
    }

    pub fn sender(&self) -> Arc<WsSender> {
        Arc::clone(&self.sender)
    }

    /// 读取一条文本消息。`Ok(None)` 表示对端关闭。控制帧就地应答，不返回给调用方。
    pub fn read_text(&mut self) -> std::io::Result<Option<String>> {
        let mut buffer: Vec<u8> = Vec::new();
        let mut text_message = false;
        loop {
            let (fin, opcode, payload) = self.read_frame()?;
            match opcode {
                OP_CLOSE => {
                    let _ = self.sender.send_frame(OP_CLOSE, &[]);
                    return Ok(None);
                }
                OP_PING => {
                    self.sender.send_frame(OP_PONG, &payload)?;
                    continue;
                }
                OP_PONG => continue,
                OP_TEXT => {
                    buffer = payload;
                    text_message = true;
                }
                OP_BINARY => {
                    buffer = payload;
                    text_message = false;
                }
                OP_CONTINUATION => buffer.extend_from_slice(&payload),
                other => return Err(io_err(format!("未知帧类型 {other}"))),
            }
            if !fin {
                continue;
            }
            if !text_message {
                buffer.clear();
                continue;
            }
            return String::from_utf8(buffer)
                .map(Some)
                .map_err(|e| io_err(format!("文本帧不是 UTF-8：{e}")));
        }
    }

    fn read_frame(&mut self) -> std::io::Result<(bool, u8, Vec<u8>)> {
        let mut head = [0u8; 2];
        self.reader.read_exact(&mut head)?;
        let fin = head[0] & 0x80 != 0;
        let opcode = head[0] & 0x0F;
        let masked = head[1] & 0x80 != 0;
        let mut len = u64::from(head[1] & 0x7F);
        if len == 126 {
            let mut ext = [0u8; 2];
            self.reader.read_exact(&mut ext)?;
            len = u64::from(u16::from_be_bytes(ext));
        } else if len == 127 {
            let mut ext = [0u8; 8];
            self.reader.read_exact(&mut ext)?;
            len = u64::from_be_bytes(ext);
        }
        if len > MAX_FRAME_BYTES {
            return Err(io_err(format!("帧长度 {len} 超过上限")));
        }
        let mut mask = [0u8; 4];
        if masked {
            self.reader.read_exact(&mut mask)?;
        }
        let mut payload = vec![0u8; len as usize];
        self.reader.read_exact(&mut payload)?;
        if masked {
            for (i, byte) in payload.iter_mut().enumerate() {
                *byte ^= mask[i % 4];
            }
        }
        Ok((fin, opcode, payload))
    }
}

const RECONNECT_BASE_MS: u64 = 400;
const RECONNECT_MAX_MS: u64 = 15_000;

/// 宿主连接断开后的重连间隔：从 `RECONNECT_BASE_MS` 起每次翻倍，上限为 `RECONNECT_MAX_MS`；
/// 连接成功并发出首帧后重置为起始值。
///
/// 不要删除 `connected` 中的归零：不归零时间隔只增不减，sidecar 重启数次后宿主每次都要等待
/// 上限值才重连，期间对应的能力按「宿主未连接」发布。
pub struct Reconnect {
    next_ms: u64,
}

impl Reconnect {
    pub fn new() -> Self {
        Self { next_ms: RECONNECT_BASE_MS }
    }

    /// 本次连接成功：下一次断开后从起始间隔开始重连。
    pub fn connected(&mut self) {
        self.next_ms = RECONNECT_BASE_MS;
    }

    /// 本次断开后等待多久再重连。
    pub fn next_delay(&mut self) -> std::time::Duration {
        let ms = self.next_ms;
        self.next_ms = (ms * 2).min(RECONNECT_MAX_MS);
        std::time::Duration::from_millis(ms)
    }
}

#[cfg(test)]
mod tests {
    use super::{base64, Reconnect, WsSender, OP_TEXT};
    use std::io::{ErrorKind, Read};
    use std::net::{TcpListener, TcpStream};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    /// 本机的一对已连接 socket：第一个交给发送端，第二个是对端。
    fn pair() -> (TcpStream, TcpStream) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (peer, _) = listener.accept().unwrap();
        (client, peer)
    }

    /// 在对端读取一帧客户端帧，去掉掩码后返回操作码与载荷。
    fn read_frame(peer: &mut TcpStream) -> (u8, Vec<u8>) {
        let mut head = [0u8; 2];
        peer.read_exact(&mut head).unwrap();
        assert_eq!(head[1] & 0x80, 0x80, "客户端帧必须带掩码");
        let len = match head[1] & 0x7F {
            126 => {
                let mut ext = [0u8; 2];
                peer.read_exact(&mut ext).unwrap();
                u64::from(u16::from_be_bytes(ext))
            }
            127 => {
                let mut ext = [0u8; 8];
                peer.read_exact(&mut ext).unwrap();
                u64::from_be_bytes(ext)
            }
            n => u64::from(n),
        };
        let mut mask = [0u8; 4];
        peer.read_exact(&mut mask).unwrap();
        let mut payload = vec![0u8; len as usize];
        peer.read_exact(&mut payload).unwrap();
        for (i, byte) in payload.iter_mut().enumerate() {
            *byte ^= mask[i % 4];
        }
        (head[0] & 0x0F, payload)
    }

    /// 三种长度编码（7 位、16 位、64 位）的帧按发送顺序到达，载荷与原文相同。
    #[test]
    fn frames_arrive_in_order_with_each_length_encoding() {
        let (client, mut peer) = pair();
        let sender = WsSender::start(client, 7, Duration::from_secs(5)).unwrap();
        let texts = ["hello".to_owned(), "a".repeat(200), "长".repeat(30_000)];
        for text in &texts {
            sender.send_text(text).unwrap();
        }
        for text in &texts {
            assert_eq!(read_frame(&mut peer), (OP_TEXT, text.as_bytes().to_vec()));
        }
        sender.shutdown();
        assert!(sender.send_text("closed").is_err());
    }

    /// 原始失败形状：对端停止读取后，写入在调用线程上无限期阻塞（WebView2 的事件回调在主线程上发送，窗口随之失去响应），
    /// `shutdown` 也阻塞于写入持有的同一把锁。发送的数据量远超两端的 socket 缓冲区，对端不读取时写入必然阻塞。
    #[test]
    fn a_peer_that_stops_reading_blocks_neither_the_sender_nor_shutdown() {
        let (client, _peer) = pair();
        let sender = WsSender::start(client, 7, Duration::from_millis(300)).unwrap();
        let payload = "x".repeat(1024 * 1024);
        let (done, returned) = std::sync::mpsc::channel();
        let caller = Arc::clone(&sender);
        std::thread::spawn(move || {
            for _ in 0..64 {
                let _ = caller.send_text(&payload);
            }
            let _ = done.send(());
        });
        returned
            .recv_timeout(Duration::from_secs(2))
            .expect("对端停止读取时发送阻塞了调用线程");

        // 写入超过期限后发送线程关闭连接，此后的发送返回错误。
        let started = Instant::now();
        while sender.send_text("probe").is_ok() {
            assert!(started.elapsed() < Duration::from_secs(5), "写入超过期限后连接仍未关闭");
            std::thread::sleep(Duration::from_millis(20));
        }

        // 写入阻塞期间关闭：`shutdown` 立即返回，不等待写出。
        let (client, mut peer) = pair();
        let sender = WsSender::start(client, 7, Duration::from_secs(60)).unwrap();
        for _ in 0..64 {
            sender.send_text(&"y".repeat(1024 * 1024)).unwrap();
        }
        std::thread::sleep(Duration::from_millis(100));
        let started = Instant::now();
        sender.shutdown();
        assert!(started.elapsed() < Duration::from_millis(500), "写入阻塞时 shutdown 被阻塞");
        assert!(sender.send_text("closed").is_err());
        // 已入队的帧照常写出：对端恢复读取后收到全部帧，随后读取到连接结束。
        for _ in 0..64 {
            assert_eq!(read_frame(&mut peer).1.len(), 1024 * 1024);
        }
        let mut rest = [0u8; 1];
        match peer.read(&mut rest) {
            Ok(0) => {}
            Err(e) if matches!(e.kind(), ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted) => {}
            other => panic!("已入队的帧写完后连接未关闭：{other:?}"),
        }
    }

    /// 原始失败形状：连接成功一次后间隔不归零，下一次断开直接等待上限值。
    #[test]
    fn reconnect_backs_off_and_starts_over_once_connected() {
        let mut r = Reconnect::new();
        let delays: Vec<u128> = (0..8).map(|_| r.next_delay().as_millis()).collect();
        assert_eq!(delays, [400, 800, 1_600, 3_200, 6_400, 12_800, 15_000, 15_000]);
        r.connected();
        assert_eq!(r.next_delay(), Duration::from_millis(400));
        assert_eq!(r.next_delay(), Duration::from_millis(800));
    }

    #[test]
    fn base64_matches_rfc_vectors() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }
}
