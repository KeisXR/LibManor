//! COM と AMSI はこの子の主スレッドに閉じる。AMSI を静的リンクしない。
use std::ffi::c_void;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{FreeLibrary, HMODULE};
use windows_sys::Win32::System::{Com::*, LibraryLoader::*};
use windows_sys::w;

type Context = *mut c_void;
type Initialize = unsafe extern "system" fn(*const u16, *mut Context) -> i32;
type Uninitialize = unsafe extern "system" fn(Context);
type ScanBuffer =
    unsafe extern "system" fn(Context, *const u8, u32, *const u16, *mut c_void, *mut u32) -> i32;

struct Library(HMODULE);

impl Drop for Library {
    fn drop(&mut self) {
        // SAFETY: COM の初期化成功後にのみ構築。同じスレッドで対応する解放を 1 回行う。
        unsafe {
            if !self.0.is_null() {
                FreeLibrary(self.0);
            }
            CoUninitialize();
        }
    }
}

pub(super) struct Provider {
    _library: Library,
    context: Context,
    scan: ScanBuffer,
    release: Uninitialize,
}

impl Provider {
    pub(super) fn new() -> Result<Self, ()> {
        // SAFETY: System32 の amsi.dll のみを開き、amsi.h の宣言と同じ ABI で解決する。
        // シンボルがない場合・初期化に失敗した場合も Library が解放する。
        unsafe {
            if CoInitializeEx(null(), COINIT_MULTITHREADED as u32) < 0 {
                return Err(());
            }
            let lib = Library(LoadLibraryExW(
                w!("amsi.dll"),
                null_mut(),
                LOAD_LIBRARY_SEARCH_SYSTEM32,
            ));
            if lib.0.is_null() {
                return Err(());
            }
            let init: Initialize = std::mem::transmute(
                GetProcAddress(lib.0, c"AmsiInitialize".as_ptr().cast()).ok_or(())?,
            );
            let release: Uninitialize = std::mem::transmute(
                GetProcAddress(lib.0, c"AmsiUninitialize".as_ptr().cast()).ok_or(())?,
            );
            let scan: ScanBuffer = std::mem::transmute(
                GetProcAddress(lib.0, c"AmsiScanBuffer".as_ptr().cast()).ok_or(())?,
            );
            let mut context = null_mut();
            if init(w!("VRCLibMan"), &mut context) != 0 || context.is_null() {
                return Err(());
            }
            Ok(Self {
                _library: lib,
                context,
                scan,
                release,
            })
        }
    }

    pub(super) fn scan(&self, name: &[u8], bytes: &[u8]) -> Result<u32, ()> {
        let content: Vec<u16> = name.iter().map(|&x| u16::from(x)).chain([0]).collect();
        let mut result = u32::MAX;
        // SAFETY: 検査対象は 32 MiB 以下。本文・匿名名・context は呼び出しが終わるまで有効。
        // セッションは使わず各ファイルを独立して検査する。HRESULT の失敗からは判定を作らない。
        let hr = unsafe {
            (self.scan)(
                self.context,
                bytes.as_ptr(),
                bytes.len() as u32,
                content.as_ptr(),
                null_mut(),
                &mut result,
            )
        };
        if hr == 0 { Ok(result) } else { Err(()) }
    }
}

impl Drop for Provider {
    fn drop(&mut self) {
        // SAFETY: 初期化成功時の非 null context。DLL が解放される前に一度だけ終了する。
        unsafe { (self.release)(self.context) };
    }
}
