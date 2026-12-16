//! 操作ごとの AMSI 検査。親子の権限は同じで、クラッシュと応答停止だけを分離する。
//! コマンドラインには固定のモードしか渡さない。匿名名・本文・判定値は専用のパイプだけを流す。
use std::io::{self, Read, Write};
use std::os::windows::io::AsRawHandle;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{HANDLE_FLAG_INHERIT, SetHandleInformation};
use windows_sys::Win32::System::IO::CancelSynchronousIo;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, TerminateProcess};

mod child;
mod provider;
#[cfg(test)]
mod tests;

const FILE_LIMIT: usize = 32 << 20;
const FILE_TIME: Duration = Duration::from_secs(15);
const OPERATION_TIME: Duration = Duration::from_secs(150);
const POLL: Duration = Duration::from_millis(20);
const COMMAND: &str = "VRCLibMan.exe --amsi-scan";

fn anonymous(name: &[u8]) -> bool {
    (11..=26).contains(&name.len())
        && name.starts_with(b"item_")
        && name[5..9].iter().all(u8::is_ascii_digit)
        && name[9] == b'.'
        && name[10..].iter().all(u8::is_ascii_alphanumeric)
}

// 要求 = "AV01" + 名前長 u8 + 本文長 u32 LE + ASCII 名 + 本文、応答 = "AV01" + AMSI_RESULT u32 LE。
// 失敗時は結果を書かずに終了する。読みかけの応答やエラーを「検出なし」として扱わない。
fn serve(
    mut input: impl Read,
    mut output: impl Write,
    mut scan: impl FnMut(&[u8], &[u8]) -> Result<u32, ()>,
) -> Result<(), ()> {
    let mut remaining = 256 << 20;
    for _ in 0..2_000 {
        let mut header = [0; 9];
        input.read_exact(&mut header).map_err(|_| ())?;
        let size = u32::from_le_bytes(header[5..].try_into().unwrap()) as usize;
        if &header[..4] != b"AV01" || size == 0 || size > FILE_LIMIT || size > remaining {
            return Err(());
        }
        let mut name = vec![0; header[4] as usize];
        input.read_exact(&mut name).map_err(|_| ())?;
        if !anonymous(&name) {
            return Err(());
        }
        let mut bytes = vec![0; size];
        input.read_exact(&mut bytes).map_err(|_| ())?;
        remaining -= size;
        let result = scan(&name, &bytes)?;
        output.write_all(b"AV01").map_err(|_| ())?;
        output.write_all(&result.to_le_bytes()).map_err(|_| ())?;
        output.flush().map_err(|_| ())?;
    }
    Ok(())
}

/// 子プロセス専用。Tauri・受信口・設定・データベースに触れない。
pub fn run() {
    for handle in [io::stdin().as_raw_handle(), io::stdout().as_raw_handle()] {
        // プロバイダーがさらにプロセスを起動してもパイプを引き継がせない。
        if unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) } == 0 {
            return;
        }
    }
    // 外側の Job の制約で参加できず、親も異常終了したときの最終期限。
    if thread::Builder::new()
        .spawn(|| {
            thread::sleep(OPERATION_TIME);
            unsafe { TerminateProcess(GetCurrentProcess(), 1) };
        })
        .is_err()
    {
        return;
    }
    let mut provider = None;
    let _ = serve(io::stdin().lock(), io::stdout().lock(), |name, bytes| {
        if provider.is_none() {
            provider = Some(provider::Provider::new()?);
        }
        provider.as_ref().ok_or(())?.scan(name, bytes)
    });
}

struct Request {
    name: String,
    bytes: Vec<u8>,
}

fn exchange(input: &mut impl Write, output: &mut impl Read, frame: &Request) -> io::Result<u32> {
    input.write_all(b"AV01")?;
    input.write_all(&[frame.name.len() as u8])?;
    input.write_all(&(frame.bytes.len() as u32).to_le_bytes())?;
    input.write_all(frame.name.as_bytes())?;
    input.write_all(&frame.bytes)?;
    input.flush()?;
    let mut answer = [0; 8];
    output.read_exact(&mut answer)?;
    if &answer[..4] != b"AV01" {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(u32::from_le_bytes(answer[4..].try_into().unwrap()))
}

struct Process {
    child: child::Child,
    send: Option<mpsc::Sender<Request>>,
    receive: mpsc::Receiver<u32>,
    io: Option<thread::JoinHandle<()>>,
}

impl Process {
    fn spawn(exe: &std::path::Path, command: &str, use_job: bool) -> Result<Self, ()> {
        let (child, mut input, mut output) = child::spawn(exe, command, use_job)?;
        // 親の書き込みが詰まった場合も、呼び出し元は期限と中止を監視できる。
        let (send, requests) = mpsc::channel::<Request>();
        let (replies, receive) = mpsc::channel();
        let io = thread::Builder::new()
            .name("amsi-io".into())
            .spawn(move || {
                for frame in requests {
                    let Ok(raw) = exchange(&mut input, &mut output, &frame) else {
                        break;
                    };
                    if replies.send(raw).is_err() {
                        break;
                    }
                }
            })
            .map_err(|_| ())?;
        Ok(Self {
            child,
            send: Some(send),
            receive,
            io: Some(io),
        })
    }

    fn request(
        &self,
        name: &str,
        bytes: &[u8],
        deadline: Instant,
        stop: &dyn Fn() -> bool,
    ) -> Result<u32, ()> {
        let frame = Request {
            name: name.to_owned(),
            bytes: bytes.to_vec(),
        };
        // 子の起動中や本文のコピー中に中止した場合は、検査製品へ渡さない。
        if stop() || Instant::now() >= deadline {
            return Err(());
        }
        self.send.as_ref().ok_or(())?.send(frame).map_err(|_| ())?;
        loop {
            if stop() {
                return Err(());
            }
            let left = deadline.checked_duration_since(Instant::now()).ok_or(())?;
            match self.receive.recv_timeout(left.min(POLL)) {
                Ok(raw) if !stop() && Instant::now() < deadline => return Ok(raw),
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                _ => return Err(()),
            }
        }
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        // 正常時は入力を閉じて子に AMSI と COM を片付けさせる。応答停止時は親が終了・回収する。
        self.send.take();
        self.child.finish();
        if let Some(io) = self.io.take() {
            while !io.is_finished() {
                unsafe { CancelSynchronousIo(io.as_raw_handle()) };
                thread::sleep(Duration::from_millis(2));
            }
            let _ = io.join();
        }
    }
}

pub(crate) struct Worker {
    deadline: Instant,
    process: Option<Process>,
}

impl Default for Worker {
    fn default() -> Self {
        Self {
            deadline: Instant::now() + OPERATION_TIME,
            process: None,
        }
    }
}

impl crate::av::AvScanner for Worker {
    fn scan(&mut self, name: &str, bytes: &[u8], stop: &dyn Fn() -> bool) -> Result<u32, ()> {
        let start = Instant::now();
        if stop()
            || start >= self.deadline
            || bytes.is_empty()
            || bytes.len() > FILE_LIMIT
            || !anonymous(name.as_bytes())
        {
            self.process.take();
            return Err(());
        }
        let deadline = self.deadline.min(start + FILE_TIME);
        if self.process.is_none() {
            self.process = Some(Process::spawn(
                &std::env::current_exe().map_err(|_| ())?,
                COMMAND,
                true,
            )?);
        }
        let result = self
            .process
            .as_ref()
            .ok_or(())?
            .request(name, bytes, deadline, stop);
        if result.is_err() {
            self.process.take();
        }
        result
    }
}
