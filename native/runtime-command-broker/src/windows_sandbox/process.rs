// SPDX-License-Identifier: MPL-2.0

#![cfg(windows)]

use std::collections::BTreeMap;
use std::ffi::c_void;
use std::mem::{size_of, zeroed};
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, LocalFree, SetHandleInformation, ERROR_SUCCESS, HANDLE,
    HANDLE_FLAG_INHERIT, HLOCAL, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Security::Authorization::{
    SetEntriesInAclW, SetSecurityInfo, EXPLICIT_ACCESS_W, GRANT_ACCESS, SE_WINDOW_OBJECT,
    TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
};
use windows_sys::Win32::Security::{IsTokenRestricted, DACL_SECURITY_INFORMATION, TOKEN_QUERY};
use windows_sys::Win32::System::JobObjects::{
    CreateJobObjectW, IsProcessInJob, JobObjectBasicAccountingInformation,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::StationsAndDesktops::{
    CloseDesktop, CreateDesktopW, GetThreadDesktop, GetUserObjectInformationW, DESKTOP_CREATEMENU,
    DESKTOP_CREATEWINDOW, DESKTOP_DELETE, DESKTOP_ENUMERATE, DESKTOP_HOOKCONTROL,
    DESKTOP_JOURNALPLAYBACK, DESKTOP_JOURNALRECORD, DESKTOP_READOBJECTS, DESKTOP_READ_CONTROL,
    DESKTOP_SWITCHDESKTOP, DESKTOP_WRITEOBJECTS, DESKTOP_WRITE_DAC, DESKTOP_WRITE_OWNER, UOI_NAME,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessAsUserW, DeleteProcThreadAttributeList, GetThreadId,
    InitializeProcThreadAttributeList, OpenProcessToken, UpdateProcThreadAttribute,
    CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT,
    LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    PROC_THREAD_ATTRIBUTE_JOB_LIST, STARTF_USESTDHANDLES, STARTUPINFOEXW,
};

use super::authorization::LaunchAuthorizationDeadline;
use super::conpty::{ConptyInstance, TerminalSize};
use super::contract::RunnerFailureStage;

#[path = "process_token.rs"]
mod token;

pub use token::{
    create_current_user_restricted_primary_token, create_restricted_primary_token,
    current_process_user_sid, inspect_current_user_restricted_process_token,
    inspect_restricted_process_token, token_user_sid_string, RestrictedPrimaryToken,
    RestrictedTokenEvidence, RESTRICTED_TOKEN_FLAGS,
};
use token::{
    create_restricted_primary_token_with_mode, sid_strings_equal, token_logon_sid_bytes,
    RestrictingIdentityMode,
};

/// Restricted commands begin contained by a kill-on-close Job while allowing
/// Codex-compatible descendant preservation after a normal root-process exit.
pub const SANDBOX_JOB_LIMIT_FLAGS: u32 =
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
pub const SANDBOX_PRESERVED_JOB_LIMIT_FLAGS: u32 = JOB_OBJECT_LIMIT_BREAKAWAY_OK;

const DESKTOP_ALL_ACCESS: u32 = DESKTOP_READOBJECTS
    | DESKTOP_CREATEWINDOW
    | DESKTOP_CREATEMENU
    | DESKTOP_HOOKCONTROL
    | DESKTOP_JOURNALRECORD
    | DESKTOP_JOURNALPLAYBACK
    | DESKTOP_ENUMERATE
    | DESKTOP_WRITEOBJECTS
    | DESKTOP_SWITCHDESKTOP
    | DESKTOP_DELETE
    | DESKTOP_READ_CONTROL
    | DESKTOP_WRITE_DAC
    | DESKTOP_WRITE_OWNER;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailedTargetSpawnState {
    NotStarted,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeSandboxError {
    pub reason_code: &'static str,
    pub windows_error_code: Option<u32>,
    pub runner_stage: Option<RunnerFailureStage>,
    pub target_process_spawn_state: FailedTargetSpawnState,
    /// Bounded, allowlisted setup/readiness codes from the helper that ran for
    /// this launch attempt. Human-readable helper text is deliberately never
    /// carried across the native broker boundary.
    pub setup_issue_codes: Vec<&'static str>,
}

impl NativeSandboxError {
    pub(crate) fn last(reason_code: &'static str) -> Self {
        Self {
            reason_code,
            windows_error_code: Some(unsafe { GetLastError() }),
            runner_stage: None,
            target_process_spawn_state: FailedTargetSpawnState::NotStarted,
            setup_issue_codes: Vec::new(),
        }
    }

    pub(crate) fn code(reason_code: &'static str, windows_error_code: u32) -> Self {
        Self {
            reason_code,
            windows_error_code: Some(windows_error_code),
            runner_stage: None,
            target_process_spawn_state: FailedTargetSpawnState::NotStarted,
            setup_issue_codes: Vec::new(),
        }
    }

    pub(crate) fn plain(reason_code: &'static str) -> Self {
        Self {
            reason_code,
            windows_error_code: None,
            runner_stage: None,
            target_process_spawn_state: FailedTargetSpawnState::NotStarted,
            setup_issue_codes: Vec::new(),
        }
    }

    pub(crate) fn setup(reason_code: &'static str, setup_issue_codes: Vec<&'static str>) -> Self {
        Self {
            reason_code,
            windows_error_code: None,
            runner_stage: None,
            target_process_spawn_state: FailedTargetSpawnState::NotStarted,
            setup_issue_codes,
        }
    }

    pub(crate) fn runner(
        reason_code: &'static str,
        windows_error_code: Option<u32>,
        runner_stage: RunnerFailureStage,
    ) -> Self {
        Self {
            reason_code,
            windows_error_code,
            runner_stage: Some(runner_stage),
            target_process_spawn_state: FailedTargetSpawnState::NotStarted,
            setup_issue_codes: Vec::new(),
        }
    }

    pub(crate) fn with_unknown_target_spawn_state(mut self) -> Self {
        self.target_process_spawn_state = FailedTargetSpawnState::Unknown;
        self
    }
}

pub struct OwnedHandle(HANDLE);

impl OwnedHandle {
    pub fn new(handle: HANDLE, reason_code: &'static str) -> Result<Self, NativeSandboxError> {
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return Err(NativeSandboxError::last(reason_code));
        }
        Ok(Self(handle))
    }

    pub fn raw(&self) -> HANDLE {
        self.0
    }

    pub fn into_raw(self) -> HANDLE {
        let handle = self.0;
        std::mem::forget(self);
        handle
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

struct PrivateDesktop {
    handle: *mut c_void,
    name: String,
}

impl PrivateDesktop {
    fn create(logon_sid: &mut [u8]) -> Result<Self, NativeSandboxError> {
        let name = format!("HBSSandboxDesktop-{}", random_hex_128()?);
        let name_wide = to_wide(&name);
        let handle = unsafe {
            CreateDesktopW(
                name_wide.as_ptr(),
                null(),
                null_mut(),
                0,
                DESKTOP_ALL_ACCESS,
                null_mut(),
            )
        };
        if handle.is_null() {
            return Err(NativeSandboxError::last(
                "runtime_sandbox_private_desktop_create_failed",
            ));
        }
        if let Err(error) = grant_desktop_access(handle, logon_sid) {
            unsafe {
                CloseDesktop(handle);
            }
            return Err(error);
        }
        Ok(Self { handle, name })
    }
}

impl Drop for PrivateDesktop {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                CloseDesktop(self.handle);
            }
        }
    }
}

/// Desktop selected for the restricted child. This mirrors Codex's
/// `LaunchDesktop`: private mode retains the created desktop for the child's
/// lifetime, while compatibility mode explicitly targets Winsta0\Default.
pub struct LaunchDesktop {
    _private_desktop: Option<PrivateDesktop>,
    startup_name: Vec<u16>,
    private_desktop_name: Option<String>,
}

impl LaunchDesktop {
    fn prepare(use_private_desktop: bool, token: HANDLE) -> Result<Self, NativeSandboxError> {
        if use_private_desktop {
            let mut logon_sid = token_logon_sid_bytes(token)?;
            let private_desktop = PrivateDesktop::create(&mut logon_sid)?;
            let name = private_desktop.name.clone();
            Ok(Self {
                _private_desktop: Some(private_desktop),
                startup_name: to_wide(&format!("Winsta0\\{name}")),
                private_desktop_name: Some(name),
            })
        } else {
            Ok(Self {
                _private_desktop: None,
                startup_name: to_wide("Winsta0\\Default"),
                private_desktop_name: None,
            })
        }
    }

    fn startup_name_ptr(&self) -> *mut u16 {
        self.startup_name.as_ptr() as *mut u16
    }

    pub fn private_desktop_used(&self) -> bool {
        self.private_desktop_name.is_some()
    }

    pub fn private_desktop_name(&self) -> Option<&str> {
        self.private_desktop_name.as_deref()
    }
}

pub struct SpawnedRestrictedProcess {
    pub job: OwnedHandle,
    pub process: OwnedHandle,
    pub thread: OwnedHandle,
    pub desktop: LaunchDesktop,
    pub process_id: u32,
    pub token_evidence: RestrictedTokenEvidence,
    pub conpty: Option<ConptyInstance>,
}

struct ProcThreadAttributeList {
    buffer: Vec<u8>,
    handles: Vec<HANDLE>,
    jobs: Vec<HANDLE>,
}

const PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE: usize = 0x0002_0016;

#[derive(Clone, Copy)]
enum RestrictedProcessStdio {
    Pipes {
        stdin: HANDLE,
        stdout: HANDLE,
        stderr: HANDLE,
    },
    Conpty(TerminalSize),
}

impl ProcThreadAttributeList {
    fn new(attribute_count: u32) -> Result<Self, NativeSandboxError> {
        let mut size = 0_usize;
        unsafe {
            InitializeProcThreadAttributeList(null_mut(), attribute_count, 0, &mut size);
        }
        if size == 0 {
            return Err(NativeSandboxError::last(
                "runtime_sandbox_attribute_list_failed",
            ));
        }
        let mut buffer = vec![0_u8; size];
        if unsafe {
            InitializeProcThreadAttributeList(
                buffer.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST,
                attribute_count,
                0,
                &mut size,
            )
        } == 0
        {
            return Err(NativeSandboxError::last(
                "runtime_sandbox_attribute_list_failed",
            ));
        }
        Ok(Self {
            buffer,
            handles: Vec::new(),
            jobs: Vec::new(),
        })
    }

    fn as_mut_ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.buffer.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST
    }

    fn set_handles(&mut self, handles: Vec<HANDLE>) -> Result<(), NativeSandboxError> {
        self.handles = handles;
        let list = self.as_mut_ptr();
        if unsafe {
            UpdateProcThreadAttribute(
                list,
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                self.handles.as_mut_ptr().cast(),
                size_of::<HANDLE>() * self.handles.len(),
                null_mut(),
                null_mut(),
            )
        } == 0
        {
            return Err(NativeSandboxError::last(
                "runtime_sandbox_handle_list_failed",
            ));
        }
        Ok(())
    }

    fn set_job(&mut self, job: HANDLE) -> Result<(), NativeSandboxError> {
        self.jobs = vec![job];
        let list = self.as_mut_ptr();
        if unsafe {
            UpdateProcThreadAttribute(
                list,
                0,
                PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
                self.jobs.as_mut_ptr().cast(),
                size_of::<HANDLE>(),
                null_mut(),
                null_mut(),
            )
        } == 0
        {
            return Err(NativeSandboxError::last("runtime_sandbox_job_list_failed"));
        }
        Ok(())
    }

    fn set_pseudoconsole(&mut self, pseudoconsole: isize) -> Result<(), NativeSandboxError> {
        let list = self.as_mut_ptr();
        if unsafe {
            UpdateProcThreadAttribute(
                list,
                0,
                PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                pseudoconsole as *mut c_void,
                size_of::<HANDLE>(),
                null_mut(),
                null_mut(),
            )
        } == 0
        {
            return Err(NativeSandboxError::last(
                "runtime_command_conpty_attribute_failed",
            ));
        }
        Ok(())
    }
}

impl Drop for ProcThreadAttributeList {
    fn drop(&mut self) {
        unsafe {
            DeleteProcThreadAttributeList(self.as_mut_ptr());
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub fn spawn_restricted_process_suspended(
    expected_user_sid: &str,
    filesystem_capability_sid_strings: &[String],
    additional_restricting_sid_strings: &[String],
    executable_path: &str,
    argv: &[String],
    cwd: &str,
    env: &BTreeMap<String, String>,
    stdin_handle: HANDLE,
    stdout_handle: HANDLE,
    stderr_handle: HANDLE,
    use_private_desktop: bool,
    authorization_deadline: Option<LaunchAuthorizationDeadline>,
) -> Result<SpawnedRestrictedProcess, NativeSandboxError> {
    spawn_restricted_process_suspended_with_mode(
        expected_user_sid,
        filesystem_capability_sid_strings,
        additional_restricting_sid_strings,
        executable_path,
        argv,
        cwd,
        env,
        RestrictedProcessStdio::Pipes {
            stdin: stdin_handle,
            stdout: stdout_handle,
            stderr: stderr_handle,
        },
        use_private_desktop,
        RestrictingIdentityMode::DedicatedAccountMarker,
        authorization_deadline,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn spawn_restricted_conpty_process_suspended(
    expected_user_sid: &str,
    filesystem_capability_sid_strings: &[String],
    additional_restricting_sid_strings: &[String],
    executable_path: &str,
    argv: &[String],
    cwd: &str,
    env: &BTreeMap<String, String>,
    terminal_size: TerminalSize,
    use_private_desktop: bool,
    authorization_deadline: Option<LaunchAuthorizationDeadline>,
) -> Result<SpawnedRestrictedProcess, NativeSandboxError> {
    spawn_restricted_process_suspended_with_mode(
        expected_user_sid,
        filesystem_capability_sid_strings,
        additional_restricting_sid_strings,
        executable_path,
        argv,
        cwd,
        env,
        RestrictedProcessStdio::Conpty(terminal_size),
        use_private_desktop,
        RestrictingIdentityMode::DedicatedAccountMarker,
        authorization_deadline,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn spawn_current_user_restricted_process_suspended(
    expected_user_sid: &str,
    capability_sid_strings: &[String],
    executable_path: &str,
    argv: &[String],
    cwd: &str,
    env: &BTreeMap<String, String>,
    stdin_handle: HANDLE,
    stdout_handle: HANDLE,
    stderr_handle: HANDLE,
    use_private_desktop: bool,
    authorization_deadline: Option<LaunchAuthorizationDeadline>,
) -> Result<SpawnedRestrictedProcess, NativeSandboxError> {
    spawn_restricted_process_suspended_with_mode(
        expected_user_sid,
        capability_sid_strings,
        &[],
        executable_path,
        argv,
        cwd,
        env,
        RestrictedProcessStdio::Pipes {
            stdin: stdin_handle,
            stdout: stdout_handle,
            stderr: stderr_handle,
        },
        use_private_desktop,
        RestrictingIdentityMode::CurrentUser,
        authorization_deadline,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn spawn_current_user_restricted_conpty_process_suspended(
    expected_user_sid: &str,
    capability_sid_strings: &[String],
    executable_path: &str,
    argv: &[String],
    cwd: &str,
    env: &BTreeMap<String, String>,
    terminal_size: TerminalSize,
    use_private_desktop: bool,
    authorization_deadline: Option<LaunchAuthorizationDeadline>,
) -> Result<SpawnedRestrictedProcess, NativeSandboxError> {
    spawn_restricted_process_suspended_with_mode(
        expected_user_sid,
        capability_sid_strings,
        &[],
        executable_path,
        argv,
        cwd,
        env,
        RestrictedProcessStdio::Conpty(terminal_size),
        use_private_desktop,
        RestrictingIdentityMode::CurrentUser,
        authorization_deadline,
    )
}

#[allow(clippy::too_many_arguments)]
fn spawn_restricted_process_suspended_with_mode(
    expected_user_sid: &str,
    filesystem_capability_sid_strings: &[String],
    additional_restricting_sid_strings: &[String],
    executable_path: &str,
    argv: &[String],
    cwd: &str,
    env: &BTreeMap<String, String>,
    stdio: RestrictedProcessStdio,
    use_private_desktop: bool,
    identity_mode: RestrictingIdentityMode,
    authorization_deadline: Option<LaunchAuthorizationDeadline>,
) -> Result<SpawnedRestrictedProcess, NativeSandboxError> {
    let token = create_restricted_primary_token_with_mode(
        expected_user_sid,
        filesystem_capability_sid_strings,
        additional_restricting_sid_strings,
        identity_mode,
    )?;
    let desktop = LaunchDesktop::prepare(use_private_desktop, token.raw())?;
    let job = create_sandbox_job()?;

    let mut conpty = match stdio {
        RestrictedProcessStdio::Pipes { .. } => None,
        RestrictedProcessStdio::Conpty(size) => Some(ConptyInstance::create(size)?),
    };
    let mut attributes = ProcThreadAttributeList::new(2)?;
    if let RestrictedProcessStdio::Pipes {
        stdin,
        stdout,
        stderr,
    } = stdio
    {
        for handle in [stdin, stdout, stderr] {
            if handle.is_null()
                || handle == INVALID_HANDLE_VALUE
                || unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) }
                    == 0
            {
                return Err(NativeSandboxError::last(
                    "runtime_sandbox_stdio_inheritance_failed",
                ));
            }
        }
        let mut inherited = vec![stdin, stdout];
        if stderr != stdout {
            inherited.push(stderr);
        }
        attributes.set_handles(inherited)?;
    } else {
        attributes.set_pseudoconsole(
            conpty
                .as_ref()
                .ok_or_else(|| NativeSandboxError::plain("runtime_command_conpty_unavailable"))?
                .raw_handle(),
        )?;
    }
    attributes.set_job(job.raw())?;

    let application = to_wide(executable_path);
    let command_line = build_windows_command_line(executable_path, argv);
    let mut command_line = to_wide(&command_line);
    if command_line.len() > 32_767 {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_command_line_too_long",
        ));
    }
    let cwd = to_wide(cwd);
    let environment = environment_block(env)?;
    let mut startup: STARTUPINFOEXW = unsafe { zeroed() };
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    match stdio {
        RestrictedProcessStdio::Pipes {
            stdin,
            stdout,
            stderr,
        } => {
            startup.StartupInfo.hStdInput = stdin;
            startup.StartupInfo.hStdOutput = stdout;
            startup.StartupInfo.hStdError = stderr;
        }
        RestrictedProcessStdio::Conpty(_) => {
            startup.StartupInfo.hStdInput = INVALID_HANDLE_VALUE;
            startup.StartupInfo.hStdOutput = INVALID_HANDLE_VALUE;
            startup.StartupInfo.hStdError = INVALID_HANDLE_VALUE;
        }
    }
    startup.StartupInfo.lpDesktop = desktop.startup_name_ptr();
    startup.lpAttributeList = attributes.as_mut_ptr();
    let mut process_info: PROCESS_INFORMATION = unsafe { zeroed() };
    ensure_launch_authorization_current(authorization_deadline)?;
    if unsafe {
        CreateProcessAsUserW(
            token.raw(),
            application.as_ptr(),
            command_line.as_mut_ptr(),
            null(),
            null(),
            matches!(stdio, RestrictedProcessStdio::Pipes { .. }) as i32,
            CREATE_SUSPENDED
                | if matches!(stdio, RestrictedProcessStdio::Pipes { .. }) {
                    CREATE_NO_WINDOW
                } else {
                    0
                }
                | CREATE_UNICODE_ENVIRONMENT
                | EXTENDED_STARTUPINFO_PRESENT,
            environment.as_ptr().cast(),
            cwd.as_ptr(),
            &startup.StartupInfo,
            &mut process_info,
        )
    } == 0
    {
        return Err(NativeSandboxError::last(
            "runtime_sandbox_target_spawn_failed",
        ));
    }
    let process = OwnedHandle::new(process_info.hProcess, "runtime_sandbox_target_spawn_failed")?;
    let thread = OwnedHandle::new(process_info.hThread, "runtime_sandbox_target_spawn_failed")?;
    if !process_is_in_job(process.raw(), job.raw()) || job_active_process_count(job.raw())? != 1 {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_job_membership_unconfirmed",
        ));
    }
    let mut child_token = null_mut();
    if unsafe { OpenProcessToken(process.raw(), TOKEN_QUERY, &mut child_token) } == 0 {
        return Err(NativeSandboxError::last(
            "runtime_sandbox_target_token_unconfirmed",
        ));
    }
    let child_token = OwnedHandle::new(child_token, "runtime_sandbox_target_token_unconfirmed")?;
    if unsafe { IsTokenRestricted(child_token.raw()) } == 0
        || !sid_strings_equal(
            &token_user_sid_string(child_token.raw())?,
            expected_user_sid,
        )
    {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_target_token_unconfirmed",
        ));
    }

    Ok(SpawnedRestrictedProcess {
        job,
        process,
        thread,
        desktop,
        process_id: process_info.dwProcessId,
        token_evidence: token.evidence.clone(),
        conpty: conpty.take(),
    })
}

pub fn ensure_launch_authorization_current(
    authorization_deadline: Option<LaunchAuthorizationDeadline>,
) -> Result<(), NativeSandboxError> {
    authorization_deadline
        .map(LaunchAuthorizationDeadline::ensure_current)
        .transpose()
        .map(|_| ())
        .map_err(NativeSandboxError::plain)
}

fn create_sandbox_job() -> Result<OwnedHandle, NativeSandboxError> {
    let job = OwnedHandle::new(
        unsafe { CreateJobObjectW(null(), null()) },
        "runtime_sandbox_job_create_failed",
    )?;
    set_job_limit_flags(
        job.raw(),
        SANDBOX_JOB_LIMIT_FLAGS,
        "runtime_sandbox_job_config_failed",
    )?;
    Ok(job)
}

fn set_job_limit_flags(
    job: HANDLE,
    flags: u32,
    reason_code: &'static str,
) -> Result<(), NativeSandboxError> {
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    limits.BasicLimitInformation.LimitFlags = flags;
    if unsafe {
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const c_void,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    } == 0
    {
        return Err(NativeSandboxError::last(reason_code));
    }
    Ok(())
}

fn process_is_in_job(process: HANDLE, job: HANDLE) -> bool {
    let mut result = 0;
    unsafe { IsProcessInJob(process, job, &mut result) != 0 && result != 0 }
}

fn job_active_process_count(job: HANDLE) -> Result<u32, NativeSandboxError> {
    let mut accounting: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { zeroed() };
    if unsafe {
        QueryInformationJobObject(
            job,
            JobObjectBasicAccountingInformation,
            &mut accounting as *mut _ as *mut c_void,
            size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
            null_mut(),
        )
    } == 0
    {
        return Err(NativeSandboxError::last("runtime_sandbox_job_query_failed"));
    }
    Ok(accounting.ActiveProcesses)
}

/// Reads the desktop associated with the actual target thread from the kernel.
/// The configured STARTUPINFO value and a helper-process attestation are not
/// sufficient evidence that the child was placed on that desktop.
pub fn inspect_thread_desktop_name(thread: HANDLE) -> Result<String, NativeSandboxError> {
    if thread.is_null() || thread == INVALID_HANDLE_VALUE {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_target_desktop_unconfirmed",
        ));
    }
    let thread_id = unsafe { GetThreadId(thread) };
    if thread_id == 0 {
        return Err(NativeSandboxError::last(
            "runtime_sandbox_target_desktop_unconfirmed",
        ));
    }
    let desktop = unsafe { GetThreadDesktop(thread_id) };
    if desktop.is_null() {
        return Err(NativeSandboxError::last(
            "runtime_sandbox_target_desktop_unconfirmed",
        ));
    }
    let mut required_bytes = 0_u32;
    unsafe {
        GetUserObjectInformationW(desktop, UOI_NAME, null_mut(), 0, &mut required_bytes);
    }
    if required_bytes < 2 || required_bytes > 4_096 || required_bytes % 2 != 0 {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_target_desktop_unconfirmed",
        ));
    }
    let mut name = vec![0_u16; required_bytes as usize / 2];
    if unsafe {
        GetUserObjectInformationW(
            desktop,
            UOI_NAME,
            name.as_mut_ptr().cast(),
            required_bytes,
            &mut required_bytes,
        )
    } == 0
    {
        return Err(NativeSandboxError::last(
            "runtime_sandbox_target_desktop_unconfirmed",
        ));
    }
    let terminator = name
        .iter()
        .position(|value| *value == 0)
        .ok_or_else(|| NativeSandboxError::plain("runtime_sandbox_target_desktop_unconfirmed"))?;
    if terminator == 0 {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_target_desktop_unconfirmed",
        ));
    }
    String::from_utf16(&name[..terminator])
        .map_err(|_| NativeSandboxError::plain("runtime_sandbox_target_desktop_unconfirmed"))
}

pub fn verify_process_job_containment(
    process: HANDLE,
    job: HANDLE,
) -> Result<u32, NativeSandboxError> {
    if !process_is_in_job(process, job) {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_job_membership_unconfirmed",
        ));
    }
    job_active_process_count(job)
}

/// Re-reads the effective Job limit flags from the kernel object retained by
/// the outer broker. Receipt code must use this observation instead of merely
/// repeating the flags requested during Job creation.
pub fn inspect_job_limit_flags(job: HANDLE) -> Result<u32, NativeSandboxError> {
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    if unsafe {
        QueryInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &mut limits as *mut _ as *mut c_void,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            null_mut(),
        )
    } == 0
    {
        return Err(NativeSandboxError::last(
            "runtime_sandbox_job_limits_query_failed",
        ));
    }
    Ok(limits.BasicLimitInformation.LimitFlags)
}

/// Preserves descendants after a normal root-process exit by clearing only
/// kill-on-close from the exact initial restricted Job policy. The effective
/// result is re-read from the kernel before success is reported.
pub fn preserve_sandbox_job_descendants(job: HANDLE) -> Result<u32, NativeSandboxError> {
    let current_flags = inspect_job_limit_flags(job)?;
    if current_flags == SANDBOX_PRESERVED_JOB_LIMIT_FLAGS {
        return Ok(current_flags);
    }
    if current_flags != SANDBOX_JOB_LIMIT_FLAGS {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_job_preserve_unconfirmed",
        ));
    }

    let preserved_flags = current_flags & !JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if preserved_flags != SANDBOX_PRESERVED_JOB_LIMIT_FLAGS {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_job_preserve_unconfirmed",
        ));
    }
    set_job_limit_flags(job, preserved_flags, "runtime_sandbox_job_preserve_failed")?;
    let observed_flags = inspect_job_limit_flags(job)?;
    if observed_flags != SANDBOX_PRESERVED_JOB_LIMIT_FLAGS {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_job_preserve_unconfirmed",
        ));
    }
    Ok(observed_flags)
}

fn grant_desktop_access(
    desktop: *mut c_void,
    logon_sid: &mut [u8],
) -> Result<(), NativeSandboxError> {
    let entries = [EXPLICIT_ACCESS_W {
        grfAccessPermissions: DESKTOP_ALL_ACCESS,
        grfAccessMode: GRANT_ACCESS,
        grfInheritance: 0,
        Trustee: TRUSTEE_W {
            pMultipleTrustee: null_mut(),
            MultipleTrusteeOperation: 0,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: logon_sid.as_mut_ptr().cast(),
        },
    }];
    let mut dacl = null_mut();
    let result = unsafe { SetEntriesInAclW(1, entries.as_ptr(), null_mut(), &mut dacl) };
    if result != ERROR_SUCCESS {
        return Err(NativeSandboxError::code(
            "runtime_sandbox_private_desktop_acl_failed",
            result,
        ));
    }
    let result = unsafe {
        SetSecurityInfo(
            desktop,
            SE_WINDOW_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            dacl,
            null_mut(),
        )
    };
    if !dacl.is_null() {
        unsafe {
            LocalFree(dacl as HLOCAL);
        }
    }
    if result != ERROR_SUCCESS {
        return Err(NativeSandboxError::code(
            "runtime_sandbox_private_desktop_acl_failed",
            result,
        ));
    }
    Ok(())
}

fn environment_block(env: &BTreeMap<String, String>) -> Result<Vec<u16>, NativeSandboxError> {
    let mut values = env
        .iter()
        .map(|(key, value)| (key.to_ascii_uppercase(), key, value))
        .collect::<Vec<_>>();
    values.sort_by(|left, right| left.0.cmp(&right.0));
    let mut block = Vec::new();
    for (_, key, value) in values {
        if key.is_empty() || key.contains('=') || key.contains('\0') || value.contains('\0') {
            return Err(NativeSandboxError::plain(
                "runtime_sandbox_environment_invalid",
            ));
        }
        block.extend(format!("{key}={value}").encode_utf16());
        block.push(0);
    }
    block.push(0);
    Ok(block)
}

fn build_windows_command_line(executable: &str, argv: &[String]) -> String {
    std::iter::once(executable)
        .chain(argv.iter().map(String::as_str))
        .map(quote_windows_argument)
        .collect::<Vec<_>>()
        .join(" ")
}

fn quote_windows_argument(value: &str) -> String {
    if !value.is_empty()
        && !value
            .bytes()
            .any(|byte| matches!(byte, b' ' | b'\t' | b'\n' | b'\x0b' | b'\"'))
    {
        return value.to_string();
    }
    let mut output = String::from("\"");
    let mut slashes = 0_usize;
    for character in value.chars() {
        if character == '\\' {
            slashes += 1;
            continue;
        }
        if character == '"' {
            output.push_str(&"\\".repeat(slashes.saturating_mul(2).saturating_add(1)));
            output.push('"');
        } else {
            output.push_str(&"\\".repeat(slashes));
            output.push(character);
        }
        slashes = 0;
    }
    output.push_str(&"\\".repeat(slashes.saturating_mul(2)));
    output.push('"');
    output
}

fn random_hex_128() -> Result<String, NativeSandboxError> {
    #[link(name = "advapi32")]
    unsafe extern "system" {
        #[link_name = "SystemFunction036"]
        fn rtl_gen_random(buffer: *mut c_void, length: u32) -> u8;
    }
    let mut bytes = [0_u8; 16];
    if unsafe { rtl_gen_random(bytes.as_mut_ptr().cast(), bytes.len() as u32) } == 0 {
        return Err(NativeSandboxError::last("runtime_sandbox_random_failed"));
    }
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn to_wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_quoting_preserves_empty_quotes_and_trailing_slashes() {
        assert_eq!(quote_windows_argument("plain"), "plain");
        assert_eq!(quote_windows_argument(""), "\"\"");
        assert_eq!(quote_windows_argument("a b"), "\"a b\"");
        assert_eq!(quote_windows_argument("a b\\"), "\"a b\\\\\"");
        assert_eq!(quote_windows_argument("a\"b"), "\"a\\\"b\"");
    }

    #[test]
    fn environment_block_has_no_hbs_only_key_or_value_length_cap() {
        let key = "K".repeat(257);
        let value = "v".repeat(32_768);
        let env = BTreeMap::from([(key.clone(), value.clone())]);

        let block = environment_block(&env).expect("encode complete environment entry");
        let expected = format!("{key}={value}")
            .encode_utf16()
            .chain([0, 0])
            .collect::<Vec<_>>();
        assert_eq!(block, expected);
    }

    #[test]
    fn environment_block_still_rejects_unencodable_entries() {
        for (key, value) in [
            ("", "value"),
            ("A=B", "value"),
            ("A\0B", "value"),
            ("A", "v\0x"),
        ] {
            let failure =
                environment_block(&BTreeMap::from([(key.to_string(), value.to_string())]))
                    .expect_err("structurally invalid environment entry must be rejected");
            assert_eq!(failure.reason_code, "runtime_sandbox_environment_invalid");
        }
    }

    #[test]
    fn sandbox_job_flags_match_codex_descendant_lifecycle() {
        assert_eq!(SANDBOX_JOB_LIMIT_FLAGS, 0x0000_2800);
        assert_eq!(
            SANDBOX_JOB_LIMIT_FLAGS,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK
        );
        assert_eq!(SANDBOX_PRESERVED_JOB_LIMIT_FLAGS, 0x0000_0800);
        assert_eq!(
            SANDBOX_JOB_LIMIT_FLAGS & !JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            SANDBOX_PRESERVED_JOB_LIMIT_FLAGS
        );
    }

    #[test]
    fn sandbox_job_preserve_is_kernel_verified_and_idempotent() {
        let job = create_sandbox_job().expect("create sandbox job");
        assert_eq!(
            inspect_job_limit_flags(job.raw()).expect("inspect initial flags"),
            SANDBOX_JOB_LIMIT_FLAGS
        );
        assert_eq!(
            preserve_sandbox_job_descendants(job.raw()).expect("preserve descendants"),
            SANDBOX_PRESERVED_JOB_LIMIT_FLAGS
        );
        assert_eq!(
            preserve_sandbox_job_descendants(job.raw()).expect("preserve descendants again"),
            SANDBOX_PRESERVED_JOB_LIMIT_FLAGS
        );
    }

    #[test]
    fn sandbox_job_preserve_rejects_host_containment_tuple() {
        let job = OwnedHandle::new(
            unsafe { CreateJobObjectW(null(), null()) },
            "create host containment test job",
        )
        .expect("create host containment test job");
        set_job_limit_flags(
            job.raw(),
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            "configure host containment test job",
        )
        .expect("configure host containment test job");

        let failure = preserve_sandbox_job_descendants(job.raw())
            .expect_err("host containment tuple must not be weakened");
        assert_eq!(
            failure.reason_code,
            "runtime_sandbox_job_preserve_unconfirmed"
        );
        assert_eq!(
            inspect_job_limit_flags(job.raw()).expect("inspect host containment flags"),
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        );
    }

    #[test]
    fn non_private_launch_targets_the_interactive_default_desktop() {
        let desktop = LaunchDesktop::prepare(false, null_mut()).expect("default desktop");
        assert!(!desktop.private_desktop_used());
        assert_eq!(desktop.private_desktop_name(), None);
        assert_eq!(desktop.startup_name, to_wide("Winsta0\\Default"));
    }
}
