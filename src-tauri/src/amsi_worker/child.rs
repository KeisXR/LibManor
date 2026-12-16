//! 起動と回収。標準入出力以外のハンドルは継承させず、Job の設定が終わるまで実行しない。
use std::io::{self, PipeReader, PipeWriter};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::System::{JobObjects::*, Threading::*};

pub(super) struct Child {
    process: OwnedHandle,
    job: Option<OwnedHandle>,
}

impl Child {
    #[cfg(test)]
    pub(super) fn observer(&self) -> OwnedHandle {
        self.process.try_clone().unwrap()
    }

    pub(super) fn finish(&mut self) {
        let process = self.process.as_raw_handle();
        // SAFETY: process は CreateProcessW から所有権を受け取った実プロセスハンドル。
        unsafe {
            if WaitForSingleObject(process, 100) != WAIT_OBJECT_0 {
                // 制約のある親 Job などで割り当てられなくても直接終了できる。
                self.job.take();
                TerminateProcess(process, 1);
                WaitForSingleObject(process, INFINITE);
            }
        }
    }
}

impl Drop for Child {
    fn drop(&mut self) {
        self.finish();
    }
}

fn attach_job(process: &OwnedHandle) -> Option<OwnedHandle> {
    // SAFETY: 無名の非継承 Job を所有する。設定・参加失敗時も OwnedHandle が閉じる。
    unsafe {
        let raw = CreateJobObjectW(null(), null());
        if raw.is_null() {
            return None;
        }
        let job = OwnedHandle::from_raw_handle(raw);
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            (&raw const info).cast(),
            size_of_val(&info) as u32,
        ) == 0
            || AssignProcessToJobObject(raw, process.as_raw_handle()) == 0
        {
            return None;
        }
        Some(job)
    }
}

pub(super) fn spawn(
    exe: &Path,
    command: &str,
    use_job: bool,
) -> Result<(Child, PipeWriter, PipeReader), ()> {
    let application: Vec<u16> = exe.as_os_str().encode_wide().chain([0]).collect();
    let mut command: Vec<u16> = command.encode_utf16().chain([0]).collect();
    let (read, input) = io::pipe().map_err(|_| ())?;
    let (output, write) = io::pipe().map_err(|_| ())?;
    let err = std::fs::File::options()
        .write(true)
        .open("NUL")
        .map_err(|_| ())?;
    let handles = [
        read.as_raw_handle(),
        write.as_raw_handle(),
        err.as_raw_handle(),
    ];
    let mut info = PROCESS_INFORMATION::default();
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of_val(&startup) as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = handles[0];
    startup.StartupInfo.hStdOutput = handles[1];
    startup.StartupInfo.hStdError = handles[2];
    // SAFETY: 属性リストのサイズは OS に照会する。リストの記憶域と継承対象は CreateProcessW が
    // 戻り DeleteProcThreadAttributeList が済むまで保持し、成功時の 2 ハンドルを各 1 回だけ所有する。
    let (process, thread) = unsafe {
        let mut size = 0;
        InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut size);
        if size == 0 {
            return Err(());
        }
        let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
        let list = storage.as_mut_ptr().cast();
        if InitializeProcThreadAttributeList(list, 1, 0, &mut size) == 0 {
            return Err(());
        }
        startup.lpAttributeList = list;
        let ok = UpdateProcThreadAttribute(
            list,
            0,
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
            handles.as_ptr().cast(),
            size_of_val(&handles),
            null_mut(),
            null(),
        ) != 0
            && handles.iter().all(|&handle| {
                SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) != 0
            })
            && CreateProcessW(
                application.as_ptr(),
                command.as_mut_ptr(),
                null(),
                null(),
                1,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_SUSPENDED,
                null(),
                null(),
                &startup.StartupInfo,
                &mut info,
            ) != 0;
        DeleteProcThreadAttributeList(list);
        drop((read, write, err));
        if !ok {
            return Err(());
        }
        (
            OwnedHandle::from_raw_handle(info.hProcess),
            OwnedHandle::from_raw_handle(info.hThread),
        )
    };
    let job = if use_job { attach_job(&process) } else { None };
    let child = Child { process, job };
    // SAFETY: CreateProcessW が作った停止中の主スレッド。再開できない場合も Child::drop が回収する。
    if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX {
        return Err(());
    }
    Ok((child, input, output))
}
