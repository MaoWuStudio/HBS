// SPDX-License-Identifier: MPL-2.0

use std::collections::VecDeque;
use std::ffi::c_void;
use std::fs::File;
use std::io::Read;
use std::mem::{size_of, zeroed};
use std::os::windows::fs::MetadataExt;
use std::os::windows::io::{FromRawHandle, RawHandle};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender, TryRecvError, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use hbs_runtime_command_broker::windows_sandbox::authorization::LaunchAuthorizationDeadline;
use hbs_runtime_command_broker::windows_sandbox::broker_contract::{
    offline_proxy_settings_from_environment, ExpectedExecutableIdentity, OfflineProxySettings,
    FULL_ACCESS_SANDBOX_EVIDENCE_SCHEMA_VERSION,
};
use hbs_runtime_command_broker::windows_sandbox::conpty::{
    ConptyInstance, TerminalSession, TerminalSize, WindowsTtyInputNormalizer,
};
use hbs_runtime_command_broker::windows_sandbox::credentials::refresh_logon_sandbox_credential;
use hbs_runtime_command_broker::windows_sandbox::orchestrator::{
    prepare_sandbox_runtime, SandboxRuntimePreparationRequest,
};
use hbs_runtime_command_broker::windows_sandbox::parent::{
    spawn_elevated_sandbox_target_with_credential_refresh, ElevatedSandboxLaunchRequest,
    SandboxRunnerLifetime,
};
use hbs_runtime_command_broker::windows_sandbox::policy::decode_and_validate_policy;
use hbs_runtime_command_broker::windows_sandbox::process::{
    ensure_launch_authorization_current, preserve_sandbox_job_descendants, FailedTargetSpawnState,
    LaunchDesktop, NativeSandboxError,
};
use hbs_runtime_command_broker::windows_sandbox::sandbox_policy_root_authority::PinnedSandboxPolicyRootAuthorities;
use hbs_runtime_command_broker::windows_sandbox::unelevated::{
    prepare_unelevated_sandbox_runtime, spawn_prepared_unelevated_process_suspended,
    UnelevatedSandboxPreparationRequest, UnelevatedSandboxSpawnRequest, UnelevatedSandboxStdio,
};
use hbs_runtime_command_broker::windows_sandbox::windows_path::is_safe_windows_absolute_path;

use windows_sys::Win32::Foundation::{
    CloseHandle, DuplicateHandle, GetLastError, LocalFree, SetHandleInformation,
    DUPLICATE_SAME_ACCESS, ERROR_ACCESS_DENIED, ERROR_BROKEN_PIPE, ERROR_NO_DATA,
    ERROR_PIPE_CONNECTED, ERROR_PIPE_NOT_CONNECTED, HANDLE, HANDLE_FLAG_INHERIT,
    INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows_sys::Win32::Security::{
    GetTokenInformation, TokenUser, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY,
    TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FileIdInfo, GetFileInformationByHandle, GetFileInformationByHandleEx, ReadFile,
    SetFilePointerEx, WriteFile, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_BEGIN, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_ID_INFO,
    FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    PIPE_ACCESS_DUPLEX,
};
use windows_sys::Win32::System::Console::SetConsoleCtrlHandler;
#[cfg(test)]
use windows_sys::Win32::System::JobObjects::JOB_OBJECT_LIMIT_BREAKAWAY_OK;
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob,
    JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
    QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, CreatePipe, DisconnectNamedPipe, PeekNamedPipe,
    SetNamedPipeHandleState, PIPE_NOWAIT, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS,
    PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetCurrentProcess, GetExitCodeProcess,
    InitializeProcThreadAttributeList, OpenProcessToken, ResumeThread, TerminateProcess,
    UpdateProcThreadAttribute, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED,
    CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT, LPPROC_THREAD_ATTRIBUTE_LIST,
    PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_JOB_LIST,
    STARTF_USESTDHANDLES, STARTUPINFOEXW,
};

#[cfg(test)]
use super::TerminationTrigger;
use super::{
    build_output_event, build_status_event, build_terminal_receipt, build_windows_command_line,
    build_windows_environment_block, current_time_ms, decode_bootstrap_frame, decode_control_frame,
    serialize_broker_event, termination_confirmation_boundary,
    termination_confirmation_boundary_reached, termination_trigger,
    termination_trigger_reason_code, to_wide_null, write_atomic_receipt, BootstrapRequest,
    BrokerError, BrokerEventEnvelope, BrokerState, ControlRequest, HostClockSnapshot,
    OwnershipState, SandboxExecutionEvidence, SandboxLaunch, TerminalOutcome,
    BROKER_SCHEMA_VERSION,
};

const MAX_SANDBOX_HELPER_IDENTITY_BYTES: u64 = 64 * 1024 * 1024;

struct FilesystemIdentity {
    volume_serial_number: String,
    file_id: String,
    link_count: u32,
}

struct Handle(HANDLE);

impl Handle {
    fn invalid() -> Self {
        Self(null_mut())
    }

    fn is_invalid(&self) -> bool {
        self.0.is_null() || self.0 == INVALID_HANDLE_VALUE
    }

    fn into_raw(self) -> HANDLE {
        let handle = self.0;
        std::mem::forget(self);
        handle
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        if !self.is_invalid() {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct StrongFileIdentity {
    volume_serial_number: u64,
    file_id: [u8; 16],
    link_count: u32,
}

struct PinnedPathComponent {
    path: PathBuf,
    _handle: Handle,
    identity: StrongFileIdentity,
    expected_directory: bool,
}

struct PinnedExecutionPath {
    components: Vec<PinnedPathComponent>,
}

struct ExecutionAuthorityGuards {
    // These guards protect the native sandbox implementation itself. Ordinary
    // command cwd/executable/PATH artifacts deliberately are not pinned: stable
    // Codex does not make execution depend on a stale Host identity snapshot.
    _sandbox_runner: Option<PinnedExecutionPath>,
    _sandbox_setup: Option<PinnedExecutionPath>,
    // Launch-time namespace/identity binding only. The complete policy-root
    // component chains are revalidated before the target is committed and are
    // retained while this broker owns the root target, but they do not promise
    // Host-side workspace immutability after ResumeThread or cover descendants
    // deliberately preserved after normal root-process settlement.
    _sandbox_policy_roots: Option<PinnedSandboxPolicyRootAuthorities>,
}

impl PinnedExecutionPath {
    fn capture_file(
        path: &str,
        expected: &ExpectedExecutableIdentity,
    ) -> Result<Self, &'static str> {
        let guard = Self::capture(Path::new(path), false)?;
        guard.verify_expected_executable(expected)?;
        Ok(guard)
    }

    fn capture(path: &Path, final_directory: bool) -> Result<Self, &'static str> {
        let mut paths = path.ancestors().map(Path::to_path_buf).collect::<Vec<_>>();
        paths.reverse();
        let last_index = paths
            .len()
            .checked_sub(1)
            .ok_or("runtime_command_broker_executable_identity_invalid")?;
        let mut components = Vec::with_capacity(paths.len());
        for (index, component_path) in paths.into_iter().enumerate() {
            let expected_directory = index != last_index || final_directory;
            let desired_access = if expected_directory {
                FILE_READ_ATTRIBUTES
            } else {
                FILE_GENERIC_READ
            };
            let share_mode = if expected_directory {
                FILE_SHARE_READ | FILE_SHARE_WRITE
            } else {
                FILE_SHARE_READ
            };
            let (handle, identity) = open_pinned_execution_component(
                &component_path,
                expected_directory,
                desired_access,
                share_mode,
            )?;
            components.push(PinnedPathComponent {
                path: component_path,
                _handle: handle,
                identity,
                expected_directory,
            });
        }
        let guard = Self { components };
        guard.verify_unchanged()?;
        Ok(guard)
    }

    fn verify_expected_filesystem(
        &self,
        expected: &FilesystemIdentity,
    ) -> Result<(), &'static str> {
        let observed = self.final_identity()?;
        if observed.volume_serial_number != expected.volume_serial_number
            || observed.file_id != expected.file_id
            || observed.link_count != expected.link_count
        {
            return Err("runtime_command_broker_executable_identity_changed");
        }
        Ok(())
    }

    fn verify_expected_executable(
        &self,
        expected: &ExpectedExecutableIdentity,
    ) -> Result<(), &'static str> {
        self.verify_expected_filesystem(&FilesystemIdentity {
            volume_serial_number: expected.volume_serial_number.clone(),
            file_id: expected.file_id.clone(),
            link_count: expected.link_count,
        })?;
        let final_component = self
            .components
            .last()
            .ok_or("runtime_command_broker_executable_identity_invalid")?;
        let (sha256, byte_length) = executable_content_fact(final_component._handle.0)?;
        if sha256 != expected.sha256 || byte_length != expected.byte_length {
            return Err("runtime_command_broker_executable_identity_changed");
        }
        Ok(())
    }

    fn final_identity(&self) -> Result<FilesystemIdentity, &'static str> {
        let component = self
            .components
            .last()
            .ok_or("runtime_command_broker_executable_identity_invalid")?;
        command_approval_identity(component._handle.0, component.identity)
    }

    fn verify_unchanged(&self) -> Result<(), &'static str> {
        for component in &self.components {
            let (_handle, observed) = open_pinned_execution_component(
                &component.path,
                component.expected_directory,
                0,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            )?;
            if observed != component.identity {
                return Err("runtime_command_broker_executable_identity_changed");
            }
        }
        Ok(())
    }
}

fn open_pinned_execution_component(
    path: &Path,
    expected_directory: bool,
    desired_access: u32,
    share_mode: u32,
) -> Result<(Handle, StrongFileIdentity), &'static str> {
    let wide = to_wide_null(&path.to_string_lossy());
    let flags = FILE_FLAG_OPEN_REPARSE_POINT
        | if expected_directory {
            FILE_FLAG_BACKUP_SEMANTICS
        } else {
            0
        };
    let handle = Handle(unsafe {
        CreateFileW(
            wide.as_ptr(),
            desired_access,
            share_mode,
            null(),
            OPEN_EXISTING,
            flags,
            null_mut(),
        )
    });
    if handle.is_invalid() {
        return Err("runtime_command_broker_executable_identity_unavailable");
    }
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { zeroed() };
    if unsafe { GetFileInformationByHandle(handle.0, &mut info) } == 0 {
        return Err("runtime_command_broker_executable_identity_unavailable");
    }
    let is_directory = info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0;
    if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || is_directory != expected_directory
        || info.nNumberOfLinks == 0
    {
        return Err("runtime_command_broker_executable_identity_invalid");
    }
    let mut file_id: FILE_ID_INFO = unsafe { zeroed() };
    if unsafe {
        GetFileInformationByHandleEx(
            handle.0,
            FileIdInfo,
            (&mut file_id as *mut FILE_ID_INFO).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
    } == 0
        || file_id.VolumeSerialNumber == 0
        || file_id.FileId.Identifier.iter().all(|byte| *byte == 0)
    {
        return Err("runtime_command_broker_executable_identity_unavailable");
    }
    Ok((
        handle,
        StrongFileIdentity {
            volume_serial_number: file_id.VolumeSerialNumber,
            file_id: file_id.FileId.Identifier,
            link_count: info.nNumberOfLinks,
        },
    ))
}

// The Host observes Windows execution identities through Node/libuv,
// which projects BY_HANDLE_FILE_INFORMATION into stat.dev/stat.ino.
// Keep FILE_ID_INFO above as the stronger use-time pin and reject a
// filesystem whose 128-bit identity cannot be represented by that Host
// approval projection.
fn command_approval_identity(
    handle: HANDLE,
    strong_identity: StrongFileIdentity,
) -> Result<FilesystemIdentity, &'static str> {
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { zeroed() };
    if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0
        || info.dwVolumeSerialNumber == 0
        || info.nNumberOfLinks == 0
    {
        return Err("runtime_command_broker_executable_identity_unavailable");
    }
    let legacy_index = ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64;
    if legacy_index == 0
        || strong_identity.volume_serial_number as u32 != info.dwVolumeSerialNumber
        || !strong_file_id_matches_legacy_index(&strong_identity.file_id, legacy_index)
        || strong_identity.link_count != info.nNumberOfLinks
    {
        return Err("runtime_command_broker_executable_identity_unrepresentable");
    }
    Ok(FilesystemIdentity {
        volume_serial_number: format!("{:016x}", info.dwVolumeSerialNumber as u64),
        file_id: format!("{legacy_index:032x}"),
        link_count: info.nNumberOfLinks,
    })
}

fn strong_file_id_matches_legacy_index(file_id: &[u8; 16], legacy_index: u64) -> bool {
    file_id[..8] == legacy_index.to_le_bytes() && file_id[8..].iter().all(|byte| *byte == 0)
}

fn executable_content_fact(handle: HANDLE) -> Result<(String, u64), &'static str> {
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { zeroed() };
    if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0 {
        return Err("runtime_command_broker_executable_identity_unavailable");
    }
    let byte_length = ((info.nFileSizeHigh as u64) << 32) | info.nFileSizeLow as u64;
    if byte_length > MAX_SANDBOX_HELPER_IDENTITY_BYTES {
        return Err("runtime_command_broker_executable_identity_invalid");
    }
    let mut duplicate = null_mut();
    let current_process = unsafe { GetCurrentProcess() };
    if unsafe {
        DuplicateHandle(
            current_process,
            handle,
            current_process,
            &mut duplicate,
            0,
            0,
            DUPLICATE_SAME_ACCESS,
        )
    } == 0
        || duplicate.is_null()
        || duplicate == INVALID_HANDLE_VALUE
    {
        return Err("runtime_command_broker_executable_identity_unavailable");
    }
    let file = unsafe { File::from_raw_handle(duplicate as RawHandle) };
    if unsafe { SetFilePointerEx(duplicate, 0, null_mut(), FILE_BEGIN) } == 0 {
        return Err("runtime_command_broker_executable_identity_unavailable");
    }
    let mut bytes = Vec::with_capacity(byte_length.min(1024 * 1024) as usize);
    file.take(MAX_SANDBOX_HELPER_IDENTITY_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "runtime_command_broker_executable_identity_unavailable")?;
    if bytes.len() as u64 != byte_length {
        return Err("runtime_command_broker_executable_identity_changed");
    }
    Ok((super::hex_lower(&super::sha256(&bytes)), byte_length))
}

struct LocalAllocation(*mut c_void);

impl Drop for LocalAllocation {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}

enum PipeMessage {
    Connected,
    Disconnected,
    Frame(Vec<u8>),
    ProtocolViolation,
}

struct StreamChunk {
    stream: &'static str,
    bytes: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StreamDrainState {
    Idle,
    Open,
    Backpressured,
    Disconnected,
}

struct RootOutputCapture {
    deadline: Option<Instant>,
    frozen: bool,
    stream_disconnected: bool,
}

impl RootOutputCapture {
    fn new(root_exit_settled: bool) -> Self {
        Self {
            deadline: root_exit_settled
                .then(|| Instant::now() + super::ROOT_EXIT_OUTPUT_GRACE_WINDOW),
            frozen: false,
            stream_disconnected: false,
        }
    }

    fn should_drain(&self) -> bool {
        !self.frozen
    }

    fn observe_drain(
        &mut self,
        drain_state: StreamDrainState,
        observed_at: Instant,
        output_truncated: &mut bool,
    ) {
        if drain_state == StreamDrainState::Disconnected {
            self.stream_disconnected = true;
        }
        if !self.frozen
            && !self.stream_disconnected
            && self
                .deadline
                .is_some_and(|deadline| observed_at >= deadline)
        {
            // This drain was the single bounded final pass. Future bytes
            // belong to surviving descendants and must not delay settlement.
            *output_truncated = true;
            self.frozen = true;
        }
    }

    fn settled(&self) -> bool {
        self.stream_disconnected || self.frozen
    }

    fn incomplete(&self) -> bool {
        !self.stream_disconnected
    }
}

enum OutboundMessage {
    Critical(Vec<u8>),
    Output(Vec<u8>),
}

struct OutboundFrame {
    body: Vec<u8>,
    output: bool,
}

struct PendingPipeWrite {
    frame: OutboundFrame,
    wire: Vec<u8>,
    offset: usize,
}

enum PipeWriteProgress {
    Complete,
    Pending,
    Disconnected,
}

impl PendingPipeWrite {
    fn new(frame: OutboundFrame) -> Result<Self, OutboundFrame> {
        if frame.body.is_empty() || frame.body.len() > 64 * 1024 {
            return Err(frame);
        }
        let mut wire = Vec::with_capacity(frame.body.len() + 4);
        wire.extend_from_slice(&(frame.body.len() as u32).to_be_bytes());
        wire.extend_from_slice(&frame.body);
        Ok(Self {
            frame,
            wire,
            offset: 0,
        })
    }

    fn into_frame(self) -> OutboundFrame {
        self.frame
    }
}

#[derive(Clone)]
struct OutboundSender {
    queue: SyncSender<OutboundMessage>,
    queued_output: Arc<AtomicUsize>,
    queued_total: Arc<AtomicUsize>,
    output_capacity: usize,
}

struct OutboundReceiver {
    queue: Receiver<OutboundMessage>,
    queued_output: Arc<AtomicUsize>,
    queued_total: Arc<AtomicUsize>,
}

impl OutboundSender {
    fn try_send_critical(&self, event: Vec<u8>) -> Result<(), Vec<u8>> {
        self.queued_total.fetch_add(1, Ordering::AcqRel);
        match self.queue.try_send(OutboundMessage::Critical(event)) {
            Ok(()) => Ok(()),
            Err(
                TrySendError::Full(OutboundMessage::Critical(event))
                | TrySendError::Disconnected(OutboundMessage::Critical(event)),
            ) => {
                self.queued_total.fetch_sub(1, Ordering::AcqRel);
                Err(event)
            }
            Err(
                TrySendError::Full(OutboundMessage::Output(_))
                | TrySendError::Disconnected(OutboundMessage::Output(_)),
            ) => unreachable!(),
        }
    }

    fn try_send_output(&self, event: Vec<u8>) -> Result<(), Vec<u8>> {
        if self
            .queued_output
            .try_update(Ordering::AcqRel, Ordering::Acquire, |queued| {
                (queued < self.output_capacity).then_some(queued + 1)
            })
            .is_err()
        {
            return Err(event);
        }
        self.queued_total.fetch_add(1, Ordering::AcqRel);
        match self.queue.try_send(OutboundMessage::Output(event)) {
            Ok(()) => Ok(()),
            Err(
                TrySendError::Full(OutboundMessage::Output(event))
                | TrySendError::Disconnected(OutboundMessage::Output(event)),
            ) => {
                self.queued_output.fetch_sub(1, Ordering::AcqRel);
                self.queued_total.fetch_sub(1, Ordering::AcqRel);
                Err(event)
            }
            Err(
                TrySendError::Full(OutboundMessage::Critical(_))
                | TrySendError::Disconnected(OutboundMessage::Critical(_)),
            ) => unreachable!(),
        }
    }

    fn pending_count(&self) -> usize {
        self.queued_total.load(Ordering::Acquire)
    }
}

struct OrderedOutbound {
    sender: OutboundSender,
    pending: VecDeque<OutboundMessage>,
    pending_critical: usize,
}

impl OrderedOutbound {
    fn new(sender: OutboundSender) -> Self {
        Self {
            sender,
            pending: VecDeque::new(),
            pending_critical: 0,
        }
    }

    fn flush(&mut self) {
        loop {
            let Some(message) = self.pending.pop_front() else {
                break;
            };
            match message {
                OutboundMessage::Critical(event) => {
                    if let Err(event) = self.sender.try_send_critical(event) {
                        self.pending.push_front(OutboundMessage::Critical(event));
                        break;
                    }
                    self.pending_critical = self.pending_critical.saturating_sub(1);
                }
                OutboundMessage::Output(event) => {
                    if let Err(event) = self.sender.try_send_output(event) {
                        self.pending.push_front(OutboundMessage::Output(event));
                        break;
                    }
                }
            }
        }
    }

    fn try_send_critical(&mut self, event: Vec<u8>) -> bool {
        if self.pending_critical >= super::OUTBOUND_CRITICAL_CAPACITY {
            return false;
        }
        let event = if self.pending.is_empty() {
            match self.sender.try_send_critical(event) {
                Ok(()) => return true,
                Err(event) => event,
            }
        } else {
            event
        };
        self.pending.push_back(OutboundMessage::Critical(event));
        self.pending_critical += 1;
        true
    }

    fn try_send_output(&mut self, event: Vec<u8>) -> bool {
        debug_assert!(self.pending.is_empty());
        match self.sender.try_send_output(event) {
            Ok(()) => true,
            Err(event) => {
                self.pending.push_back(OutboundMessage::Output(event));
                false
            }
        }
    }

    fn is_backpressured(&self) -> bool {
        !self.pending.is_empty()
    }

    fn has_critical_capacity(&self, required: usize) -> bool {
        self.pending_critical.saturating_add(required) <= super::OUTBOUND_CRITICAL_CAPACITY
    }

    fn pending_count(&self) -> usize {
        self.pending
            .len()
            .saturating_add(self.sender.pending_count())
    }
}

impl OutboundReceiver {
    fn try_recv_ordered(&self) -> Result<OutboundFrame, TryRecvError> {
        match self.queue.try_recv()? {
            OutboundMessage::Critical(body) => Ok(OutboundFrame {
                body,
                output: false,
            }),
            OutboundMessage::Output(body) => Ok(OutboundFrame { body, output: true }),
        }
    }

    fn mark_delivered(&self, frame: &OutboundFrame) {
        if frame.output {
            let previous = self.queued_output.fetch_sub(1, Ordering::AcqRel);
            debug_assert!(previous > 0);
        }
        let previous = self.queued_total.fetch_sub(1, Ordering::AcqRel);
        debug_assert!(previous > 0);
    }

    #[cfg(test)]
    fn try_recv_body_ordered(&self) -> Result<Vec<u8>, TryRecvError> {
        let frame = self.try_recv_ordered()?;
        self.mark_delivered(&frame);
        Ok(frame.body)
    }
}

fn outbound_channels(
    critical_capacity: usize,
    output_capacity: usize,
) -> (OutboundSender, OutboundReceiver) {
    let (queue_tx, queue_rx) =
        mpsc::sync_channel(critical_capacity.saturating_add(output_capacity));
    let queued_output = Arc::new(AtomicUsize::new(0));
    let queued_total = Arc::new(AtomicUsize::new(0));
    (
        OutboundSender {
            queue: queue_tx,
            queued_output: Arc::clone(&queued_output),
            queued_total: Arc::clone(&queued_total),
            output_capacity,
        },
        OutboundReceiver {
            queue: queue_rx,
            queued_output,
            queued_total,
        },
    )
}

enum StdinWriteRequest {
    Write { id: u64, bytes: Vec<u8> },
    Close { id: u64 },
}

enum StdinWriteCompletion {
    Written { id: u64, byte_length: usize },
    Closed { id: u64 },
    Failed { id: u64, byte_length: usize },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StdinEnqueueError {
    Full,
    Unavailable,
}

struct StdinWriter {
    requests: Option<SyncSender<StdinWriteRequest>>,
    completions: Receiver<StdinWriteCompletion>,
    next_id: u64,
    last_completed_id: u64,
    pending_bytes: usize,
    pending_operations: usize,
    close_requested: bool,
    closed: bool,
    failed: bool,
}

impl StdinWriter {
    fn try_enqueue(&mut self, bytes: Vec<u8>) -> Result<u64, StdinEnqueueError> {
        if self.failed
            || self.closed
            || self.close_requested
            || bytes.is_empty()
            || bytes.len() > super::STDIN_MAX_FRAME_BYTES
        {
            return Err(StdinEnqueueError::Unavailable);
        }
        let next_pending = self
            .pending_bytes
            .checked_add(bytes.len())
            .filter(|total| *total <= super::STDIN_MAX_PENDING_BYTES)
            .ok_or(StdinEnqueueError::Full)?;
        let id = self
            .next_id
            .checked_add(1)
            .ok_or(StdinEnqueueError::Unavailable)?;
        let requests = self
            .requests
            .as_ref()
            .ok_or(StdinEnqueueError::Unavailable)?;
        match requests.try_send(StdinWriteRequest::Write { id, bytes }) {
            Ok(()) => {
                self.next_id = id;
                self.pending_bytes = next_pending;
                self.pending_operations = self.pending_operations.saturating_add(1);
                Ok(id)
            }
            Err(TrySendError::Full(_)) => Err(StdinEnqueueError::Full),
            Err(TrySendError::Disconnected(_)) => {
                self.failed = true;
                Err(StdinEnqueueError::Unavailable)
            }
        }
    }

    fn try_close(&mut self) -> Result<bool, StdinEnqueueError> {
        if self.failed || self.close_requested {
            return Err(StdinEnqueueError::Unavailable);
        }
        if self.closed {
            return Ok(false);
        }
        let id = self
            .next_id
            .checked_add(1)
            .ok_or(StdinEnqueueError::Unavailable)?;
        let requests = self
            .requests
            .as_ref()
            .ok_or(StdinEnqueueError::Unavailable)?;
        match requests.try_send(StdinWriteRequest::Close { id }) {
            Ok(()) => {
                self.next_id = id;
                self.pending_operations = self.pending_operations.saturating_add(1);
                self.close_requested = true;
                Ok(true)
            }
            Err(TrySendError::Full(_)) => Err(StdinEnqueueError::Full),
            Err(TrySendError::Disconnected(_)) => {
                self.failed = true;
                Err(StdinEnqueueError::Unavailable)
            }
        }
    }

    #[cfg(test)]
    fn is_settled(&self) -> bool {
        self.pending_operations == 0 || self.failed
    }
}

fn start_stdin_writer(stdin_write: Handle, is_tty: bool) -> StdinWriter {
    let (request_tx, request_rx) =
        mpsc::sync_channel::<StdinWriteRequest>(super::STDIN_QUEUE_CAPACITY);
    let (completion_tx, completion_rx) =
        mpsc::sync_channel::<StdinWriteCompletion>(super::STDIN_QUEUE_CAPACITY + 1);
    let raw = stdin_write.into_raw() as usize;
    thread::spawn(move || {
        let mut stdin_write = Some(Handle(raw as HANDLE));
        let mut normalizer = WindowsTtyInputNormalizer::default();
        while let Ok(request) = request_rx.recv() {
            match request {
                StdinWriteRequest::Write { id, bytes } => {
                    let byte_length = bytes.len();
                    let bytes = if is_tty {
                        normalizer.normalize(&bytes)
                    } else {
                        bytes
                    };
                    let write_failed = stdin_write
                        .as_ref()
                        .is_none_or(|handle| write_handle_all(handle.0, &bytes).is_err());
                    if write_failed {
                        let _ =
                            completion_tx.send(StdinWriteCompletion::Failed { id, byte_length });
                        break;
                    }
                    if completion_tx
                        .send(StdinWriteCompletion::Written { id, byte_length })
                        .is_err()
                    {
                        break;
                    }
                }
                StdinWriteRequest::Close { id } => {
                    stdin_write.take();
                    let _ = completion_tx.send(StdinWriteCompletion::Closed { id });
                    break;
                }
            }
        }
    });
    StdinWriter {
        requests: Some(request_tx),
        completions: completion_rx,
        next_id: 0,
        last_completed_id: 0,
        pending_bytes: 0,
        pending_operations: 0,
        close_requested: false,
        closed: false,
        failed: false,
    }
}

fn closed_stdin_writer() -> StdinWriter {
    let (_completion_tx, completion_rx) = mpsc::sync_channel(1);
    StdinWriter {
        requests: None,
        completions: completion_rx,
        next_id: 0,
        last_completed_id: 0,
        pending_bytes: 0,
        pending_operations: 0,
        close_requested: false,
        closed: true,
        failed: false,
    }
}

struct TargetProcess {
    job: Handle,
    process: Handle,
    stdin_writer: StdinWriter,
    terminal_session: TerminalSession,
    local_conpty: Option<ConptyInstance>,
    settlement_policy: TargetSettlementPolicy,
    _execution_authority: ExecutionAuthorityGuards,
    sandbox_runner_lifetime: Option<SandboxRunnerLifetime>,
    _launch_desktop: Option<LaunchDesktop>,
    sandbox_evidence: Option<SandboxExecutionEvidence>,
}

impl TargetProcess {
    fn resize_terminal(&mut self, size: TerminalSize) -> Result<(), BrokerError> {
        if !self.terminal_session.is_tty() {
            return Err(BrokerError::InvalidState);
        }
        if let Some(conpty) = self.local_conpty.as_ref() {
            return conpty.resize(size).map_err(|_| BrokerError::InvalidState);
        }
        if let Some(lifetime) = self.sandbox_runner_lifetime.as_mut() {
            return lifetime
                .resize_terminal(size)
                .map_err(|_| BrokerError::InvalidState);
        }
        Err(BrokerError::InvalidState)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TargetSettlementPolicy {
    WholeJob,
    PreserveDescendantsOnRootExit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JobLifecycleDecision {
    Contained,
    TerminationCommitted,
    DescendantsPreserved,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DescendantPreservationCommit {
    Preserved,
    TerminationAlreadyCommitted,
}

fn job_lifecycle_decision(
    lifecycle: &Mutex<JobLifecycleDecision>,
) -> Result<JobLifecycleDecision, &'static str> {
    lifecycle
        .lock()
        .map(|decision| *decision)
        .map_err(|_| "runtime_command_job_lifecycle_unavailable")
}

fn commit_job_termination(lifecycle: &Mutex<JobLifecycleDecision>) -> Result<bool, &'static str> {
    let mut decision = lifecycle
        .lock()
        .map_err(|_| "runtime_command_job_lifecycle_unavailable")?;
    match *decision {
        JobLifecycleDecision::Contained => {
            *decision = JobLifecycleDecision::TerminationCommitted;
            Ok(true)
        }
        JobLifecycleDecision::TerminationCommitted => Ok(true),
        JobLifecycleDecision::DescendantsPreserved => Ok(false),
    }
}

fn commit_descendant_preservation(
    lifecycle: &Mutex<JobLifecycleDecision>,
    preserve: impl FnOnce() -> Result<(), &'static str>,
) -> Result<DescendantPreservationCommit, &'static str> {
    let mut decision = lifecycle
        .lock()
        .map_err(|_| "runtime_command_job_lifecycle_unavailable")?;
    match *decision {
        JobLifecycleDecision::TerminationCommitted => {
            Ok(DescendantPreservationCommit::TerminationAlreadyCommitted)
        }
        JobLifecycleDecision::DescendantsPreserved => Ok(DescendantPreservationCommit::Preserved),
        JobLifecycleDecision::Contained => match preserve() {
            Ok(()) => {
                *decision = JobLifecycleDecision::DescendantsPreserved;
                Ok(DescendantPreservationCommit::Preserved)
            }
            Err(error) => {
                *decision = JobLifecycleDecision::TerminationCommitted;
                Err(error)
            }
        },
    }
}

pub(super) fn settle_persisted_terminal_delivery_failure(
    root_exit_settled: bool,
    lifeline_connected: bool,
) -> Result<(), &'static str> {
    if root_exit_settled && !lifeline_connected {
        Ok(())
    } else {
        Err("runtime_command_output_delivery_unconfirmed")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BrokerLaunchFailure {
    reason_code: &'static str,
    windows_error_code: Option<u32>,
    runner_stage: Option<String>,
    setup_issue_codes: Vec<String>,
    target_process_spawn_state: FailedTargetSpawnState,
}

impl From<&'static str> for BrokerLaunchFailure {
    fn from(reason_code: &'static str) -> Self {
        Self {
            reason_code,
            windows_error_code: None,
            runner_stage: None,
            setup_issue_codes: Vec::new(),
            target_process_spawn_state: FailedTargetSpawnState::NotStarted,
        }
    }
}

impl From<NativeSandboxError> for BrokerLaunchFailure {
    fn from(error: NativeSandboxError) -> Self {
        Self {
            reason_code: error.reason_code,
            windows_error_code: error.windows_error_code.filter(|code| *code != 0),
            runner_stage: error.runner_stage.map(|stage| stage.as_str().to_string()),
            setup_issue_codes: error
                .setup_issue_codes
                .into_iter()
                .map(str::to_string)
                .collect(),
            target_process_spawn_state: error.target_process_spawn_state,
        }
    }
}

impl std::fmt::Display for BrokerLaunchFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.reason_code)
    }
}

struct ProcThreadAttributeList {
    buffer: Vec<u8>,
    handles: Vec<HANDLE>,
    jobs: Vec<HANDLE>,
}

const PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE: usize = 0x0002_0016;

impl ProcThreadAttributeList {
    fn new(attribute_count: u32) -> Result<Self, &'static str> {
        if attribute_count == 0 {
            return Err("runtime_command_broker_attribute_list_failed");
        }
        let mut size = 0_usize;
        unsafe {
            InitializeProcThreadAttributeList(null_mut(), attribute_count, 0, &mut size);
        }
        if size == 0 {
            return Err("runtime_command_broker_attribute_list_failed");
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
            return Err("runtime_command_broker_attribute_list_failed");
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

    fn set_handle_list(&mut self, handles: Vec<HANDLE>) -> Result<(), &'static str> {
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
            return Err("runtime_command_broker_handle_list_failed");
        }
        Ok(())
    }

    fn set_job_list(&mut self, jobs: Vec<HANDLE>) -> Result<(), &'static str> {
        if jobs.is_empty() {
            return Err("runtime_command_broker_job_list_failed");
        }
        self.jobs = jobs;
        let list = self.as_mut_ptr();
        if unsafe {
            UpdateProcThreadAttribute(
                list,
                0,
                PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
                self.jobs.as_mut_ptr().cast(),
                size_of::<HANDLE>() * self.jobs.len(),
                null_mut(),
                null_mut(),
            )
        } == 0
        {
            return Err("runtime_command_broker_job_list_failed");
        }
        Ok(())
    }

    fn set_pseudoconsole(&mut self, pseudoconsole: isize) -> Result<(), &'static str> {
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
            return Err("runtime_command_conpty_attribute_failed");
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

pub fn run() -> Result<(), &'static str> {
    let bootstrap = read_bootstrap()?;
    validate_receipt_path(&bootstrap)?;
    let mut state = BrokerState::from_bootstrap_at(&bootstrap, HostClockSnapshot::now());
    let authorization_deadline = match LaunchAuthorizationDeadline::from_wire(
        bootstrap.authorization_expires_at_ms,
        bootstrap.authorization_expires_at_uptime_ms,
    ) {
        Ok(deadline) => deadline,
        Err(reason_code) => {
            persist_not_started_receipt(&bootstrap, &state, reason_code)?;
            return Err(reason_code);
        }
    };
    if let Err(reason_code) = validate_target_paths(&bootstrap) {
        persist_not_started_receipt(&bootstrap, &state, reason_code)?;
        return Err(reason_code);
    }
    if state
        .effective_safety_deadline()
        .is_some_and(|deadline| Instant::now() >= deadline)
    {
        persist_not_started_receipt(&bootstrap, &state, "runtime_command_deadline_expired")?;
        return Err("runtime_command_deadline_expired");
    }
    let lifeline_connected = Arc::new(AtomicBool::new(true));
    let job_lifecycle = Arc::new(Mutex::new(JobLifecycleDecision::Contained));
    start_foreground_lifeline_monitor(Arc::clone(&lifeline_connected), Arc::clone(&job_lifecycle));

    let (pipe_messages, outbound, pipe_authenticated) =
        start_pipe_server(bootstrap.pipe_name.clone())?;
    if !lifeline_connected.load(Ordering::Acquire) {
        persist_not_started_receipt(&bootstrap, &state, "runtime_command_foreground_owner_lost")?;
        return Err("runtime_command_foreground_owner_lost");
    }
    if let Err(reason_code) = authenticate_pipe_before_spawn(
        &pipe_messages,
        &outbound,
        &mut state,
        &pipe_authenticated,
        &lifeline_connected,
    ) {
        persist_not_started_receipt(&bootstrap, &state, reason_code)?;
        return Err(reason_code);
    }
    if !lifeline_connected.load(Ordering::Acquire)
        || job_lifecycle_decision(&job_lifecycle) != Ok(JobLifecycleDecision::Contained)
    {
        persist_not_started_receipt(&bootstrap, &state, "runtime_command_foreground_owner_lost")?;
        return Err("runtime_command_foreground_owner_lost");
    }

    if let Err(error) = ensure_launch_authorization_current(authorization_deadline) {
        persist_not_started_receipt(&bootstrap, &state, error.reason_code)?;
        return Err(error.reason_code);
    }

    let (stream_tx, stream_rx) = mpsc::sync_channel(128);
    let mut target = match spawn_target(&bootstrap, stream_tx, authorization_deadline) {
        Ok(target) => target,
        Err(failure) => {
            persist_spawn_failure_receipt_and_event(&bootstrap, &mut state, &outbound, &failure)?;
            return Err(failure.reason_code);
        }
    };

    state
        .observe_target_started()
        .map_err(|_| "runtime_command_broker_control_state_invalid")?;
    state
        .bind_sandbox_evidence(
            &bootstrap.sandbox_launch,
            bootstrap.terminal_session,
            target.sandbox_evidence.take(),
        )
        .map_err(|_| "runtime_command_broker_sandbox_evidence_invalid")?;
    let mut outbound = OrderedOutbound::new(outbound);
    if !outbound.try_send_critical(build_target_started_event(&mut state)?) {
        return Err("runtime_command_broker_pipe_unavailable");
    }
    let mut output_bytes = 0_u64;
    let mut output_truncated = false;
    let mut termination_reason: Option<String> = None;
    let mut termination_requested = false;
    let mut termination_confirmation_deadline: Option<Instant> = None;
    let mut root_exit_settled = false;

    loop {
        outbound.flush();
        let root_exit_observed =
            if target.settlement_policy == TargetSettlementPolicy::PreserveDescendantsOnRootExit {
                match unsafe { WaitForSingleObject(target.process.0, 0) } {
                    WAIT_OBJECT_0 => true,
                    WAIT_TIMEOUT => false,
                    _ => {
                        termination_reason
                            .get_or_insert_with(|| "runtime_command_wait_failed".to_string());
                        false
                    }
                }
            } else {
                false
            };

        if target.settlement_policy == TargetSettlementPolicy::WholeJob {
            match job_active_process_count(target.job.0) {
                Ok(0) => break,
                Ok(_) => {}
                Err(_) => {
                    termination_reason
                        .get_or_insert_with(|| "runtime_command_wait_failed".to_string());
                }
            }
        }

        if termination_reason.is_none() {
            match job_lifecycle_decision(&job_lifecycle) {
                Ok(JobLifecycleDecision::TerminationCommitted) => {
                    termination_reason = Some("runtime_command_foreground_owner_lost".to_string());
                }
                Ok(_) => {}
                Err(reason_code) => {
                    termination_reason = Some(reason_code.to_string());
                }
            }
        }

        if termination_reason.is_none() && root_exit_observed {
            // Restricted Codex-native launches settle on the root process.
            // Preservation and Host owner loss commit through the same mutex,
            // matching Codex's serialized preserve/terminate race. Clearing
            // KILL_ON_JOB_CLOSE lets already-contained descendants survive
            // normal root completion.
            match commit_descendant_preservation(&job_lifecycle, || {
                preserve_sandbox_job_descendants(target.job.0)
                    .map(|_| ())
                    .map_err(|error| error.reason_code)
            }) {
                Ok(DescendantPreservationCommit::Preserved) => {
                    root_exit_settled = true;
                    break;
                }
                Ok(DescendantPreservationCommit::TerminationAlreadyCommitted) => {
                    termination_reason
                        .get_or_insert_with(|| "runtime_command_foreground_owner_lost".into());
                }
                Err(reason_code) => {
                    // SetInformationJobObject may have succeeded even when
                    // the verification readback failed. Terminate and confirm
                    // the Job instead of assuming KILL_ON_CLOSE is still set.
                    eprintln!(
                        "runtime sandbox failed to preserve descendants: {}",
                        reason_code
                    );
                    termination_reason =
                        Some("runtime_command_descendant_preservation_failed".to_string());
                }
            }
        }

        if !root_exit_observed {
            drain_stdin_completions(
                &mut target.stdin_writer,
                &mut outbound,
                &mut state,
                &mut termination_reason,
            );
            drain_pipe_messages(
                &pipe_messages,
                &mut outbound,
                &mut state,
                &mut target,
                &mut termination_reason,
                &pipe_authenticated,
            );
        }
        drain_output(
            &stream_rx,
            &mut outbound,
            &mut state,
            bootstrap.max_output_bytes,
            &mut output_bytes,
            &mut output_truncated,
            &mut termination_reason,
            !root_exit_observed,
        );

        if termination_reason.is_none() {
            if let Some(trigger) = termination_trigger(
                &state,
                lifeline_connected.load(Ordering::Acquire),
                Instant::now(),
            ) {
                termination_reason = Some(termination_trigger_reason_code(trigger).to_string());
            }
        }

        if termination_reason.is_some() && !termination_requested {
            let should_terminate = commit_job_termination(&job_lifecycle).unwrap_or(true);
            if !should_terminate {
                root_exit_settled = true;
                break;
            }
            state
                .request_termination()
                .map_err(|_| "runtime_command_broker_control_state_invalid")?;
            unsafe {
                TerminateJobObject(target.job.0, 1);
            }
            termination_requested = true;
            termination_confirmation_deadline =
                Some(termination_confirmation_boundary(Instant::now()));
        }
        if termination_requested {
            match job_active_process_count(target.job.0) {
                Ok(0) => break,
                Ok(_) => {}
                Err(_) => {
                    // Keep the bounded confirmation window authoritative;
                    // an unreadable Job state must never be reported as a
                    // confirmed termination.
                }
            }
        }
        if termination_confirmation_boundary_reached(
            termination_confirmation_deadline,
            Instant::now(),
        ) {
            state
                .mark_unknown()
                .map_err(|_| "runtime_command_broker_control_state_invalid")?;
            let outcome = TerminalOutcome {
                broker_event_sequence: state.broker_event_sequence.saturating_add(1),
                target_process_spawn_state: "unknown".to_string(),
                final_state_known: false,
                reason_code: termination_reason
                    .clone()
                    .unwrap_or_else(|| "runtime_command_termination_unconfirmed".to_string()),
                windows_error_code: None,
                runner_stage: None,
                setup_issue_codes: Vec::new(),
                exit_code: None,
                signal: None,
                output_bytes,
                output_truncated,
                observed_at_ms: current_time_ms(),
            };
            let receipt = build_terminal_receipt(&bootstrap, &state, outcome.clone())
                .map_err(|_| "runtime_command_broker_receipt_build_failed")?;
            write_atomic_receipt(&bootstrap.receipt_path, &receipt, &bootstrap.lease_token)
                .map_err(|_| "runtime_command_broker_receipt_write_failed")?;
            // The durable receipt is authoritative when Windows cannot
            // confirm Job settlement. Never place an unknown/terminal fact
            // ahead of output that is still retained under backpressure.
            return Err("runtime_command_termination_unconfirmed");
        }
        thread::sleep(Duration::from_millis(10));
    }

    // The ConPTY host handle otherwise keeps its output pipe open after the
    // root process settles. Codex tears the pseudoconsole down at this same
    // boundary and then performs a bounded final output drain.
    if let Some(conpty) = target.local_conpty.take() {
        conpty.close_in_background();
    }

    let mut receipt_only_owner_loss = super::is_receipt_only_owner_loss(
        termination_reason.as_deref(),
        lifeline_connected.load(Ordering::Acquire),
    );
    let delivery_deadline = Instant::now() + super::OUTPUT_DELIVERY_CONFIRMATION_WINDOW;
    let mut root_output_capture = RootOutputCapture::new(root_exit_settled);
    loop {
        outbound.flush();
        if root_exit_settled && !lifeline_connected.load(Ordering::Acquire) {
            // Preservation already won the lifecycle race. The departed
            // foreground owner no longer receives events, so settle from
            // the durable receipt and describe the abandoned capture as
            // incomplete instead of waiting for descendant-held stdio.
            receipt_only_owner_loss = true;
            if root_output_capture.incomplete() {
                output_truncated = true;
            }
            break;
        }
        // Both settlement policies have already observed exit. Outstanding controls
        // are superseded by the terminal receipt while captured output drains.
        let drain_state = if root_output_capture.should_drain() {
            drain_output(
                &stream_rx,
                &mut outbound,
                &mut state,
                bootstrap.max_output_bytes,
                &mut output_bytes,
                &mut output_truncated,
                &mut termination_reason,
                false,
            )
        } else {
            StreamDrainState::Idle
        };
        root_output_capture.observe_drain(drain_state, Instant::now(), &mut output_truncated);
        let output_delivery_settled = receipt_only_owner_loss || outbound.pending_count() == 0;
        let preserved_root_output_settled =
            root_exit_settled && output_delivery_settled && root_output_capture.settled();
        let whole_job_output_settled = !root_exit_settled
            && root_output_capture.stream_disconnected
            && output_delivery_settled;
        if preserved_root_output_settled || whole_job_output_settled {
            break;
        }
        if Instant::now() >= delivery_deadline {
            persist_output_delivery_unconfirmed_receipt(&bootstrap, &state, output_bytes, None)?;
            return Err("runtime_command_output_delivery_unconfirmed");
        }
        thread::sleep(Duration::from_millis(5));
    }

    if root_exit_settled && !lifeline_connected.load(Ordering::Acquire) {
        receipt_only_owner_loss = true;
        if root_output_capture.incomplete() {
            output_truncated = true;
        }
    }

    let mut exit_code = 0_u32;
    let has_exit_code = unsafe { GetExitCodeProcess(target.process.0, &mut exit_code) } != 0;
    let reason_code = termination_reason.unwrap_or_else(|| {
        if has_exit_code && exit_code == 0 {
            "runtime_command_completed".to_string()
        } else {
            "runtime_command_failed".to_string()
        }
    });
    state
        .mark_settled()
        .map_err(|_| "runtime_command_broker_control_state_invalid")?;
    let terminal_sequence = state
        .broker_event_sequence
        .checked_add(1)
        .ok_or("runtime_command_broker_event_sequence_exhausted")?;
    let outcome = TerminalOutcome {
        broker_event_sequence: terminal_sequence,
        target_process_spawn_state: "started".to_string(),
        final_state_known: true,
        reason_code: reason_code.clone(),
        windows_error_code: None,
        runner_stage: None,
        setup_issue_codes: Vec::new(),
        exit_code: project_terminal_exit_code(&reason_code, has_exit_code, exit_code),
        signal: None,
        output_bytes,
        output_truncated,
        observed_at_ms: current_time_ms(),
    };
    let receipt = build_terminal_receipt(&bootstrap, &state, outcome.clone())
        .map_err(|_| "runtime_command_broker_receipt_build_failed")?;
    write_atomic_receipt(&bootstrap.receipt_path, &receipt, &bootstrap.lease_token)
        .map_err(|_| "runtime_command_broker_receipt_write_failed")?;
    if receipt_only_owner_loss || (root_exit_settled && !lifeline_connected.load(Ordering::Acquire))
    {
        return Ok(());
    }
    let terminal = build_terminal_event(&mut state, &outcome)?;
    if !outbound.try_send_critical(terminal) {
        // The durable terminal receipt above already records the process
        // truth. A transport failure must not replace it with a weaker
        // delivery fact; callers recover the terminal outcome from that
        // receipt after reconnect.
        return settle_persisted_terminal_delivery_failure(
            root_exit_settled,
            lifeline_connected.load(Ordering::Acquire),
        );
    }
    let terminal_delivery_deadline = Instant::now() + super::OUTPUT_DELIVERY_CONFIRMATION_WINDOW;
    while outbound.pending_count() != 0 {
        outbound.flush();
        if root_exit_settled && !lifeline_connected.load(Ordering::Acquire) {
            return Ok(());
        }
        if Instant::now() >= terminal_delivery_deadline {
            // Do not downgrade the already-durable terminal truth merely
            // because its live notification could not be confirmed.
            return settle_persisted_terminal_delivery_failure(
                root_exit_settled,
                lifeline_connected.load(Ordering::Acquire),
            );
        }
        thread::sleep(Duration::from_millis(5));
    }
    Ok(())
}

pub(super) fn project_terminal_exit_code(
    reason_code: &str,
    has_exit_code: bool,
    raw_exit_code: u32,
) -> Option<u32> {
    if matches!(
        reason_code,
        "runtime_command_hard_safety_timeout" | "runtime_command_background_lease_expired"
    ) {
        // Match Codex's Windows command runner: the Job is terminated with
        // its ordinary native code, while the command result projects the
        // dedicated Windows sandbox timeout status (128 + 64).
        Some(super::WINDOWS_TIMEOUT_EXIT_CODE)
    } else {
        has_exit_code.then_some(raw_exit_code)
    }
}

fn read_bootstrap() -> Result<BootstrapRequest, &'static str> {
    let mut stdin = std::io::stdin();
    let mut header = [0_u8; 4];
    stdin
        .read_exact(&mut header)
        .map_err(|_| "runtime_command_broker_bootstrap_read_failed")?;
    let length = u32::from_be_bytes(header) as usize;
    if length == 0 || length > super::BROKER_BOOTSTRAP_MAX_FRAME_BYTES {
        return Err("runtime_command_broker_bootstrap_invalid");
    }
    let mut body = vec![0_u8; length];
    stdin
        .read_exact(&mut body)
        .map_err(|_| "runtime_command_broker_bootstrap_read_failed")?;
    let mut frame = Vec::with_capacity(length + 4);
    frame.extend_from_slice(&header);
    frame.extend_from_slice(&body);
    decode_bootstrap_frame(&frame).map_err(|_| "runtime_command_broker_bootstrap_invalid")
}

fn validate_target_paths(input: &BootstrapRequest) -> Result<(), &'static str> {
    if let SandboxLaunch::HbsNativeWindowsElevated {
        runner_path,
        setup_path,
        state_root,
        ..
    } = &input.sandbox_launch
    {
        validate_non_reparse_file(runner_path)?;
        validate_non_reparse_file(setup_path)?;
        if std::path::Path::new(state_root).exists() {
            validate_non_reparse_directory(state_root)?;
        }
    }
    Ok(())
}

fn validate_receipt_path(input: &BootstrapRequest) -> Result<(), &'static str> {
    let receipt_parent = std::path::Path::new(&input.receipt_path)
        .parent()
        .ok_or("runtime_command_broker_receipt_path_invalid")?;
    validate_non_reparse_directory(&receipt_parent.to_string_lossy())
        .map_err(|_| "runtime_command_broker_receipt_path_invalid")
}

fn validate_non_reparse_file(path: &str) -> Result<(), &'static str> {
    let metadata =
        std::fs::symlink_metadata(path).map_err(|_| "runtime_command_broker_executable_invalid")?;
    if !metadata.is_file() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err("runtime_command_broker_executable_invalid");
    }
    Ok(())
}

fn validate_non_reparse_directory(path: &str) -> Result<(), &'static str> {
    let metadata =
        std::fs::symlink_metadata(path).map_err(|_| "runtime_command_broker_directory_invalid")?;
    if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err("runtime_command_broker_directory_invalid");
    }
    Ok(())
}

fn start_foreground_lifeline_monitor(
    connected: Arc<AtomicBool>,
    lifecycle: Arc<Mutex<JobLifecycleDecision>>,
) {
    thread::spawn(move || {
        let mut probe = [0_u8; 1];
        let _ = std::io::stdin().read(&mut probe);
        if let Ok(mut decision) = lifecycle.lock() {
            if *decision == JobLifecycleDecision::Contained {
                *decision = JobLifecycleDecision::TerminationCommitted;
            }
        }
        connected.store(false, Ordering::Release);
    });
}

fn persist_not_started_receipt(
    bootstrap: &BootstrapRequest,
    state: &BrokerState,
    reason_code: &str,
) -> Result<(), &'static str> {
    let mut terminal_state = state.clone();
    terminal_state
        .mark_settled()
        .map_err(|_| "runtime_command_broker_control_state_invalid")?;
    let outcome = TerminalOutcome {
        broker_event_sequence: terminal_state.broker_event_sequence.saturating_add(1),
        target_process_spawn_state: "not_started".to_string(),
        final_state_known: true,
        reason_code: reason_code.to_string(),
        windows_error_code: None,
        runner_stage: None,
        setup_issue_codes: Vec::new(),
        exit_code: None,
        signal: None,
        output_bytes: 0,
        output_truncated: false,
        observed_at_ms: current_time_ms(),
    };
    let receipt = build_terminal_receipt(bootstrap, &terminal_state, outcome)
        .map_err(|_| "runtime_command_broker_receipt_build_failed")?;
    write_atomic_receipt(&bootstrap.receipt_path, &receipt, &bootstrap.lease_token)
        .map_err(|_| "runtime_command_broker_receipt_write_failed")
}

fn persist_spawn_failure_receipt_and_event(
    bootstrap: &BootstrapRequest,
    state: &mut BrokerState,
    outbound: &OutboundSender,
    failure: &BrokerLaunchFailure,
) -> Result<(), &'static str> {
    let outcome = transition_spawn_failure(state, failure)?;
    let receipt = build_terminal_receipt(bootstrap, state, outcome.clone())
        .map_err(|_| "runtime_command_broker_receipt_build_failed")?;
    write_atomic_receipt(&bootstrap.receipt_path, &receipt, &bootstrap.lease_token)
        .map_err(|_| "runtime_command_broker_receipt_write_failed")?;

    if let Ok(Some(event)) = build_spawn_failure_live_event(state, &outcome, failure) {
        if outbound.try_send_critical(event).is_ok() {
            let delivery_deadline = Instant::now() + super::OUTPUT_DELIVERY_CONFIRMATION_WINDOW;
            while outbound.pending_count() != 0 && Instant::now() < delivery_deadline {
                thread::sleep(Duration::from_millis(5));
            }
        }
    }
    Ok(())
}

fn build_spawn_failure_live_event(
    state: &mut BrokerState,
    outcome: &TerminalOutcome,
    failure: &BrokerLaunchFailure,
) -> Result<Option<Vec<u8>>, &'static str> {
    match failure.target_process_spawn_state {
        FailedTargetSpawnState::Unknown => build_terminal_event(state, outcome).map(Some),
        FailedTargetSpawnState::NotStarted => Ok(None),
    }
}

fn transition_spawn_failure(
    state: &mut BrokerState,
    failure: &BrokerLaunchFailure,
) -> Result<TerminalOutcome, &'static str> {
    let target_process_spawn_state = match failure.target_process_spawn_state {
        FailedTargetSpawnState::NotStarted => {
            state
                .mark_settled()
                .map_err(|_| "runtime_command_broker_control_state_invalid")?;
            "not_started"
        }
        FailedTargetSpawnState::Unknown => {
            state
                .mark_unknown()
                .map_err(|_| "runtime_command_broker_control_state_invalid")?;
            "unknown"
        }
    };
    let final_state_known =
        failure.target_process_spawn_state == FailedTargetSpawnState::NotStarted;
    // Only a proven not-started failure may carry runner/setup diagnostics.
    // Unknown launch truth intentionally exposes no evidence that callers
    // could mistake for an authenticated pre-resume failure.
    let (windows_error_code, runner_stage, setup_issue_codes) = if final_state_known {
        (
            failure.windows_error_code,
            failure.runner_stage.clone(),
            failure.setup_issue_codes.clone(),
        )
    } else {
        (None, None, Vec::new())
    };
    Ok(TerminalOutcome {
        broker_event_sequence: state.broker_event_sequence.saturating_add(1),
        target_process_spawn_state: target_process_spawn_state.to_string(),
        final_state_known,
        reason_code: failure.reason_code.to_string(),
        windows_error_code,
        runner_stage,
        setup_issue_codes,
        exit_code: None,
        signal: None,
        output_bytes: 0,
        output_truncated: false,
        observed_at_ms: current_time_ms(),
    })
}

#[cfg(test)]
pub(super) fn probe_spawn_failure_truth_projection(bootstrap: &BootstrapRequest) -> bool {
    let mut unknown_state = BrokerState::from_bootstrap(bootstrap);
    if build_status_event(&mut unknown_state).is_err() {
        return false;
    }
    let unknown_failure = BrokerLaunchFailure {
        reason_code: "runtime_sandbox_runner_response_timeout",
        windows_error_code: Some(109),
        runner_stage: Some("target_resume".to_string()),
        setup_issue_codes: vec!["must_not_escape".to_string()],
        target_process_spawn_state: FailedTargetSpawnState::Unknown,
    };
    let Ok(unknown_outcome) = transition_spawn_failure(&mut unknown_state, &unknown_failure) else {
        return false;
    };
    if unknown_state.ownership != OwnershipState::Unknown
        || unknown_state.observation != "outcome_unknown"
        || unknown_state.control_version != 2
        || unknown_outcome.broker_event_sequence != 2
        || unknown_outcome.target_process_spawn_state != "unknown"
        || unknown_outcome.final_state_known
        || unknown_outcome.windows_error_code.is_some()
        || unknown_outcome.runner_stage.is_some()
        || !unknown_outcome.setup_issue_codes.is_empty()
    {
        return false;
    }
    let Ok(unknown_receipt) =
        build_terminal_receipt(bootstrap, &unknown_state, unknown_outcome.clone())
    else {
        return false;
    };
    if !super::verify_terminal_receipt(&unknown_receipt, &bootstrap.lease_token) {
        return false;
    }
    let Ok(Some(unknown_event)) =
        build_spawn_failure_live_event(&mut unknown_state, &unknown_outcome, &unknown_failure)
    else {
        return false;
    };
    let Ok(unknown_event) = serde_json::from_slice::<serde_json::Value>(&unknown_event) else {
        return false;
    };
    if unknown_event["type"] != "unknown"
        || unknown_event["targetProcessSpawnState"] != "unknown"
        || unknown_event["finalStateKnown"] != false
        || unknown_event.get("windowsErrorCode").is_some()
        || unknown_event.get("runnerStage").is_some()
        || unknown_event.get("setupIssueCodes").is_some()
    {
        return false;
    }

    let mut not_started_state = BrokerState::from_bootstrap(bootstrap);
    if build_status_event(&mut not_started_state).is_err() {
        return false;
    }
    let not_started_failure = BrokerLaunchFailure {
        reason_code: "runtime_sandbox_runner_resume_failed",
        windows_error_code: Some(5),
        runner_stage: Some("target_resume".to_string()),
        setup_issue_codes: Vec::new(),
        target_process_spawn_state: FailedTargetSpawnState::NotStarted,
    };
    let Ok(not_started_outcome) =
        transition_spawn_failure(&mut not_started_state, &not_started_failure)
    else {
        return false;
    };
    if not_started_state.ownership != OwnershipState::Settled
        || not_started_state.observation != "terminal_observed"
        || not_started_outcome.target_process_spawn_state != "not_started"
        || !not_started_outcome.final_state_known
        || not_started_outcome.windows_error_code != Some(5)
        || not_started_outcome.runner_stage.as_deref() != Some("target_resume")
    {
        return false;
    }
    let Ok(not_started_receipt) =
        build_terminal_receipt(bootstrap, &not_started_state, not_started_outcome.clone())
    else {
        return false;
    };
    if !super::verify_terminal_receipt(&not_started_receipt, &bootstrap.lease_token) {
        return false;
    }
    matches!(
        build_spawn_failure_live_event(
            &mut not_started_state,
            &not_started_outcome,
            &not_started_failure,
        ),
        Ok(None)
    ) && not_started_state.broker_event_sequence == 1
}

fn persist_output_delivery_unconfirmed_receipt(
    bootstrap: &BootstrapRequest,
    state: &BrokerState,
    output_bytes: u64,
    exit_code: Option<u32>,
) -> Result<(), &'static str> {
    let mut terminal_state = state.clone();
    if terminal_state.ownership != OwnershipState::Settled {
        terminal_state
            .mark_settled()
            .map_err(|_| "runtime_command_broker_control_state_invalid")?;
    }
    let outcome = TerminalOutcome {
        broker_event_sequence: terminal_state.broker_event_sequence.saturating_add(1),
        target_process_spawn_state: "started".to_string(),
        final_state_known: true,
        reason_code: "runtime_command_output_delivery_unconfirmed".to_string(),
        windows_error_code: None,
        runner_stage: None,
        setup_issue_codes: Vec::new(),
        exit_code,
        signal: None,
        output_bytes,
        output_truncated: true,
        observed_at_ms: current_time_ms(),
    };
    let receipt = build_terminal_receipt(bootstrap, &terminal_state, outcome)
        .map_err(|_| "runtime_command_broker_receipt_build_failed")?;
    write_atomic_receipt(&bootstrap.receipt_path, &receipt, &bootstrap.lease_token)
        .map_err(|_| "runtime_command_broker_receipt_write_failed")
}

fn next_event(
    state: &mut BrokerState,
    event_type: &str,
) -> Result<BrokerEventEnvelope, &'static str> {
    state.broker_event_sequence = state
        .broker_event_sequence
        .checked_add(1)
        .ok_or("runtime_command_broker_event_sequence_exhausted")?;
    Ok(BrokerEventEnvelope {
        event_type: event_type.to_string(),
        schema_version: BROKER_SCHEMA_VERSION,
        execution_id: state.execution_id.clone(),
        command_id: state.command_id.clone(),
        lease_token_hash: state.lease_token_hash.clone(),
        control_version: state.control_version,
        broker_event_sequence: state.broker_event_sequence,
        ownership_state: super::ownership_state_label(state.ownership).to_string(),
        state: super::ownership_state_label(state.ownership).to_string(),
        observation: state.observation.clone(),
        lease_epoch: state.lease_epoch,
        target_process_spawn_state: None,
        final_state_known: None,
        reason_code: None,
        windows_error_code: None,
        runner_stage: None,
        setup_issue_codes: None,
        request_type: None,
        effective_safety_deadline_at_ms: None,
        foreground_deadline_at_ms: None,
        hard_safety_deadline_at_ms: None,
        background_lease_deadline_at_ms: None,
        exit_code: None,
        signal: None,
        output_bytes: None,
        output_truncated: None,
        observed_at_ms: None,
        stream: None,
        chunk_base64: None,
        sandbox_evidence: None,
    })
}

pub(super) fn build_target_started_event(state: &mut BrokerState) -> Result<Vec<u8>, &'static str> {
    let mut event = next_event(state, "target_started")?;
    attach_live_deadlines(&mut event, state);
    event.target_process_spawn_state = Some("started".to_string());
    event.final_state_known = Some(false);
    event.sandbox_evidence = state.sandbox_evidence.clone();
    serialize_broker_event(event).map_err(|_| "runtime_command_broker_event_encode_failed")
}

pub(super) fn build_control_accepted_event(
    state: &mut BrokerState,
    request_type: &str,
) -> Result<Vec<u8>, &'static str> {
    let mut event = next_event(state, "control_accepted")?;
    attach_live_deadlines(&mut event, state);
    event.request_type = Some(request_type.to_string());
    serialize_broker_event(event).map_err(|_| "runtime_command_broker_event_encode_failed")
}

fn attach_live_deadlines(event: &mut BrokerEventEnvelope, state: &BrokerState) {
    event.effective_safety_deadline_at_ms = Some(state.effective_safety_deadline_at_ms());
    event.foreground_deadline_at_ms =
        state.wire_execution_deadline(state.foreground_deadline_at_ms);
    event.hard_safety_deadline_at_ms =
        state.wire_execution_deadline(state.hard_safety_deadline_at_ms);
    event.background_lease_deadline_at_ms = state.background_lease_deadline_at_ms;
}

fn build_protocol_error_event(state: &mut BrokerState) -> Result<Vec<u8>, &'static str> {
    let mut event = next_event(state, "protocol_error")?;
    event.reason_code = Some("runtime_command_broker_protocol_rejected".to_string());
    serialize_broker_event(event).map_err(|_| "runtime_command_broker_event_encode_failed")
}

pub(super) fn build_terminal_event(
    state: &mut BrokerState,
    outcome: &TerminalOutcome,
) -> Result<Vec<u8>, &'static str> {
    if !super::terminal_outcome_matches_state(state, outcome) {
        return Err("runtime_command_broker_terminal_state_invalid");
    }
    let mut event = next_event(
        state,
        if outcome.final_state_known {
            "terminal"
        } else {
            "unknown"
        },
    )?;
    event.target_process_spawn_state = Some(outcome.target_process_spawn_state.clone());
    event.final_state_known = Some(outcome.final_state_known);
    event.reason_code = Some(outcome.reason_code.clone());
    event.windows_error_code = outcome.windows_error_code;
    event.runner_stage = outcome.runner_stage.clone();
    event.setup_issue_codes =
        (!outcome.setup_issue_codes.is_empty()).then(|| outcome.setup_issue_codes.clone());
    event.exit_code = Some(outcome.exit_code);
    event.signal = Some(outcome.signal.clone());
    event.output_bytes = Some(outcome.output_bytes);
    event.output_truncated = Some(outcome.output_truncated);
    event.observed_at_ms = Some(outcome.observed_at_ms);
    event.sandbox_evidence = state.sandbox_evidence.clone();
    serialize_broker_event(event).map_err(|_| "runtime_command_broker_event_encode_failed")
}

fn authenticate_pipe_before_spawn(
    messages: &Receiver<PipeMessage>,
    outbound: &OutboundSender,
    state: &mut BrokerState,
    client_authenticated: &AtomicBool,
    lifeline_connected: &AtomicBool,
) -> Result<(), &'static str> {
    // The pipe server intentionally disconnects an unauthenticated client
    // after 750 ms. Complete the strict Hello handshake before executable
    // hashing or any other potentially expensive pre-spawn authority work.
    // This emits only the control-plane status acknowledgement; target
    // start and execution facts remain impossible until spawn succeeds.
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if !lifeline_connected.load(Ordering::Acquire) {
            return Err("runtime_command_foreground_owner_lost");
        }
        if Instant::now() >= deadline {
            return Err("runtime_command_broker_authentication_timeout");
        }
        match messages.recv_timeout(Duration::from_millis(10)) {
            Ok(PipeMessage::Connected) => {
                client_authenticated.store(false, Ordering::Release);
            }
            Ok(PipeMessage::Disconnected) => {
                client_authenticated.store(false, Ordering::Release);
            }
            Ok(PipeMessage::ProtocolViolation) => {
                return Err("runtime_command_broker_authentication_failed");
            }
            Ok(PipeMessage::Frame(frame)) => {
                let ControlRequest::Hello(authentication) = decode_control_frame(&frame)
                    .map_err(|_| "runtime_command_broker_authentication_failed")?
                else {
                    return Err("runtime_command_broker_authentication_failed");
                };
                state
                    .authenticate(
                        &authentication.execution_id,
                        &authentication.lease_token,
                        authentication.lease_epoch,
                    )
                    .map_err(|_| "runtime_command_broker_authentication_failed")?;
                client_authenticated.store(true, Ordering::Release);
                let status = build_status_event(state)
                    .map_err(|_| "runtime_command_broker_control_state_invalid")?;
                if outbound.try_send_critical(status).is_err() {
                    return Err("runtime_command_broker_pipe_unavailable");
                }
                return Ok(());
            }
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => {
                return Err("runtime_command_broker_pipe_unavailable");
            }
        }
    }
}

fn drain_pipe_messages(
    messages: &Receiver<PipeMessage>,
    outbound: &mut OrderedOutbound,
    state: &mut BrokerState,
    target: &mut TargetProcess,
    termination_reason: &mut Option<String>,
    client_authenticated: &AtomicBool,
) {
    loop {
        // Handoff may emit two accepted events. Leave both slots available
        // before consuming the request so no authenticated control fact is
        // silently lost while an earlier output frame is backpressured.
        if !outbound.has_critical_capacity(2) {
            break;
        }
        match messages.try_recv() {
            Ok(PipeMessage::Connected) => {
                client_authenticated.store(false, Ordering::Release);
            }
            Ok(PipeMessage::Disconnected) => {
                client_authenticated.store(false, Ordering::Release);
            }
            Ok(PipeMessage::ProtocolViolation) => {
                if client_authenticated.load(Ordering::Acquire) {
                    if let Ok(event) = build_protocol_error_event(state) {
                        let _ = outbound.try_send_critical(event);
                    }
                }
            }
            Ok(PipeMessage::Frame(frame)) => {
                let request = match decode_control_frame(&frame) {
                    Ok(request) => request,
                    Err(_) => {
                        if client_authenticated.load(Ordering::Acquire) {
                            if let Ok(event) = build_protocol_error_event(state) {
                                let _ = outbound.try_send_critical(event);
                            }
                        }
                        continue;
                    }
                };
                if handle_control_request(
                    request,
                    outbound,
                    state,
                    target,
                    termination_reason,
                    client_authenticated,
                )
                .is_err()
                {
                    if client_authenticated.load(Ordering::Acquire) {
                        if let Ok(event) = build_protocol_error_event(state) {
                            let _ = outbound.try_send_critical(event);
                        }
                    }
                }
            }
            Err(TryRecvError::Empty | TryRecvError::Disconnected) => break,
        }
    }
}

fn handle_control_request(
    request: ControlRequest,
    outbound: &mut OrderedOutbound,
    state: &mut BrokerState,
    target: &mut TargetProcess,
    termination_reason: &mut Option<String>,
    client_authenticated: &AtomicBool,
) -> Result<(), BrokerError> {
    match request {
        ControlRequest::Hello(authentication) => {
            state.authenticate(
                &authentication.execution_id,
                &authentication.lease_token,
                authentication.lease_epoch,
            )?;
            client_authenticated.store(true, Ordering::Release);
            if let Ok(event) = build_status_event(state) {
                let _ = outbound.try_send_critical(event);
            }
        }
        request if !client_authenticated.load(Ordering::Acquire) => {
            let _ = request;
            return Err(BrokerError::AuthenticationFailed);
        }
        ControlRequest::Status(authentication) => {
            authenticate_control(state, &authentication)?;
            if let Ok(event) = build_status_event(state) {
                let _ = outbound.try_send_critical(event);
            }
        }
        ControlRequest::Stdin {
            authentication,
            input,
        } => {
            authenticate_control(state, &authentication)?;
            if matches!(
                state.ownership,
                OwnershipState::TerminationRequested | OwnershipState::Settled
            ) {
                return Err(BrokerError::InvalidState);
            }
            target
                .stdin_writer
                .try_enqueue(input)
                .map_err(|_| BrokerError::InvalidState)?;
        }
        ControlRequest::CloseStdin(authentication) => {
            authenticate_control(state, &authentication)?;
            if matches!(
                state.ownership,
                OwnershipState::TerminationRequested | OwnershipState::Settled
            ) {
                return Err(BrokerError::InvalidState);
            }
            let queued = target
                .stdin_writer
                .try_close()
                .map_err(|_| BrokerError::InvalidState)?;
            if !queued {
                let event = build_control_accepted_event(state, "close_stdin")
                    .map_err(|_| BrokerError::InvalidState)?;
                if !outbound.try_send_critical(event) {
                    return Err(BrokerError::InvalidState);
                }
            }
        }
        ControlRequest::ResizeTerminal {
            authentication,
            columns,
            rows,
        } => {
            authenticate_control(state, &authentication)?;
            if matches!(
                state.ownership,
                OwnershipState::TerminationRequested | OwnershipState::Settled
            ) {
                return Err(BrokerError::InvalidState);
            }
            let size = TerminalSize::new(columns, rows).map_err(|_| BrokerError::InvalidState)?;
            target.resize_terminal(size)?;
            let event = build_control_accepted_event(state, "resize_terminal")
                .map_err(|_| BrokerError::InvalidState)?;
            if !outbound.try_send_critical(event) {
                return Err(BrokerError::InvalidState);
            }
        }
        ControlRequest::Terminate {
            authentication,
            reason_code,
            force,
        } => {
            authenticate_control(state, &authentication)?;
            let _ = force;
            termination_reason.get_or_insert(reason_code);
            state.request_termination()?;
            if let Ok(event) = build_control_accepted_event(state, "terminate") {
                let _ = outbound.try_send_critical(event);
            }
        }
        ControlRequest::ExtendLease {
            authentication,
            background_lease_deadline_at_ms,
        } => {
            state.extend_lease(&authentication, background_lease_deadline_at_ms)?;
            if let Ok(event) = build_control_accepted_event(state, "extend_lease") {
                let _ = outbound.try_send_critical(event);
            }
        }
        ControlRequest::HandoffCommit {
            authentication,
            commit,
        } => {
            state.begin_background_handoff(
                &authentication.execution_id,
                &authentication.lease_token,
                authentication.lease_epoch,
                commit,
            )?;
            if let Ok(event) = build_control_accepted_event(state, "handoff_pending") {
                let _ = outbound.try_send_critical(event);
            }
            state.finish_background_handoff()?;
            if let Ok(event) = build_control_accepted_event(state, "handoff_commit") {
                let _ = outbound.try_send_critical(event);
            }
        }
    }
    Ok(())
}

fn drain_stdin_completions(
    writer: &mut StdinWriter,
    outbound: &mut OrderedOutbound,
    state: &mut BrokerState,
    termination_reason: &mut Option<String>,
) {
    loop {
        if !outbound.has_critical_capacity(1) {
            return;
        }
        let completion = match writer.completions.try_recv() {
            Ok(completion) => completion,
            Err(TryRecvError::Empty) => return,
            Err(TryRecvError::Disconnected) => {
                if writer.pending_operations != 0 {
                    writer.failed = true;
                    writer.pending_bytes = 0;
                    writer.pending_operations = 0;
                    termination_reason
                        .get_or_insert_with(|| "runtime_command_stdin_write_failed".to_string());
                    let _ = state.request_termination();
                }
                return;
            }
        };
        let (id, byte_length, succeeded, request_type, closed) = match completion {
            StdinWriteCompletion::Written { id, byte_length } => {
                (id, byte_length, true, "stdin", false)
            }
            StdinWriteCompletion::Closed { id } => (id, 0, true, "close_stdin", true),
            StdinWriteCompletion::Failed { id, byte_length } => {
                (id, byte_length, false, "stdin", false)
            }
        };
        let completion_valid = id == writer.last_completed_id.saturating_add(1)
            && writer.pending_operations > 0
            && byte_length <= writer.pending_bytes;
        if !completion_valid {
            writer.failed = true;
            writer.pending_bytes = 0;
            writer.pending_operations = 0;
            termination_reason
                .get_or_insert_with(|| "runtime_command_stdin_write_failed".to_string());
            let _ = state.request_termination();
            return;
        }
        writer.last_completed_id = id;
        writer.pending_bytes -= byte_length;
        writer.pending_operations -= 1;
        if closed {
            writer.closed = true;
            writer.requests.take();
        }
        if !succeeded {
            writer.failed = true;
            writer.pending_bytes = 0;
            writer.pending_operations = 0;
            termination_reason
                .get_or_insert_with(|| "runtime_command_stdin_write_failed".to_string());
            let _ = state.request_termination();
            return;
        }
        if !matches!(
            state.ownership,
            OwnershipState::TerminationRequested
                | OwnershipState::Settled
                | OwnershipState::Unknown
        ) {
            let event = match build_control_accepted_event(state, request_type) {
                Ok(event) => event,
                Err(_) => {
                    termination_reason.get_or_insert_with(|| {
                        "runtime_command_stdin_ack_build_failed".to_string()
                    });
                    let _ = state.request_termination();
                    return;
                }
            };
            if !outbound.try_send_critical(event) {
                termination_reason.get_or_insert_with(|| {
                    "runtime_command_stdin_ack_delivery_unavailable".to_string()
                });
                let _ = state.request_termination();
                return;
            }
        }
    }
}

fn authenticate_control(
    state: &BrokerState,
    authentication: &super::ControlAuthentication,
) -> Result<(), BrokerError> {
    state.authenticate(
        &authentication.execution_id,
        &authentication.lease_token,
        authentication.lease_epoch,
    )
}

fn write_handle_all(handle: HANDLE, bytes: &[u8]) -> Result<(), ()> {
    let mut offset = 0_usize;
    while offset < bytes.len() {
        let mut written = 0_u32;
        let length = (bytes.len() - offset).min(u32::MAX as usize) as u32;
        if unsafe {
            WriteFile(
                handle,
                bytes[offset..].as_ptr(),
                length,
                &mut written,
                null_mut(),
            )
        } == 0
            || written == 0
        {
            return Err(());
        }
        offset += written as usize;
    }
    Ok(())
}

fn start_pipe_server(
    pipe_name: String,
) -> Result<(Receiver<PipeMessage>, OutboundSender, Arc<AtomicBool>), &'static str> {
    let (message_tx, message_rx) = mpsc::channel();
    let (outbound_tx, outbound_rx) = outbound_channels(
        super::OUTBOUND_CRITICAL_CAPACITY,
        super::OUTBOUND_OUTPUT_CAPACITY,
    );
    let authenticated = Arc::new(AtomicBool::new(false));
    let (ready_tx, ready_rx) = mpsc::sync_channel(1);
    let pipe_authenticated = Arc::clone(&authenticated);
    thread::spawn(move || {
        pipe_server_loop(
            &pipe_name,
            pipe_authenticated,
            message_tx,
            outbound_rx,
            ready_tx,
        );
    });
    match ready_rx.recv_timeout(Duration::from_secs(5)) {
        Ok(Ok(())) => Ok((message_rx, outbound_tx, authenticated)),
        Ok(Err(reason)) => Err(reason),
        Err(_) => Err("runtime_command_broker_pipe_start_failed"),
    }
}

fn pipe_server_loop(
    pipe_name: &str,
    authenticated: Arc<AtomicBool>,
    messages: mpsc::Sender<PipeMessage>,
    outbound: OutboundReceiver,
    ready: SyncSender<Result<(), &'static str>>,
) {
    const UNAUTHENTICATED_CONNECTION_TIMEOUT: Duration = Duration::from_millis(750);
    const OUTBOUND_BATCH_LIMIT: usize = 32;

    let mut ready = Some(ready);
    let mut pending_write: Option<OutboundFrame> = None;
    loop {
        let pipe = match create_current_user_named_pipe(pipe_name, true) {
            Ok(pipe) => pipe,
            Err(reason) => {
                if let Some(ready) = ready.take() {
                    let _ = ready.send(Err(reason));
                }
                return;
            }
        };
        if let Some(ready) = ready.take() {
            let _ = ready.send(Ok(()));
        }
        let connected_result = unsafe { ConnectNamedPipe(pipe.0, null_mut()) };
        if connected_result == 0 && unsafe { GetLastError() } != ERROR_PIPE_CONNECTED {
            continue;
        }
        authenticated.store(false, Ordering::Release);
        let _ = messages.send(PipeMessage::Connected);
        let connected_at = Instant::now();
        let nonblocking_mode = PIPE_READMODE_BYTE | PIPE_NOWAIT;
        if unsafe { SetNamedPipeHandleState(pipe.0, &nonblocking_mode, null(), null()) } == 0 {
            unsafe {
                DisconnectNamedPipe(pipe.0);
            }
            let _ = messages.send(PipeMessage::Disconnected);
            continue;
        }
        let mut active_write: Option<PendingPipeWrite> = None;

        loop {
            let mut disconnected = false;
            if authenticated.load(Ordering::Acquire) {
                for _ in 0..OUTBOUND_BATCH_LIMIT {
                    if active_write.is_none() {
                        let frame = match pending_write.take() {
                            Some(frame) => frame,
                            None => match outbound.try_recv_ordered() {
                                Ok(frame) => frame,
                                Err(TryRecvError::Empty) => break,
                                Err(TryRecvError::Disconnected) => return,
                            },
                        };
                        active_write = match PendingPipeWrite::new(frame) {
                            Ok(write) => Some(write),
                            Err(frame) => {
                                pending_write = Some(frame);
                                disconnected = true;
                                break;
                            }
                        };
                    }
                    let write = active_write.as_mut().expect("active pipe write");
                    match progress_nonblocking_pipe_write(pipe.0, write) {
                        PipeWriteProgress::Complete => {
                            let write = active_write.take().expect("completed pipe write");
                            outbound.mark_delivered(&write.frame);
                        }
                        PipeWriteProgress::Pending => break,
                        PipeWriteProgress::Disconnected => {
                            let write = active_write.take().expect("disconnected pipe write");
                            pending_write = Some(write.into_frame());
                            disconnected = true;
                            break;
                        }
                    }
                }
            }
            if disconnected {
                break;
            }
            if !authenticated.load(Ordering::Acquire)
                && connected_at.elapsed() >= UNAUTHENTICATED_CONNECTION_TIMEOUT
            {
                break;
            }

            let mut header = [0_u8; 4];
            let mut peeked_bytes = 0_u32;
            let mut available = 0_u32;
            if unsafe {
                PeekNamedPipe(
                    pipe.0,
                    header.as_mut_ptr().cast(),
                    header.len() as u32,
                    &mut peeked_bytes,
                    &mut available,
                    null_mut(),
                )
            } == 0
            {
                break;
            }
            if available >= 4 && peeked_bytes >= 4 {
                let frame_length = u32::from_be_bytes(header) as usize;
                if frame_length == 0 || frame_length > 64 * 1024 {
                    let _ = messages.send(PipeMessage::ProtocolViolation);
                    break;
                }
                if available >= (frame_length + 4) as u32 {
                    match read_framed_pipe_body(pipe.0) {
                        Ok(frame) => {
                            if messages.send(PipeMessage::Frame(frame)).is_err() {
                                return;
                            }
                        }
                        Err(PipeReadError::Invalid) => {
                            let _ = messages.send(PipeMessage::ProtocolViolation);
                            break;
                        }
                        Err(PipeReadError::Disconnected) => break,
                    }
                }
            }
            thread::sleep(Duration::from_millis(2));
        }
        if let Some(write) = active_write.take() {
            pending_write = Some(write.into_frame());
        }
        authenticated.store(false, Ordering::Release);
        unsafe {
            DisconnectNamedPipe(pipe.0);
        }
        let _ = messages.send(PipeMessage::Disconnected);
    }
}

enum PipeReadError {
    Invalid,
    Disconnected,
}

fn read_framed_pipe_body(handle: HANDLE) -> Result<Vec<u8>, PipeReadError> {
    let mut header = [0_u8; 4];
    read_handle_exact(handle, &mut header)?;
    let length = u32::from_be_bytes(header) as usize;
    if length == 0 || length > 64 * 1024 {
        return Err(PipeReadError::Invalid);
    }
    let mut body = vec![0_u8; length];
    read_handle_exact(handle, &mut body)?;
    let mut frame = Vec::with_capacity(length + 4);
    frame.extend_from_slice(&header);
    frame.extend_from_slice(&body);
    Ok(frame)
}

fn read_handle_exact(handle: HANDLE, output: &mut [u8]) -> Result<(), PipeReadError> {
    let mut offset = 0_usize;
    while offset < output.len() {
        let mut read = 0_u32;
        let length = (output.len() - offset).min(u32::MAX as usize) as u32;
        let ok = unsafe {
            ReadFile(
                handle,
                output[offset..].as_mut_ptr(),
                length,
                &mut read,
                null_mut(),
            )
        };
        if ok == 0 || read == 0 {
            let error = unsafe { GetLastError() };
            return if error == ERROR_BROKEN_PIPE {
                Err(PipeReadError::Disconnected)
            } else {
                Err(PipeReadError::Invalid)
            };
        }
        offset += read as usize;
    }
    Ok(())
}

fn progress_nonblocking_pipe_write(
    handle: HANDLE,
    pending: &mut PendingPipeWrite,
) -> PipeWriteProgress {
    if pending.offset >= pending.wire.len() {
        return PipeWriteProgress::Complete;
    }
    let remaining = &pending.wire[pending.offset..];
    let mut written = 0_u32;
    let result = unsafe {
        WriteFile(
            handle,
            remaining.as_ptr(),
            remaining.len().min(u32::MAX as usize) as u32,
            &mut written,
            null_mut(),
        )
    };
    if result != 0 {
        if written == 0 {
            return PipeWriteProgress::Pending;
        }
        pending.offset = pending.offset.saturating_add(written as usize);
        return if pending.offset == pending.wire.len() {
            PipeWriteProgress::Complete
        } else {
            PipeWriteProgress::Pending
        };
    }
    match unsafe { GetLastError() } {
        ERROR_NO_DATA => PipeWriteProgress::Pending,
        ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED => PipeWriteProgress::Disconnected,
        _ => PipeWriteProgress::Disconnected,
    }
}

fn spawn_target(
    input: &BootstrapRequest,
    stream_tx: SyncSender<StreamChunk>,
    authorization_deadline: Option<LaunchAuthorizationDeadline>,
) -> Result<TargetProcess, BrokerLaunchFailure> {
    ensure_launch_authorization_current(authorization_deadline)?;
    let execution_authority = capture_execution_authority(input)?;
    match &input.sandbox_launch {
        SandboxLaunch::HbsNativeWindowsElevated {
            policy_json,
            policy_sha256,
            state_root,
            owner_account,
            runner_path,
            setup_path,
            use_private_desktop,
            offline_proxy_settings,
            ..
        } => spawn_native_windows_target(
            input,
            stream_tx,
            execution_authority,
            policy_json,
            policy_sha256,
            state_root,
            owner_account,
            runner_path,
            setup_path,
            *use_private_desktop,
            offline_proxy_settings,
            authorization_deadline,
        ),
        SandboxLaunch::HbsNativeWindowsUnelevated {
            policy_json,
            policy_sha256,
            use_private_desktop,
        } => spawn_native_windows_unelevated_target(
            input,
            stream_tx,
            execution_authority,
            policy_json,
            policy_sha256,
            *use_private_desktop,
            authorization_deadline,
        ),
        SandboxLaunch::HostProcessContainment | SandboxLaunch::ExplicitHostFullAccess { .. } => {
            spawn_host_target(
                input,
                stream_tx,
                execution_authority,
                authorization_deadline,
            )
            .map_err(Into::into)
        }
    }
}

fn spawn_host_target(
    input: &BootstrapRequest,
    stream_tx: SyncSender<StreamChunk>,
    execution_authority: ExecutionAuthorityGuards,
    authorization_deadline: Option<LaunchAuthorizationDeadline>,
) -> Result<TargetProcess, &'static str> {
    let mut job = create_kill_on_close_job()?;
    let mut attributes = ProcThreadAttributeList::new(2)?;
    let mut local_conpty = None;
    let mut stdin_parent = None;
    let stdout_parent;
    let mut stderr_parent = None;
    let mut inherited_handles = Vec::new();
    let mut inherit_handles = 0;
    let mut creation_flags =
        CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT;
    attributes.set_job_list(vec![job.0])?;
    let mut startup: STARTUPINFOEXW = unsafe { zeroed() };
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    match input.terminal_session {
        TerminalSession::Pipes { stdin_open } => {
            let (stdin_read, stdin_write) = create_inheritable_pipe(false)?;
            let (stdout_read, stdout_write) = create_inheritable_pipe(true)?;
            let (stderr_read, stderr_write) = create_inheritable_pipe(true)?;
            startup.StartupInfo.hStdInput = stdin_read.0;
            startup.StartupInfo.hStdOutput = stdout_write.0;
            startup.StartupInfo.hStdError = stderr_write.0;
            attributes.set_handle_list(vec![stdin_read.0, stdout_write.0, stderr_write.0])?;
            inherited_handles.extend([stdin_read, stdout_write, stderr_write]);
            if stdin_open {
                stdin_parent = Some(stdin_write);
            }
            stdout_parent = stdout_read;
            stderr_parent = Some(stderr_read);
            inherit_handles = 1;
            creation_flags |= CREATE_NO_WINDOW;
        }
        TerminalSession::Conpty { columns, rows } => {
            let size = TerminalSize::new(columns, rows).map_err(|error| error.reason_code)?;
            // Launchers such as Git Bash can pass down an inheritable ignore-Ctrl+C
            // flag. The new user terminal must process its own Ctrl+C normally;
            // reset before creating both its console host and its shell.
            if unsafe { SetConsoleCtrlHandler(None, 0) } == 0 {
                return Err("runtime_command_conpty_control_init_failed");
            }
            // HostOwned is admitted only for the user-terminal Host containment
            // entry. Model commands (including full access) retain system ConPTY.
            let mut conpty = if input.lifetime == super::CommandLifetime::HostOwned {
                ConptyInstance::create_user_terminal(size)
            } else {
                ConptyInstance::create(size)
            }
            .map_err(|error| error.reason_code)?;
            attributes
                .set_pseudoconsole(conpty.raw_handle())
                .map_err(|_| "runtime_command_conpty_attribute_failed")?;
            startup.StartupInfo.hStdInput = INVALID_HANDLE_VALUE;
            startup.StartupInfo.hStdOutput = INVALID_HANDLE_VALUE;
            startup.StartupInfo.hStdError = INVALID_HANDLE_VALUE;
            stdin_parent = Some(Handle(
                conpty
                    .take_input_write()
                    .map_err(|error| error.reason_code)?
                    .into_raw(),
            ));
            stdout_parent = Handle(
                conpty
                    .take_output_read()
                    .map_err(|error| error.reason_code)?
                    .into_raw(),
            );
            local_conpty = Some(conpty);
        }
    }
    startup.lpAttributeList = attributes.as_mut_ptr();

    let executable = to_wide_null(&input.executable_path);
    let command_line = build_windows_command_line(&input.executable_path, &input.argv);
    let mut command_line = to_wide_null(&command_line);
    if command_line.len() > 32_767 {
        return Err("runtime_command_broker_command_line_too_long");
    }
    let cwd = to_wide_null(&input.cwd);
    let environment = build_windows_environment_block(&input.env);
    let mut process_info: PROCESS_INFORMATION = unsafe { zeroed() };
    verify_execution_authority(&execution_authority)?;
    ensure_launch_authorization_current(authorization_deadline)
        .map_err(|error| error.reason_code)?;
    let mut created = unsafe {
        CreateProcessW(
            executable.as_ptr(),
            command_line.as_mut_ptr(),
            null(),
            null(),
            inherit_handles,
            creation_flags,
            environment.as_ptr().cast(),
            cwd.as_ptr(),
            &startup.StartupInfo,
            &mut process_info,
        )
    };
    let mut assign_job_after_create = false;
    let mut _fallback_attributes = None;
    if created == 0 && unsafe { GetLastError() } == ERROR_ACCESS_DENIED {
        // Concurrent MSIX App Execution Alias launches (such as Microsoft Store
        // pwsh.exe) reject PROC_THREAD_ATTRIBUTE_JOB_LIST with ERROR_ACCESS_DENIED
        // while another instance of the package is running, and leave the failed
        // job object tainted (TotalProcesses=1). Create a fresh job and assign
        // the suspended process before ResumeThread.
        job = create_kill_on_close_job()?;
        let mut fallback = ProcThreadAttributeList::new(1)?;
        if let Some(conpty) = local_conpty.as_ref() {
            fallback
                .set_pseudoconsole(conpty.raw_handle())
                .map_err(|_| "runtime_command_conpty_attribute_failed")?;
        } else {
            fallback.set_handle_list(inherited_handles.iter().map(|handle| handle.0).collect())?;
        }
        startup.lpAttributeList = fallback.as_mut_ptr();
        _fallback_attributes = Some(fallback);
        let mut retry_command_line = to_wide_null(&build_windows_command_line(
            &input.executable_path,
            &input.argv,
        ));
        verify_execution_authority(&execution_authority)?;
        ensure_launch_authorization_current(authorization_deadline)
            .map_err(|error| error.reason_code)?;
        created = unsafe {
            CreateProcessW(
                executable.as_ptr(),
                retry_command_line.as_mut_ptr(),
                null(),
                null(),
                inherit_handles,
                creation_flags,
                environment.as_ptr().cast(),
                cwd.as_ptr(),
                &startup.StartupInfo,
                &mut process_info,
            )
        };
        assign_job_after_create = created != 0;
    }
    if created == 0 {
        return Err("runtime_command_broker_spawn_failed");
    }
    let process = Handle(process_info.hProcess);
    let thread_handle = Handle(process_info.hThread);
    if assign_job_after_create && unsafe { AssignProcessToJobObject(job.0, process.0) } == 0 {
        unsafe {
            TerminateJobObject(job.0, 1);
            TerminateProcess(process.0, 1);
            WaitForSingleObject(process.0, 1_000);
        }
        return Err("runtime_command_broker_job_membership_unconfirmed");
    }
    if !process_is_confirmed_in_job(process.0, job.0) || job_active_process_count(job.0) != Ok(1) {
        unsafe {
            TerminateJobObject(job.0, 1);
            TerminateProcess(process.0, 1);
            WaitForSingleObject(process.0, 1_000);
        }
        return Err("runtime_command_broker_job_membership_unconfirmed");
    }
    if let Some(stderr_parent) = stderr_parent {
        start_output_reader(stdout_parent, "stdout", stream_tx.clone());
        start_output_reader(stderr_parent, "stderr", stream_tx);
    } else {
        start_output_reader(stdout_parent, "stdout", stream_tx);
    }
    if let Err(error) = ensure_launch_authorization_current(authorization_deadline) {
        unsafe {
            TerminateJobObject(job.0, 1);
            WaitForSingleObject(process.0, 1_000);
        }
        return Err(error.reason_code);
    }
    if unsafe { ResumeThread(thread_handle.0) } == u32::MAX {
        unsafe {
            TerminateJobObject(job.0, 1);
            WaitForSingleObject(process.0, 1_000);
        }
        return Err("runtime_command_broker_resume_failed".into());
    }
    drop(inherited_handles);
    drop(thread_handle);
    let stdin_writer = match stdin_parent {
        Some(stdin) => start_stdin_writer(stdin, input.terminal_session.is_tty()),
        None => closed_stdin_writer(),
    };
    let sandbox_evidence = match &input.sandbox_launch {
        SandboxLaunch::ExplicitHostFullAccess { policy_sha256 } => {
            Some(SandboxExecutionEvidence::ExplicitHostFullAccess {
                schema_version: FULL_ACCESS_SANDBOX_EVIDENCE_SCHEMA_VERSION,
                policy_sha256: policy_sha256.clone(),
                filesystem_enforcement: "not_enforced".to_string(),
                network_enforcement: "not_enforced".to_string(),
                process_tree_enforcement: "atomic_job_assignment".to_string(),
                job_limit_flags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                atomic_job_membership_reverified: true,
                terminal_session: Some(input.terminal_session),
            })
        }
        SandboxLaunch::HostProcessContainment => None,
        SandboxLaunch::HbsNativeWindowsElevated { .. }
        | SandboxLaunch::HbsNativeWindowsUnelevated { .. } => {
            return Err("runtime_sandbox_launch_dispatch_invalid");
        }
    };
    Ok(TargetProcess {
        job,
        process,
        stdin_writer,
        terminal_session: input.terminal_session,
        local_conpty,
        settlement_policy: TargetSettlementPolicy::WholeJob,
        _execution_authority: execution_authority,
        sandbox_runner_lifetime: None,
        _launch_desktop: None,
        sandbox_evidence,
    })
}

#[allow(clippy::too_many_arguments)]
fn spawn_native_windows_target(
    input: &BootstrapRequest,
    stream_tx: SyncSender<StreamChunk>,
    execution_authority: ExecutionAuthorityGuards,
    policy_json: &str,
    policy_sha256: &str,
    state_root: &str,
    owner_account: &str,
    runner_path: &str,
    setup_path: &str,
    use_private_desktop: bool,
    offline_proxy_settings: &OfflineProxySettings,
    authorization_deadline: Option<LaunchAuthorizationDeadline>,
) -> Result<TargetProcess, BrokerLaunchFailure> {
    let policy = decode_and_validate_policy(policy_json, policy_sha256)
        .map_err(|error| BrokerLaunchFailure::from(error.reason_code))?;
    if input
        .sandbox_policy_root_authorities
        .as_deref()
        .is_some_and(|authorities| {
            !policy.binds_sandbox_policy_root_authorities(authorities, Path::new(&input.cwd))
        })
    {
        return Err(BrokerLaunchFailure::from(
            "runtime_sandbox_policy_root_authority_invalid",
        ));
    }
    let network_access = match policy.network {
        hbs_runtime_command_broker::windows_sandbox::policy::NetworkPolicy::Restricted => {
            "restricted"
        }
        hbs_runtime_command_broker::windows_sandbox::policy::NetworkPolicy::Enabled => "enabled",
    };
    let expected_offline_proxy_settings = offline_proxy_settings_from_environment(&input.env, true);
    if &expected_offline_proxy_settings != offline_proxy_settings {
        return Err(BrokerLaunchFailure::from(
            "runtime_sandbox_offline_proxy_settings_mismatch",
        ));
    }
    let prepared = prepare_sandbox_runtime(&SandboxRuntimePreparationRequest {
        state_root: PathBuf::from(state_root),
        owner_account: owner_account.to_string(),
        setup_executable: PathBuf::from(setup_path),
        runner_executable: PathBuf::from(runner_path),
        command_cwd: PathBuf::from(&input.cwd),
        command_executables: vec![
            PathBuf::from(&input.executable_path),
            PathBuf::from(&input.target_executable_path),
        ],
        command_environment: input.env.clone(),
        policy,
        offline_proxy_settings: offline_proxy_settings.clone(),
        authorization_deadline,
    })
    .map_err(BrokerLaunchFailure::from)?;
    let setup_was_launched = prepared.setup_was_launched;
    let runtime_acl_policy_applied = prepared.runtime_acl_policy_applied;
    let null_device_acl_applied = prepared.null_device_acl_applied;
    let credential_network = prepared.credential_network;
    let base_setup_request = prepared.base_setup_request;

    verify_execution_authority(&execution_authority)?;
    let runner_working_directory = std::path::Path::new(runner_path)
        .parent()
        .ok_or("runtime_sandbox_runner_path_invalid")?
        .to_string_lossy()
        .to_string();
    let mut credential_was_refreshed = false;
    let launched = spawn_elevated_sandbox_target_with_credential_refresh(
        ElevatedSandboxLaunchRequest {
            runner_path: runner_path.to_string(),
            runner_working_directory,
            credential: prepared.credential,
            policy_sha256: policy_sha256.to_string(),
            executable_path: input.executable_path.clone(),
            argv: input.argv.clone(),
            cwd: input.cwd.clone(),
            env: input.env.clone(),
            filesystem_capability_sids: prepared.filesystem_capability_sids,
            additional_restricting_sids: prepared.additional_restricting_sids,
            sandbox_policy_root_authorities: input.sandbox_policy_root_authorities.clone(),
            terminal_session: input.terminal_session,
            use_private_desktop,
            authorization_deadline,
        },
        || {
            verify_execution_authority(&execution_authority).map_err(|reason_code| {
                NativeSandboxError {
                    reason_code,
                    windows_error_code: None,
                    runner_stage: None,
                    target_process_spawn_state: FailedTargetSpawnState::NotStarted,
                    setup_issue_codes: Vec::new(),
                }
            })
        },
        || {
            verify_execution_authority(&execution_authority).map_err(|reason_code| {
                NativeSandboxError {
                    reason_code,
                    windows_error_code: None,
                    runner_stage: None,
                    target_process_spawn_state: FailedTargetSpawnState::NotStarted,
                    setup_issue_codes: Vec::new(),
                }
            })?;
            let credential = refresh_logon_sandbox_credential(
                Path::new(setup_path),
                &base_setup_request,
                credential_network,
                authorization_deadline,
            )?;
            verify_execution_authority(&execution_authority).map_err(|reason_code| {
                NativeSandboxError {
                    reason_code,
                    windows_error_code: None,
                    runner_stage: None,
                    target_process_spawn_state: FailedTargetSpawnState::NotStarted,
                    setup_issue_codes: Vec::new(),
                }
            })?;
            credential_was_refreshed = true;
            Ok(credential)
        },
    )
    .map_err(BrokerLaunchFailure::from)?;

    let stdout_read = Handle(launched.stdout_read.into_raw());
    let stderr_read = Handle(launched.stderr_read.into_raw());
    start_output_reader(stdout_read, "stdout", stream_tx.clone());
    start_output_reader(stderr_read, "stderr", stream_tx);
    let stdin_writer = match launched.stdin_write {
        Some(stdin_write) => start_stdin_writer(
            Handle(stdin_write.into_raw()),
            input.terminal_session.is_tty(),
        ),
        None => closed_stdin_writer(),
    };
    let native_evidence = launched.evidence;
    Ok(TargetProcess {
        job: Handle(launched.job.into_raw()),
        process: Handle(launched.process.into_raw()),
        stdin_writer,
        terminal_session: input.terminal_session,
        local_conpty: None,
        settlement_policy: TargetSettlementPolicy::PreserveDescendantsOnRootExit,
        _execution_authority: execution_authority,
        sandbox_runner_lifetime: Some(launched.lifetime),
        _launch_desktop: None,
        sandbox_evidence: Some(SandboxExecutionEvidence::HbsNativeWindowsElevated {
            schema_version: super::RESTRICTED_SANDBOX_EVIDENCE_SCHEMA_VERSION,
            policy_sha256: native_evidence.policy_sha256,
            network_access: network_access.to_string(),
            filesystem_enforcement: "acl_and_write_restricted_token".to_string(),
            network_enforcement: if network_access == "restricted" {
                "windows_firewall_offline_account"
            } else {
                "online_account"
            }
            .to_string(),
            process_tree_enforcement: "atomic_job_assignment".to_string(),
            setup_deep_readiness_verified: true,
            runtime_acl_policy_applied,
            setup_was_launched: setup_was_launched || credential_was_refreshed,
            runner_process_id: native_evidence.runner_process_id,
            target_process_id: native_evidence.target_process_id,
            runner_account_sid: native_evidence.runner_account_sid,
            restricted_token_flags: native_evidence.restricted_token_flags,
            restricting_sids_sha256: native_evidence.restricting_sids_sha256,
            private_desktop_used: native_evidence.private_desktop_used,
            private_desktop_name: native_evidence.private_desktop_name,
            job_limit_flags: native_evidence.job_limit_flags,
            pipe_client_pid_verified: native_evidence.pipe_client_pid_verified,
            target_token_reverified: native_evidence.target_token_reverified,
            atomic_job_membership_reverified: native_evidence.atomic_job_membership_reverified,
            job_allows_breakaway: true,
            null_device_acl_applied,
            terminal_session: Some(input.terminal_session),
            managed_network_proxy: None,
        }),
    })
}

fn spawn_native_windows_unelevated_target(
    input: &BootstrapRequest,
    stream_tx: SyncSender<StreamChunk>,
    execution_authority: ExecutionAuthorityGuards,
    policy_json: &str,
    policy_sha256: &str,
    use_private_desktop: bool,
    authorization_deadline: Option<LaunchAuthorizationDeadline>,
) -> Result<TargetProcess, BrokerLaunchFailure> {
    let policy = decode_and_validate_policy(policy_json, policy_sha256)
        .map_err(|error| BrokerLaunchFailure::from(error.reason_code))?;
    if input
        .sandbox_policy_root_authorities
        .as_deref()
        .is_some_and(|authorities| {
            !policy.binds_sandbox_policy_root_authorities(authorities, Path::new(&input.cwd))
        })
    {
        return Err(BrokerLaunchFailure::from(
            "runtime_sandbox_policy_root_authority_invalid",
        ));
    }
    let state_root = default_unelevated_sandbox_state_root()?;
    let mut environment = input.env.clone();
    let prepared = prepare_unelevated_sandbox_runtime(
        UnelevatedSandboxPreparationRequest {
            state_root: &state_root,
            command_cwd: Path::new(&input.cwd),
            policy: &policy,
        },
        &mut environment,
    )
    .map_err(BrokerLaunchFailure::from)?;

    let mut pipe_stdio = match input.terminal_session {
        TerminalSession::Pipes { .. } => {
            let (stdin_read, stdin_write) = create_inheritable_pipe(false)?;
            let (stdout_read, stdout_write) = create_inheritable_pipe(true)?;
            let (stderr_read, stderr_write) = create_inheritable_pipe(true)?;
            Some((
                stdin_read,
                stdin_write,
                stdout_read,
                stdout_write,
                stderr_read,
                stderr_write,
            ))
        }
        TerminalSession::Conpty { .. } => None,
    };
    verify_execution_authority(&execution_authority)?;
    let stdio = match pipe_stdio.as_ref() {
        Some((stdin_read, _, _, stdout_write, _, stderr_write)) => UnelevatedSandboxStdio::Pipes {
            stdin_handle: stdin_read.0,
            stdout_handle: stdout_write.0,
            stderr_handle: stderr_write.0,
        },
        None => UnelevatedSandboxStdio::Conpty(
            input
                .terminal_session
                .terminal_size()
                .ok_or("runtime_command_terminal_session_invalid")?,
        ),
    };
    let launched = spawn_prepared_unelevated_process_suspended(UnelevatedSandboxSpawnRequest {
        prepared: &prepared,
        executable_path: &input.executable_path,
        argv: &input.argv,
        cwd: &input.cwd,
        env: &environment,
        stdio,
        use_private_desktop,
        authorization_deadline,
    })
    .map_err(BrokerLaunchFailure::from)?;

    let target_token_evidence = launched.target_token_evidence;
    let private_desktop_used = launched.private_desktop_used;
    let private_desktop_name = launched.private_desktop_name;
    let job_limit_flags = launched.job_limit_flags;
    let atomic_job_active_process_count = launched.atomic_job_active_process_count;
    let mut native = launched.process;
    let target_process_id = native.process_id;
    let mut local_conpty = native.conpty.take();
    let stdin_writer = match pipe_stdio.take() {
        Some((stdin_read, stdin_write, stdout_read, stdout_write, stderr_read, stderr_write)) => {
            start_output_reader(stdout_read, "stdout", stream_tx.clone());
            start_output_reader(stderr_read, "stderr", stream_tx);
            drop(stdin_read);
            drop(stdout_write);
            drop(stderr_write);
            if input.terminal_session.stdin_open() {
                start_stdin_writer(stdin_write, false)
            } else {
                drop(stdin_write);
                closed_stdin_writer()
            }
        }
        None => {
            let conpty = local_conpty
                .as_mut()
                .ok_or("runtime_command_conpty_unavailable")?;
            let stdin_write = Handle(
                conpty
                    .take_input_write()
                    .map_err(BrokerLaunchFailure::from)?
                    .into_raw(),
            );
            let stdout_read = Handle(
                conpty
                    .take_output_read()
                    .map_err(BrokerLaunchFailure::from)?
                    .into_raw(),
            );
            start_output_reader(stdout_read, "stdout", stream_tx);
            start_stdin_writer(stdin_write, true)
        }
    };
    verify_execution_authority(&execution_authority)?;
    if let Err(error) = ensure_launch_authorization_current(authorization_deadline) {
        unsafe {
            TerminateJobObject(native.job.raw(), 1);
            WaitForSingleObject(native.process.raw(), 1_000);
        }
        return Err(BrokerLaunchFailure::from(error));
    }
    if unsafe { ResumeThread(native.thread.raw()) } == u32::MAX {
        unsafe {
            TerminateJobObject(native.job.raw(), 1);
            WaitForSingleObject(native.process.raw(), 1_000);
        }
        return Err("runtime_command_broker_resume_failed".into());
    }
    drop(native.thread);
    let network_access = match prepared.network_access {
        hbs_runtime_command_broker::windows_sandbox::policy::NetworkPolicy::Restricted => {
            "restricted"
        }
        hbs_runtime_command_broker::windows_sandbox::policy::NetworkPolicy::Enabled => "enabled",
    };
    let sandbox_evidence = SandboxExecutionEvidence::HbsNativeWindowsUnelevated {
        schema_version: super::RESTRICTED_SANDBOX_EVIDENCE_SCHEMA_VERSION,
        policy_sha256: prepared.policy_sha256,
        network_access: network_access.to_string(),
        filesystem_enforcement: "capability_acl_and_write_restricted_token".to_string(),
        network_enforcement: if prepared.environment_offline_controls_applied {
            "environment_offline_controls"
        } else {
            "enabled"
        }
        .to_string(),
        process_tree_enforcement: "atomic_job_assignment".to_string(),
        runtime_acl_policy_applied: prepared.runtime_acl_policy_applied,
        null_device_acl_applied: prepared.null_device_acl_applied,
        target_process_id,
        current_user_sid: target_token_evidence.user_sid,
        restricted_token_flags: target_token_evidence.flags,
        restricting_sids_sha256: target_token_evidence.restricting_sids_sha256,
        private_desktop_used,
        private_desktop_name,
        job_limit_flags,
        target_token_reverified: true,
        atomic_job_membership_reverified: atomic_job_active_process_count == 1,
        job_allows_breakaway: true,
        environment_offline_controls_applied: prepared.environment_offline_controls_applied,
        terminal_session: Some(input.terminal_session),
    };
    Ok(TargetProcess {
        job: Handle(native.job.into_raw()),
        process: Handle(native.process.into_raw()),
        stdin_writer,
        terminal_session: input.terminal_session,
        local_conpty,
        settlement_policy: TargetSettlementPolicy::PreserveDescendantsOnRootExit,
        _execution_authority: execution_authority,
        sandbox_runner_lifetime: None,
        _launch_desktop: Some(native.desktop),
        sandbox_evidence: Some(sandbox_evidence),
    })
}

fn default_unelevated_sandbox_state_root() -> Result<PathBuf, &'static str> {
    let app_data = std::env::var_os("LOCALAPPDATA")
        .or_else(|| std::env::var_os("APPDATA"))
        .ok_or("runtime_sandbox_unelevated_state_root_unavailable")?;
    unelevated_sandbox_state_root_for_app_data(Path::new(&app_data))
}

fn unelevated_sandbox_state_root_for_app_data(app_data: &Path) -> Result<PathBuf, &'static str> {
    let state_root = app_data
        .join("HongBaoShu")
        .join("windows-sandbox-unelevated-v1");
    let state_root_text = state_root
        .to_str()
        .ok_or("runtime_sandbox_unelevated_state_root_unavailable")?;
    if !is_safe_windows_absolute_path(state_root_text) {
        return Err("runtime_sandbox_unelevated_state_root_unavailable");
    }
    Ok(state_root)
}

#[cfg(test)]
#[test]
fn default_unelevated_state_root_uses_local_app_data() {
    let state_root =
        unelevated_sandbox_state_root_for_app_data(Path::new(r"C:\Users\owner\AppData\Local"))
            .expect("derive state root");
    assert_eq!(
        state_root,
        PathBuf::from(r"C:\Users\owner\AppData\Local\HongBaoShu\windows-sandbox-unelevated-v1")
    );
}

fn verify_execution_authority(
    execution_authority: &ExecutionAuthorityGuards,
) -> Result<(), &'static str> {
    if let Some(runner) = execution_authority._sandbox_runner.as_ref() {
        runner.verify_unchanged()?;
    }
    if let Some(setup) = execution_authority._sandbox_setup.as_ref() {
        setup.verify_unchanged()?;
    }
    if let Some(roots) = execution_authority._sandbox_policy_roots.as_ref() {
        roots.verify_unchanged()?;
    }
    Ok(())
}

fn capture_execution_authority(
    input: &BootstrapRequest,
) -> Result<ExecutionAuthorityGuards, &'static str> {
    let (sandbox_runner, sandbox_setup) = match &input.sandbox_launch {
        SandboxLaunch::HbsNativeWindowsElevated {
            runner_path,
            expected_runner_identity,
            setup_path,
            expected_setup_identity,
            ..
        } => (
            Some(PinnedExecutionPath::capture_file(
                runner_path,
                expected_runner_identity,
            )?),
            Some(PinnedExecutionPath::capture_file(
                setup_path,
                expected_setup_identity,
            )?),
        ),
        SandboxLaunch::HostProcessContainment
        | SandboxLaunch::ExplicitHostFullAccess { .. }
        | SandboxLaunch::HbsNativeWindowsUnelevated { .. } => (None, None),
    };
    let sandbox_policy_roots = input
        .sandbox_policy_root_authorities
        .as_deref()
        .map(PinnedSandboxPolicyRootAuthorities::capture)
        .transpose()?;
    Ok(ExecutionAuthorityGuards {
        _sandbox_runner: sandbox_runner,
        _sandbox_setup: sandbox_setup,
        _sandbox_policy_roots: sandbox_policy_roots,
    })
}

#[cfg(test)]
pub fn probe_command_approval_file_id_projection() -> bool {
    let legacy_index = 0x002c_0000_0001_0588_u64;
    let mut canonical = [0_u8; 16];
    canonical[..8].copy_from_slice(&legacy_index.to_le_bytes());
    let mut high_64_bit_identity = canonical;
    high_64_bit_identity[8] = 1;
    let mut mismatched_low_64_bits = canonical;
    mismatched_low_64_bits[0] ^= 1;
    strong_file_id_matches_legacy_index(&canonical, legacy_index)
        && !strong_file_id_matches_legacy_index(&high_64_bit_identity, legacy_index)
        && !strong_file_id_matches_legacy_index(&mismatched_low_64_bits, legacy_index)
}

fn create_inheritable_pipe(parent_reads: bool) -> Result<(Handle, Handle), &'static str> {
    let mut security = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: null_mut(),
        bInheritHandle: 1,
    };
    let mut read = Handle::invalid();
    let mut write = Handle::invalid();
    if unsafe { CreatePipe(&mut read.0, &mut write.0, &mut security, 0) } == 0 {
        return Err("runtime_command_broker_stdio_pipe_failed");
    }
    let parent_handle = if parent_reads { read.0 } else { write.0 };
    if unsafe { SetHandleInformation(parent_handle, HANDLE_FLAG_INHERIT, 0) } == 0 {
        return Err("runtime_command_broker_stdio_pipe_failed");
    }
    Ok((read, write))
}

fn start_output_reader(handle: Handle, stream: &'static str, output: SyncSender<StreamChunk>) {
    let raw = handle.into_raw() as usize;
    thread::spawn(move || {
        let mut file = unsafe { File::from_raw_handle(raw as RawHandle) };
        let mut buffer = [0_u8; super::OUTPUT_READ_CHUNK_BYTES];
        loop {
            match file.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(read) => {
                    if output
                        .send(StreamChunk {
                            stream,
                            bytes: buffer[..read].to_vec(),
                        })
                        .is_err()
                    {
                        break;
                    }
                }
            }
        }
    });
}

#[allow(clippy::too_many_arguments)]
fn drain_output(
    input: &Receiver<StreamChunk>,
    outbound: &mut OrderedOutbound,
    state: &mut BrokerState,
    _max_output_bytes: u64,
    output_bytes: &mut u64,
    output_truncated: &mut bool,
    termination_reason: &mut Option<String>,
    target_execution_live: bool,
) -> StreamDrainState {
    if outbound.is_backpressured() {
        return StreamDrainState::Backpressured;
    }
    let started = Instant::now();
    let mut drained_chunks = 0_usize;
    loop {
        let chunk = match input.try_recv() {
            Ok(chunk) => chunk,
            Err(TryRecvError::Empty) => return StreamDrainState::Idle,
            Err(TryRecvError::Disconnected) => return StreamDrainState::Disconnected,
        };
        *output_bytes = output_bytes.saturating_add(chunk.bytes.len() as u64);
        let mut backpressured = false;
        if !chunk.bytes.is_empty() {
            let event = match build_output_event(state, chunk.stream, &chunk.bytes) {
                Ok(event) => event,
                Err(_) => {
                    *output_truncated = true;
                    if target_execution_live {
                        termination_reason.get_or_insert_with(|| {
                            "runtime_command_output_event_build_failed".to_string()
                        });
                        let _ = state.request_termination();
                    }
                    return StreamDrainState::Open;
                }
            };
            if !outbound.try_send_output(event) {
                // The event is retained by OrderedOutbound. Stop consuming
                // the bounded reader channel so target stdout/stderr applies
                // backpressure instead of being dropped or buffered without
                // limit.
                backpressured = true;
            }
        }
        if backpressured {
            return StreamDrainState::Backpressured;
        }
        drained_chunks += 1;
        if drained_chunks >= super::OUTPUT_DRAIN_CHUNK_QUANTUM
            || started.elapsed() >= super::OUTPUT_DRAIN_TIME_QUANTUM
        {
            return StreamDrainState::Open;
        }
    }
}

#[cfg(test)]
pub fn probe_job_authority() -> bool {
    let Ok(job) = create_kill_on_close_job() else {
        return false;
    };
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    let queried = unsafe {
        QueryInformationJobObject(
            job.0,
            JobObjectExtendedLimitInformation,
            (&mut limits as *mut JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            null_mut(),
        )
    };
    let flags = limits.BasicLimitInformation.LimitFlags;
    queried != 0
        && flags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE == JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        && flags & JOB_OBJECT_LIMIT_BREAKAWAY_OK == 0
}

#[cfg(test)]
pub fn probe_serialized_job_lifecycle() -> bool {
    for _ in 0..128 {
        let lifecycle = Arc::new(Mutex::new(JobLifecycleDecision::Contained));
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let preserve_lifecycle = Arc::clone(&lifecycle);
        let preserve_barrier = Arc::clone(&barrier);
        let preserve = thread::spawn(move || {
            preserve_barrier.wait();
            commit_descendant_preservation(&preserve_lifecycle, || {
                thread::yield_now();
                Ok(())
            })
        });
        let terminate_lifecycle = Arc::clone(&lifecycle);
        let terminate = thread::spawn(move || {
            barrier.wait();
            commit_job_termination(&terminate_lifecycle)
        });
        let Ok(preserve) = preserve.join() else {
            return false;
        };
        let Ok(terminate) = terminate.join() else {
            return false;
        };
        let Ok(final_decision) = job_lifecycle_decision(&lifecycle) else {
            return false;
        };
        let consistent = match final_decision {
            JobLifecycleDecision::DescendantsPreserved => {
                preserve == Ok(DescendantPreservationCommit::Preserved) && terminate == Ok(false)
            }
            JobLifecycleDecision::TerminationCommitted => {
                preserve == Ok(DescendantPreservationCommit::TerminationAlreadyCommitted)
                    && terminate == Ok(true)
            }
            JobLifecycleDecision::Contained => false,
        };
        if !consistent {
            return false;
        }
    }

    let failed_lifecycle = Mutex::new(JobLifecycleDecision::Contained);
    commit_descendant_preservation(&failed_lifecycle, || Err("probe_preserve_failed"))
        == Err("probe_preserve_failed")
        && job_lifecycle_decision(&failed_lifecycle)
            == Ok(JobLifecycleDecision::TerminationCommitted)
}

#[cfg(test)]
pub fn probe_root_output_capture_cutoff(input: &BootstrapRequest) -> bool {
    let mut capture = RootOutputCapture {
        deadline: Some(Instant::now()),
        frozen: false,
        stream_disconnected: false,
    };
    let mut truncated = false;
    capture.observe_drain(StreamDrainState::Open, Instant::now(), &mut truncated);
    if capture.should_drain() || !capture.settled() || !capture.incomplete() || !truncated {
        return false;
    }

    let mut disconnected = RootOutputCapture {
        deadline: Some(Instant::now() + Duration::from_secs(1)),
        frozen: false,
        stream_disconnected: false,
    };
    let mut disconnected_truncated = false;
    disconnected.observe_drain(
        StreamDrainState::Disconnected,
        Instant::now(),
        &mut disconnected_truncated,
    );
    if !(disconnected.settled()
        && !disconnected.incomplete()
        && !disconnected_truncated
        && disconnected.should_drain())
    {
        return false;
    }

    let queued_chunks = super::OUTPUT_DRAIN_CHUNK_QUANTUM + 2;
    let (stream_tx, stream_rx) = mpsc::sync_channel(queued_chunks + 1);
    for _ in 0..queued_chunks {
        if stream_tx
            .try_send(StreamChunk {
                stream: "stdout",
                bytes: vec![b'x'],
            })
            .is_err()
        {
            return false;
        }
    }
    let (outbound_tx, _outbound_rx) = outbound_channels(1, queued_chunks + 1);
    let mut outbound = OrderedOutbound::new(outbound_tx);
    let mut state = BrokerState::from_bootstrap(input);
    if state.observe_target_started().is_err() {
        return false;
    }
    let mut output_bytes = 0;
    let mut queued_truncated = false;
    let mut termination_reason = None;
    let drain_state = drain_output(
        &stream_rx,
        &mut outbound,
        &mut state,
        queued_chunks as u64 + 1,
        &mut output_bytes,
        &mut queued_truncated,
        &mut termination_reason,
        false,
    );
    if drain_state != StreamDrainState::Open
        || output_bytes == 0
        || output_bytes > super::OUTPUT_DRAIN_CHUNK_QUANTUM as u64
        || termination_reason.is_some()
    {
        return false;
    }
    // The production drain is bounded by both chunk count and elapsed time.
    // Under a busy parallel test runner the time quantum may win before the
    // chunk quantum, so bind the freeze assertion to the actual bounded pass.
    let bounded_output_bytes = output_bytes;

    let mut queued_capture = RootOutputCapture {
        deadline: Some(Instant::now()),
        frozen: false,
        stream_disconnected: false,
    };
    queued_capture.observe_drain(drain_state, Instant::now(), &mut queued_truncated);
    if queued_capture.should_drain() || !queued_capture.settled() || !queued_truncated {
        return false;
    }
    if stream_tx
        .try_send(StreamChunk {
            stream: "stdout",
            bytes: vec![b'y'],
        })
        .is_err()
    {
        return false;
    }

    // Once the cutoff freezes capture, already queued and newly produced
    // descendant bytes remain unread rather than extending settlement.
    stream_rx.try_recv().is_ok() && output_bytes == bounded_output_bytes
}

#[cfg(test)]
pub fn probe_current_user_named_pipe() -> bool {
    let pipe_name = format!(
        r"\\.\pipe\hbs-runtime-command-broker-probe-{}-{}",
        std::process::id(),
        current_time_ms(),
    );
    create_current_user_named_pipe(&pipe_name, true).is_ok()
}

#[cfg(test)]
pub fn probe_atomic_suspended_target_job_assignment() -> bool {
    let Ok(job) = create_kill_on_close_job() else {
        return false;
    };
    let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
    let executable = format!("{system_root}\\System32\\cmd.exe");
    let executable_wide = to_wide_null(&executable);
    let command_line = super::build_windows_command_line(
        &executable,
        &[
            "/d".to_string(),
            "/s".to_string(),
            "/c".to_string(),
            "exit 0".to_string(),
        ],
    );
    let mut command_line_wide = to_wide_null(&command_line);
    let mut attributes = match ProcThreadAttributeList::new(1) {
        Ok(attributes) => attributes,
        Err(_) => return false,
    };
    if attributes.set_job_list(vec![job.0]).is_err() {
        return false;
    }
    let mut startup: STARTUPINFOEXW = unsafe { zeroed() };
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.lpAttributeList = attributes.as_mut_ptr();
    let mut process_info: PROCESS_INFORMATION = unsafe { zeroed() };
    let created = unsafe {
        CreateProcessW(
            executable_wide.as_ptr(),
            command_line_wide.as_mut_ptr(),
            null(),
            null(),
            0,
            CREATE_SUSPENDED | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
            null(),
            null(),
            &startup.StartupInfo,
            &mut process_info,
        )
    };
    if created == 0 {
        return false;
    }
    let process = Handle(process_info.hProcess);
    let thread = Handle(process_info.hThread);
    if !process_is_confirmed_in_job(process.0, job.0) || job_active_process_count(job.0) != Ok(1) {
        unsafe {
            TerminateJobObject(job.0, 1);
            TerminateProcess(process.0, 1);
        }
        return false;
    }
    if unsafe { ResumeThread(thread.0) } == u32::MAX {
        unsafe {
            TerminateJobObject(job.0, 1);
        }
        return false;
    }
    if unsafe { WaitForSingleObject(process.0, 5_000) } != WAIT_OBJECT_0 {
        unsafe {
            TerminateJobObject(job.0, 1);
        }
        return false;
    }
    let mut exit_code = u32::MAX;
    unsafe { GetExitCodeProcess(process.0, &mut exit_code) != 0 && exit_code == 0 }
}

#[cfg(test)]
pub fn probe_target_stdio_under_job() -> bool {
    let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
    let executable = format!("{system_root}\\System32\\cmd.exe");
    let path_directory = format!("{system_root}\\System32");
    let temp = std::env::temp_dir().to_string_lossy().to_string();
    let input = BootstrapRequest {
        lifetime: super::CommandLifetime::Bounded,
        schema_version: super::BROKER_BOOTSTRAP_SCHEMA_VERSION,
        execution_id: "runtime-execution-native-stdio-probe".to_string(),
        command_id: "runtime-command-native-stdio-probe".to_string(),
        lease_token: [7; 32],
        lease_epoch: 1,
        pipe_name: r"\\.\pipe\hbs-runtime-command-broker-native-stdio-probe".to_string(),
        executable_path: executable.clone(),
        target_executable_path: executable,
        argv: vec![
            "/d".to_string(),
            "/s".to_string(),
            "/c".to_string(),
            "echo broker-stdio-ok".to_string(),
        ],
        cwd: temp.clone(),
        sandbox_launch: SandboxLaunch::HostProcessContainment,
        terminal_session: TerminalSession::Pipes { stdin_open: false },
        env: std::collections::BTreeMap::from([
            ("SystemRoot".to_string(), system_root),
            ("Path".to_string(), path_directory),
        ]),
        startup_deadline_at_ms: current_time_ms() + 10_000,
        authorization_expires_at_ms: None,
        authorization_expires_at_uptime_ms: None,
        sandbox_policy_root_authorities: None,
        foreground_timeout_ms: 10_000,
        background_lease_ms: 10_000,
        hard_safety_timeout_ms: 10_000,
        max_output_bytes: 4096,
        receipt_path: format!("{temp}\\hbs-runtime-command-broker-native-stdio-probe.json"),
    };
    let (output_tx, output_rx) = mpsc::sync_channel(16);
    let target = match spawn_target(&input, output_tx, None) {
        Ok(target) => target,
        Err(error) => {
            eprintln!("native stdio probe spawn failed: {error}");
            return false;
        }
    };
    if unsafe { WaitForSingleObject(target.process.0, 5_000) } != WAIT_OBJECT_0 {
        return false;
    }
    let mut output = Vec::new();
    while let Ok(chunk) = output_rx.recv_timeout(Duration::from_millis(100)) {
        output.extend_from_slice(&chunk.bytes);
    }
    String::from_utf8_lossy(&output).contains("broker-stdio-ok")
}

#[cfg(test)]
pub fn probe_entire_job_tree_settlement() -> bool {
    let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
    let executable = format!("{system_root}\\System32\\cmd.exe");
    let ping = format!("{system_root}\\System32\\ping.exe");
    let path_directory = format!("{system_root}\\System32");
    let temp = std::env::temp_dir().to_string_lossy().to_string();
    let input = BootstrapRequest {
        lifetime: super::CommandLifetime::Bounded,
        schema_version: super::BROKER_BOOTSTRAP_SCHEMA_VERSION,
        execution_id: "runtime-execution-native-job-tree-probe".to_string(),
        command_id: "runtime-command-native-job-tree-probe".to_string(),
        lease_token: [11; 32],
        lease_epoch: 1,
        pipe_name: r"\\.\pipe\hbs-runtime-command-broker-native-job-tree-probe".to_string(),
        executable_path: executable.clone(),
        target_executable_path: executable,
        argv: vec![
            "/d".to_string(),
            "/s".to_string(),
            "/c".to_string(),
            format!("start /b {ping} -n 3 127.0.0.1 >nul & exit /b 0"),
        ],
        cwd: temp.clone(),
        sandbox_launch: SandboxLaunch::HostProcessContainment,
        terminal_session: TerminalSession::Pipes { stdin_open: false },
        env: std::collections::BTreeMap::from([
            ("SystemRoot".to_string(), system_root),
            ("Path".to_string(), path_directory),
        ]),
        startup_deadline_at_ms: current_time_ms() + 15_000,
        authorization_expires_at_ms: None,
        authorization_expires_at_uptime_ms: None,
        sandbox_policy_root_authorities: None,
        foreground_timeout_ms: 15_000,
        background_lease_ms: 15_000,
        hard_safety_timeout_ms: 15_000,
        max_output_bytes: 4096,
        receipt_path: format!("{temp}\\hbs-runtime-command-broker-native-job-tree-probe.json"),
    };
    let (output_tx, _output_rx) = mpsc::sync_channel(16);
    let target = match spawn_target(&input, output_tx, None) {
        Ok(target) => target,
        Err(error) => {
            eprintln!("native job-tree probe spawn failed: {error}");
            return false;
        }
    };
    if unsafe { WaitForSingleObject(target.process.0, 5_000) } != WAIT_OBJECT_0 {
        return false;
    }
    let initial_active = job_active_process_count(target.job.0);
    if !matches!(initial_active, Ok(active) if active > 0) {
        return false;
    }
    let deadline = Instant::now() + Duration::from_secs(8);
    while Instant::now() < deadline {
        match job_active_process_count(target.job.0) {
            Ok(0) => return true,
            Ok(_) => thread::sleep(Duration::from_millis(10)),
            Err(_) => return false,
        }
    }
    false
}

#[cfg(test)]
pub fn probe_named_pipe_duplex() -> bool {
    use std::io::Write as _;

    let pipe_name = format!(
        r"\\.\pipe\hbs-runtime-command-broker-duplex-probe-{}-{}",
        std::process::id(),
        current_time_ms(),
    );
    let Ok((messages, outbound, authenticated)) = start_pipe_server(pipe_name.clone()) else {
        return false;
    };
    let mut client = match std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&pipe_name)
    {
        Ok(client) => client,
        Err(_) => return false,
    };
    let request_body = br#"{"type":"probe"}"#;
    let mut request = Vec::new();
    request.extend_from_slice(&(request_body.len() as u32).to_be_bytes());
    request.extend_from_slice(request_body);
    if client.write_all(&request).is_err() {
        return false;
    }
    let mut observed_frame = false;
    for _ in 0..4 {
        match messages.recv_timeout(Duration::from_secs(1)) {
            Ok(PipeMessage::Frame(frame)) => {
                observed_frame = frame.get(4..) == Some(request_body.as_slice());
                authenticated.store(observed_frame, Ordering::Release);
                break;
            }
            Ok(_) => continue,
            Err(_) => return false,
        }
    }
    if !observed_frame
        || outbound
            .try_send_critical(br#"{"type":"probe_ok"}"#.to_vec())
            .is_err()
    {
        return false;
    }
    let mut header = [0_u8; 4];
    if client.read_exact(&mut header).is_err() {
        return false;
    }
    let mut body = vec![0_u8; u32::from_be_bytes(header) as usize];
    client.read_exact(&mut body).is_ok() && body == br#"{"type":"probe_ok"}"#
}

#[cfg(test)]
pub fn probe_pipe_control_during_blocked_output() -> bool {
    use std::io::Write as _;

    let pipe_name = format!(
        r"\\.\pipe\hbs-runtime-command-broker-backpressure-probe-{}-{}",
        std::process::id(),
        current_time_ms(),
    );
    let Ok((messages, outbound, authenticated)) = start_pipe_server(pipe_name.clone()) else {
        return false;
    };
    let mut client = match std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&pipe_name)
    {
        Ok(client) => client,
        Err(_) => return false,
    };
    let hello = br#"{"type":"backpressure-hello"}"#;
    let mut frame = Vec::with_capacity(hello.len() + 4);
    frame.extend_from_slice(&(hello.len() as u32).to_be_bytes());
    frame.extend_from_slice(hello);
    if client.write_all(&frame).is_err() {
        return false;
    }
    let hello_deadline = Instant::now() + Duration::from_secs(2);
    let hello_observed = loop {
        if Instant::now() >= hello_deadline {
            break false;
        }
        match messages.recv_timeout(Duration::from_millis(50)) {
            Ok(PipeMessage::Frame(observed)) if observed.get(4..) == Some(hello.as_slice()) => {
                break true;
            }
            Ok(_) | Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => break false,
        }
    };
    if !hello_observed {
        return false;
    }
    authenticated.store(true, Ordering::Release);
    let large_frame = vec![b'x'; 60 * 1024];
    for _ in 0..4 {
        if outbound.try_send_critical(large_frame.clone()).is_err() {
            return false;
        }
    }
    thread::sleep(Duration::from_millis(100));

    let cancel = br#"{"type":"cancel-while-output-paused"}"#;
    let mut cancel_frame = Vec::with_capacity(cancel.len() + 4);
    cancel_frame.extend_from_slice(&(cancel.len() as u32).to_be_bytes());
    cancel_frame.extend_from_slice(cancel);
    if client.write_all(&cancel_frame).is_err() {
        return false;
    }
    let cancel_deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if Instant::now() >= cancel_deadline {
            break false;
        }
        match messages.recv_timeout(Duration::from_millis(50)) {
            Ok(PipeMessage::Frame(observed)) if observed.get(4..) == Some(cancel.as_slice()) => {
                break true;
            }
            Ok(_) | Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => break false,
        }
    }
}

#[cfg(test)]
pub fn probe_named_pipe_authentication_gate() -> bool {
    use std::io::{Read as _, Write as _};
    use std::os::windows::io::AsRawHandle as _;

    let pipe_name = format!(
        r"\\.\pipe\hbs-runtime-command-broker-auth-probe-{}-{}",
        std::process::id(),
        current_time_ms(),
    );
    let Ok((messages, outbound, authenticated)) = start_pipe_server(pipe_name.clone()) else {
        return false;
    };
    let secret = br#"{"type":"terminal","reasonCode":"secret"}"#.to_vec();
    if outbound.try_send_critical(secret.clone()).is_err() {
        return false;
    }
    let attacker = match std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&pipe_name)
    {
        Ok(client) => client,
        Err(_) => return false,
    };
    thread::sleep(Duration::from_millis(100));
    let mut available = 0_u32;
    if unsafe {
        PeekNamedPipe(
            attacker.as_raw_handle() as HANDLE,
            null_mut(),
            0,
            null_mut(),
            &mut available,
            null_mut(),
        )
    } == 0
        || available != 0
    {
        return false;
    }

    let reconnect_deadline = Instant::now() + Duration::from_secs(2);
    let mut legitimate = loop {
        match std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&pipe_name)
        {
            Ok(client) => break client,
            Err(_) if Instant::now() < reconnect_deadline => {
                thread::sleep(Duration::from_millis(20));
            }
            Err(_) => return false,
        }
    };
    let request_body = br#"{"type":"probe-authenticated"}"#;
    let mut request = Vec::with_capacity(request_body.len() + 4);
    request.extend_from_slice(&(request_body.len() as u32).to_be_bytes());
    request.extend_from_slice(request_body);
    if legitimate.write_all(&request).is_err() {
        return false;
    }
    let message_deadline = Instant::now() + Duration::from_secs(2);
    let observed_frame = loop {
        if Instant::now() >= message_deadline {
            break false;
        }
        match messages.recv_timeout(Duration::from_millis(100)) {
            Ok(PipeMessage::Frame(frame)) if frame.get(4..) == Some(request_body.as_slice()) => {
                break true;
            }
            Ok(_) | Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => break false,
        }
    };
    if !observed_frame {
        return false;
    }
    authenticated.store(true, Ordering::Release);
    let receive_deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let mut received = 0_u32;
        let peeked = unsafe {
            PeekNamedPipe(
                legitimate.as_raw_handle() as HANDLE,
                null_mut(),
                0,
                null_mut(),
                &mut received,
                null_mut(),
            )
        };
        if peeked == 0 {
            return false;
        }
        if received >= 4 {
            break;
        }
        if Instant::now() >= receive_deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(5));
    }
    let mut header = [0_u8; 4];
    if legitimate.read_exact(&mut header).is_err() {
        return false;
    }
    let mut body = vec![0_u8; u32::from_be_bytes(header) as usize];
    legitimate.read_exact(&mut body).is_ok() && body == secret
}

#[cfg(test)]
pub fn probe_critical_outbound_reservation_preserves_order() -> bool {
    let (outbound, input) = outbound_channels(1, 1);
    outbound.try_send_output(b"output".to_vec()).is_ok()
        && outbound.try_send_output(b"overflow".to_vec()).is_err()
        && outbound.try_send_critical(b"terminal".to_vec()).is_ok()
        && input.try_recv_body_ordered() == Ok(b"output".to_vec())
        && input.try_recv_body_ordered() == Ok(b"terminal".to_vec())
}

#[cfg(test)]
fn output_probe_state(deadline: Instant) -> BrokerState {
    let lease_token = [23_u8; 32];
    let deadline_at_ms = current_time_ms().saturating_add(60_000);
    BrokerState {
        lifetime: super::CommandLifetime::Bounded,
        execution_id: "runtime-execution-output-probe".to_string(),
        command_id: "runtime-command-output-probe".to_string(),
        lease_token,
        lease_token_hash: super::hex_lower(&super::sha256(&lease_token)),
        lease_epoch: 1,
        control_version: 2,
        startup_deadline: deadline,
        startup_deadline_at_ms: deadline_at_ms,
        foreground_timeout_ms: 60_000,
        background_lease_ms: 60_000,
        hard_safety_timeout_ms: 60_000,
        foreground_deadline: Some(deadline),
        foreground_deadline_at_ms: Some(deadline_at_ms),
        hard_safety_deadline: Some(deadline),
        hard_safety_deadline_at_ms: Some(deadline_at_ms),
        background_lease_deadline: None,
        background_lease_deadline_at_ms: None,
        broker_event_sequence: 0,
        target_process_spawn_state: "started".to_string(),
        observation: "target_spawn_observed".to_string(),
        ownership: OwnershipState::ForegroundOwned,
        handoff: None,
        sandbox_evidence: None,
    }
}

#[cfg(test)]
fn drain_probe_receiver(
    receiver: &OutboundReceiver,
    received: &mut Vec<u8>,
    event_types: &mut Vec<String>,
    terminal_output_bytes: &mut Option<u64>,
) -> bool {
    loop {
        let body = match receiver.try_recv_body_ordered() {
            Ok(body) => body,
            Err(TryRecvError::Empty) => return true,
            Err(TryRecvError::Disconnected) => return false,
        };
        let Ok(event) = serde_json::from_slice::<serde_json::Value>(&body) else {
            return false;
        };
        let Some(event_type) = event.get("type").and_then(|value| value.as_str()) else {
            return false;
        };
        event_types.push(event_type.to_string());
        if event_type == "output" {
            let Some(encoded) = event.get("chunkBase64").and_then(|value| value.as_str()) else {
                return false;
            };
            let Ok(bytes) = super::decode_base64_standard(encoded) else {
                return false;
            };
            received.extend_from_slice(&bytes);
        } else if event_type == "terminal" {
            *terminal_output_bytes = event.get("outputBytes").and_then(|value| value.as_u64());
        }
    }
}

#[cfg(test)]
pub fn probe_paused_consumer_preserves_output_and_terminal_order() -> bool {
    let expected = (0..(2 * 1024 * 1024 + 317))
        .map(|index| (index % 251) as u8)
        .collect::<Vec<_>>();
    let producer_bytes = expected.clone();
    let (stream_tx, stream_rx) = mpsc::sync_channel(128);
    let producer_done = Arc::new(AtomicBool::new(false));
    let producer_finished = Arc::clone(&producer_done);
    thread::spawn(move || {
        for chunk in producer_bytes.chunks(super::OUTPUT_READ_CHUNK_BYTES) {
            if stream_tx
                .send(StreamChunk {
                    stream: "stdout",
                    bytes: chunk.to_vec(),
                })
                .is_err()
            {
                return;
            }
        }
        producer_finished.store(true, Ordering::Release);
    });

    let (sender, receiver) = outbound_channels(
        super::OUTBOUND_CRITICAL_CAPACITY,
        super::OUTBOUND_OUTPUT_CAPACITY,
    );
    let mut outbound = OrderedOutbound::new(sender);
    let mut state = output_probe_state(Instant::now() + Duration::from_secs(30));
    let mut output_bytes = 0_u64;
    let mut output_truncated = false;
    let mut termination_reason = None;
    let pause_deadline = Instant::now() + Duration::from_secs(3);
    while !outbound.is_backpressured() && Instant::now() < pause_deadline {
        let _ = drain_output(
            &stream_rx,
            &mut outbound,
            &mut state,
            u64::MAX,
            &mut output_bytes,
            &mut output_truncated,
            &mut termination_reason,
            true,
        );
        thread::yield_now();
    }
    if !outbound.is_backpressured()
        || output_bytes <= 1024 * 1024
        || producer_done.load(Ordering::Acquire)
    {
        return false;
    }

    let mut received = Vec::with_capacity(expected.len());
    let mut event_types = Vec::new();
    let mut terminal_output_bytes = None;
    let resume_deadline = Instant::now() + Duration::from_secs(10);
    let mut stream_disconnected = false;
    while Instant::now() < resume_deadline {
        if !drain_probe_receiver(
            &receiver,
            &mut received,
            &mut event_types,
            &mut terminal_output_bytes,
        ) {
            return false;
        }
        outbound.flush();
        if drain_output(
            &stream_rx,
            &mut outbound,
            &mut state,
            u64::MAX,
            &mut output_bytes,
            &mut output_truncated,
            &mut termination_reason,
            true,
        ) == StreamDrainState::Disconnected
        {
            stream_disconnected = true;
        }
        if stream_disconnected && outbound.pending_count() == 0 {
            break;
        }
        thread::yield_now();
    }
    if !stream_disconnected
        || outbound.pending_count() != 0
        || !producer_done.load(Ordering::Acquire)
        || output_bytes != expected.len() as u64
        || output_truncated
        || termination_reason.is_some()
    {
        return false;
    }

    if state.mark_settled().is_err() {
        return false;
    }
    let outcome = TerminalOutcome {
        broker_event_sequence: state.broker_event_sequence.saturating_add(1),
        target_process_spawn_state: "started".to_string(),
        final_state_known: true,
        reason_code: "runtime_command_completed".to_string(),
        windows_error_code: None,
        runner_stage: None,
        setup_issue_codes: Vec::new(),
        exit_code: Some(0),
        signal: None,
        output_bytes,
        output_truncated,
        observed_at_ms: current_time_ms(),
    };
    let Ok(terminal) = build_terminal_event(&mut state, &outcome) else {
        return false;
    };
    if !outbound.try_send_critical(terminal) {
        return false;
    }
    let terminal_deadline = Instant::now() + Duration::from_secs(2);
    while outbound.pending_count() != 0 && Instant::now() < terminal_deadline {
        outbound.flush();
        if !drain_probe_receiver(
            &receiver,
            &mut received,
            &mut event_types,
            &mut terminal_output_bytes,
        ) {
            return false;
        }
        thread::yield_now();
    }
    drain_probe_receiver(
        &receiver,
        &mut received,
        &mut event_types,
        &mut terminal_output_bytes,
    ) && outbound.pending_count() == 0
        && received == expected
        && terminal_output_bytes == Some(expected.len() as u64)
        && event_types.last().is_some_and(|event| event == "terminal")
        && event_types
            .iter()
            .filter(|event| *event == "terminal")
            .count()
            == 1
}

#[cfg(test)]
pub fn probe_output_low_latency_drain_and_timeout() -> bool {
    let (stream_tx, stream_rx) = mpsc::sync_channel(4);
    let (sender, receiver) = outbound_channels(2, 2);
    let mut outbound = OrderedOutbound::new(sender);
    let mut state = output_probe_state(Instant::now() + Duration::from_secs(30));
    let mut output_bytes = 0_u64;
    let mut output_truncated = false;
    let mut termination_reason = None;
    let started = Instant::now();
    if stream_tx
        .send(StreamChunk {
            stream: "stdout",
            bytes: b"first-byte".to_vec(),
        })
        .is_err()
    {
        return false;
    }
    let _ = drain_output(
        &stream_rx,
        &mut outbound,
        &mut state,
        5,
        &mut output_bytes,
        &mut output_truncated,
        &mut termination_reason,
        true,
    );
    let low_latency =
        started.elapsed() < Duration::from_millis(100) && receiver.try_recv_body_ordered().is_ok();
    let timed_out_state = output_probe_state(Instant::now());
    let (post_root_tx, post_root_rx) = mpsc::sync_channel(1);
    let (post_root_sender, _post_root_receiver) = outbound_channels(2, 2);
    let mut post_root_outbound = OrderedOutbound::new(post_root_sender);
    let mut post_root_state = output_probe_state(Instant::now() + Duration::from_secs(30));
    let mut post_root_output_bytes = 0_u64;
    let mut post_root_output_truncated = false;
    let mut post_root_termination_reason = None;
    if post_root_tx
        .send(StreamChunk {
            stream: "stdout",
            bytes: b"post-root-output".to_vec(),
        })
        .is_err()
    {
        return false;
    }
    let _ = drain_output(
        &post_root_rx,
        &mut post_root_outbound,
        &mut post_root_state,
        5,
        &mut post_root_output_bytes,
        &mut post_root_output_truncated,
        &mut post_root_termination_reason,
        false,
    );
    low_latency
        && output_bytes == 10
        && !output_truncated
        && termination_reason.is_none()
        && state.ownership == OwnershipState::ForegroundOwned
        && post_root_output_bytes == 16
        && !post_root_output_truncated
        && post_root_termination_reason.is_none()
        && post_root_state.ownership == OwnershipState::ForegroundOwned
        && termination_trigger(&timed_out_state, true, Instant::now())
            == Some(TerminationTrigger::HardSafetyDeadlineExceeded)
}

#[cfg(test)]
// Cross the historical accumulated-output limit while keeping the probe fast.
const SUSTAINED_OUTPUT_PROBE_LEGACY_LIMIT_BYTES: u64 =
    (super::OUTBOUND_OUTPUT_CAPACITY * super::OUTPUT_READ_CHUNK_BYTES) as u64;

#[cfg(test)]
fn spawn_sustained_output_probe_target() -> Result<(TargetProcess, Receiver<StreamChunk>), String> {
    let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
    let path_directory = format!("{system_root}\\System32");
    let executable = format!("{path_directory}\\cmd.exe");
    let temp = std::env::temp_dir().to_string_lossy().to_string();
    let input = BootstrapRequest {
        lifetime: super::CommandLifetime::Bounded,
        schema_version: super::BROKER_BOOTSTRAP_SCHEMA_VERSION,
        execution_id: "runtime-execution-sustained-output-probe".to_string(),
        command_id: "runtime-command-sustained-output-probe".to_string(),
        lease_token: [37; 32],
        lease_epoch: 1,
        pipe_name: r"\\.\pipe\hbs-runtime-command-broker-sustained-output-probe".to_string(),
        executable_path: executable.clone(),
        target_executable_path: executable,
        argv: vec![
            "/d".to_string(),
            "/q".to_string(),
            "/a".to_string(),
            "/e:on".to_string(),
            "/v:off".to_string(),
            "/s".to_string(),
            "/c".to_string(),
            format!("for /L %i in (1,1,2048) do @echo {}", "x".repeat(1024)),
        ],
        cwd: temp.clone(),
        sandbox_launch: SandboxLaunch::HostProcessContainment,
        terminal_session: TerminalSession::Pipes { stdin_open: false },
        env: std::collections::BTreeMap::from([
            ("SystemRoot".to_string(), system_root),
            ("Path".to_string(), path_directory),
        ]),
        startup_deadline_at_ms: current_time_ms() + 30_000,
        authorization_expires_at_ms: None,
        authorization_expires_at_uptime_ms: None,
        sandbox_policy_root_authorities: None,
        foreground_timeout_ms: 30_000,
        background_lease_ms: 30_000,
        hard_safety_timeout_ms: 30_000,
        max_output_bytes: SUSTAINED_OUTPUT_PROBE_LEGACY_LIMIT_BYTES,
        receipt_path: format!("{temp}\\hbs-runtime-command-broker-sustained-output-probe.json"),
    };
    let (stream_tx, stream_rx) = mpsc::sync_channel(128);
    spawn_target(&input, stream_tx, None)
        .map(|target| (target, stream_rx))
        .map_err(|failure| {
            format!(
                "failed to spawn sustained output target: reason_code={}, windows_error_code={:?}, setup_issue_codes={:?}",
                failure.reason_code, failure.windows_error_code, failure.setup_issue_codes
            )
        })
}

#[cfg(test)]
fn drain_sustained_output_probe_receiver(
    receiver: &OutboundReceiver,
    last_event_type: &mut Option<String>,
    output_events: &mut usize,
    terminal_events: &mut usize,
    terminal_reason: &mut Option<String>,
) -> bool {
    loop {
        let body = match receiver.try_recv_body_ordered() {
            Ok(body) => body,
            Err(TryRecvError::Empty) => return true,
            Err(TryRecvError::Disconnected) => return false,
        };
        let Ok(event) = serde_json::from_slice::<serde_json::Value>(&body) else {
            return false;
        };
        let Some(event_type) = event.get("type").and_then(|value| value.as_str()) else {
            return false;
        };
        *last_event_type = Some(event_type.to_string());
        if event_type == "output" {
            *output_events = output_events.saturating_add(1);
        } else if event_type == "terminal" {
            *terminal_events = terminal_events.saturating_add(1);
            *terminal_reason = event
                .get("reasonCode")
                .and_then(|value| value.as_str())
                .map(str::to_string);
        }
    }
}

#[cfg(test)]
pub fn probe_sustained_output_target_drains_past_legacy_limit() -> Result<(), String> {
    let (target, stream_rx) = spawn_sustained_output_probe_target()?;
    let (sender, receiver) = outbound_channels(
        super::OUTBOUND_CRITICAL_CAPACITY,
        super::OUTBOUND_OUTPUT_CAPACITY,
    );
    let mut outbound = OrderedOutbound::new(sender);
    let mut state = output_probe_state(Instant::now() + Duration::from_secs(30));
    let mut output_bytes = 0_u64;
    let mut output_truncated = false;
    let mut termination_reason = None;
    let mut last_event_type = None;
    let mut output_events = 0_usize;
    let mut terminal_events = 0_usize;
    let mut terminal_reason = None;
    let completion_deadline = Instant::now() + Duration::from_secs(15);
    let mut target_exited = false;
    let mut stream_disconnected = false;

    while Instant::now() < completion_deadline {
        outbound.flush();
        if drain_output(
            &stream_rx,
            &mut outbound,
            &mut state,
            SUSTAINED_OUTPUT_PROBE_LEGACY_LIMIT_BYTES,
            &mut output_bytes,
            &mut output_truncated,
            &mut termination_reason,
            true,
        ) == StreamDrainState::Disconnected
        {
            stream_disconnected = true;
        }
        if !drain_sustained_output_probe_receiver(
            &receiver,
            &mut last_event_type,
            &mut output_events,
            &mut terminal_events,
            &mut terminal_reason,
        ) {
            return Err("outbound receiver failed while draining sustained output".into());
        }
        match job_active_process_count(target.job.0) {
            Ok(0) => target_exited = true,
            Ok(_) => {}
            Err(_) => return Err("failed to query the sustained output probe Job".into()),
        }
        if target_exited && stream_disconnected && outbound.pending_count() == 0 {
            break;
        }
        thread::yield_now();
    }
    if !target_exited
        || !stream_disconnected
        || outbound.pending_count() != 0
        || output_bytes <= SUSTAINED_OUTPUT_PROBE_LEGACY_LIMIT_BYTES
        || output_truncated
        || termination_reason.is_some()
        || state.ownership != OwnershipState::ForegroundOwned
    {
        return Err(format!(
            "sustained output did not drain cleanly: output_bytes={output_bytes}, output_events={output_events}, output_truncated={output_truncated}, termination_reason={termination_reason:?}"
        ));
    }
    if state.mark_settled().is_err() {
        return Err("sustained output state did not settle".into());
    }

    let outcome = TerminalOutcome {
        broker_event_sequence: state.broker_event_sequence.saturating_add(1),
        target_process_spawn_state: "started".to_string(),
        final_state_known: true,
        reason_code: "runtime_command_completed".to_string(),
        windows_error_code: None,
        runner_stage: None,
        setup_issue_codes: Vec::new(),
        exit_code: Some(0),
        signal: None,
        output_bytes,
        output_truncated,
        observed_at_ms: current_time_ms(),
    };
    let Ok(terminal) = build_terminal_event(&mut state, &outcome) else {
        return Err("failed to build the sustained output terminal event".into());
    };
    if !outbound.try_send_critical(terminal) {
        return Err("failed to enqueue the sustained output terminal event".into());
    }
    let terminal_deadline = Instant::now() + Duration::from_secs(2);
    while outbound.pending_count() != 0 && Instant::now() < terminal_deadline {
        outbound.flush();
        if !drain_sustained_output_probe_receiver(
            &receiver,
            &mut last_event_type,
            &mut output_events,
            &mut terminal_events,
            &mut terminal_reason,
        ) {
            return Err("outbound receiver failed while delivering the terminal event".into());
        }
        thread::yield_now();
    }
    let terminal_delivery_valid = drain_sustained_output_probe_receiver(
        &receiver,
        &mut last_event_type,
        &mut output_events,
        &mut terminal_events,
        &mut terminal_reason,
    ) && outbound.pending_count() == 0
        && output_events > 0
        && terminal_events == 1
        && terminal_reason.as_deref() == Some("runtime_command_completed")
        && last_event_type.as_deref() == Some("terminal");
    if terminal_delivery_valid {
        Ok(())
    } else {
        Err("sustained output terminal delivery was incomplete or out of order".into())
    }
}

#[cfg(test)]
fn spawn_nonreading_stdin_probe_target() -> Option<(TargetProcess, Receiver<StreamChunk>)> {
    let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
    let executable = format!("{system_root}\\System32\\cmd.exe");
    let path_directory = format!("{system_root}\\System32");
    let temp = std::env::temp_dir().to_string_lossy().to_string();
    let input = BootstrapRequest {
        lifetime: super::CommandLifetime::Bounded,
        schema_version: super::BROKER_BOOTSTRAP_SCHEMA_VERSION,
        execution_id: "runtime-execution-stdin-probe".to_string(),
        command_id: "runtime-command-stdin-probe".to_string(),
        lease_token: [31; 32],
        lease_epoch: 1,
        pipe_name: r"\\.\pipe\hbs-runtime-command-broker-stdin-probe".to_string(),
        executable_path: executable.clone(),
        target_executable_path: executable,
        argv: vec![
            "/d".to_string(),
            "/s".to_string(),
            "/c".to_string(),
            "ping -n 30 127.0.0.1 >nul".to_string(),
        ],
        cwd: temp.clone(),
        sandbox_launch: SandboxLaunch::HostProcessContainment,
        terminal_session: TerminalSession::Pipes { stdin_open: true },
        env: std::collections::BTreeMap::from([
            ("SystemRoot".to_string(), system_root),
            ("Path".to_string(), path_directory),
        ]),
        startup_deadline_at_ms: current_time_ms() + 30_000,
        authorization_expires_at_ms: None,
        authorization_expires_at_uptime_ms: None,
        sandbox_policy_root_authorities: None,
        foreground_timeout_ms: 30_000,
        background_lease_ms: 30_000,
        hard_safety_timeout_ms: 30_000,
        max_output_bytes: 4096,
        receipt_path: format!("{temp}\\hbs-runtime-command-broker-stdin-probe.json"),
    };
    let (stream_tx, stream_rx) = mpsc::sync_channel(128);
    spawn_target(&input, stream_tx, None)
        .ok()
        .map(|target| (target, stream_rx))
}

#[cfg(test)]
fn wait_for_job_settlement(job: HANDLE, deadline: Instant) -> bool {
    while Instant::now() < deadline {
        match job_active_process_count(job) {
            Ok(0) => return true,
            Ok(_) => thread::sleep(Duration::from_millis(5)),
            Err(_) => return false,
        }
    }
    false
}

#[cfg(test)]
pub fn probe_stdin_close_is_ordered() -> bool {
    let Ok((read, write)) = create_inheritable_pipe(false) else {
        return false;
    };
    let raw_read = read.into_raw() as RawHandle;
    let mut writer = start_stdin_writer(write, false);
    if writer.try_enqueue(b"before-close".to_vec()).is_err()
        || writer.try_close() != Ok(true)
        || writer.try_enqueue(b"after-close".to_vec()) != Err(StdinEnqueueError::Unavailable)
    {
        return false;
    }
    let mut file = unsafe { File::from_raw_handle(raw_read) };
    let mut observed = Vec::new();
    if file.read_to_end(&mut observed).is_err() || observed != b"before-close" {
        return false;
    }
    matches!(
        writer.completions.recv_timeout(Duration::from_secs(1)),
        Ok(StdinWriteCompletion::Written {
            id: 1,
            byte_length: 12,
        })
    ) && matches!(
        writer.completions.recv_timeout(Duration::from_secs(1)),
        Ok(StdinWriteCompletion::Closed { id: 2 })
    )
}

#[cfg(test)]
pub fn probe_conpty_command_stdio_and_resize() -> bool {
    let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
    let executable = format!("{system_root}\\System32\\cmd.exe");
    let path_directory = format!("{system_root}\\System32");
    let temp = std::env::temp_dir().to_string_lossy().to_string();
    let input = BootstrapRequest {
        lifetime: super::CommandLifetime::Bounded,
        schema_version: super::BROKER_BOOTSTRAP_SCHEMA_VERSION,
        execution_id: "runtime-execution-conpty-probe".to_string(),
        command_id: "runtime-command-conpty-probe".to_string(),
        lease_token: [41; 32],
        lease_epoch: 1,
        pipe_name: r"\\.\pipe\hbs-runtime-command-broker-conpty-probe".to_string(),
        executable_path: executable.clone(),
        target_executable_path: executable,
        argv: vec!["/d".to_string(), "/q".to_string()],
        cwd: temp.clone(),
        sandbox_launch: SandboxLaunch::HostProcessContainment,
        terminal_session: TerminalSession::Conpty {
            columns: 80,
            rows: 24,
        },
        env: std::collections::BTreeMap::from([
            ("SystemRoot".to_string(), system_root),
            ("Path".to_string(), path_directory),
        ]),
        startup_deadline_at_ms: current_time_ms() + 10_000,
        authorization_expires_at_ms: None,
        authorization_expires_at_uptime_ms: None,
        sandbox_policy_root_authorities: None,
        foreground_timeout_ms: 10_000,
        background_lease_ms: 10_000,
        hard_safety_timeout_ms: 10_000,
        max_output_bytes: 64 * 1024,
        receipt_path: format!("{temp}\\hbs-runtime-command-broker-conpty-probe.json"),
    };
    let (stream_tx, stream_rx) = mpsc::sync_channel(128);
    let Ok(mut target) = spawn_target(&input, stream_tx, None) else {
        return false;
    };
    if target
        .resize_terminal(TerminalSize {
            columns: 100,
            rows: 30,
        })
        .is_err()
        || target
            .stdin_writer
            .try_enqueue(b"echo HBS_CONPTY_OK\r\nexit /b 7\r\n".to_vec())
            .is_err()
        || unsafe { WaitForSingleObject(target.process.0, 5_000) } != WAIT_OBJECT_0
    {
        unsafe {
            TerminateJobObject(target.job.0, 1);
        }
        return false;
    }
    let mut exit_code = u32::MAX;
    if unsafe { GetExitCodeProcess(target.process.0, &mut exit_code) } == 0 || exit_code != 7 {
        return false;
    }
    if let Some(conpty) = target.local_conpty.take() {
        conpty.close_in_background();
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut output = Vec::new();
    loop {
        match stream_rx.try_recv() {
            Ok(chunk) => output.extend_from_slice(&chunk.bytes),
            Err(TryRecvError::Disconnected) => break,
            Err(TryRecvError::Empty) if Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(5));
            }
            Err(TryRecvError::Empty) => return false,
        }
    }
    output
        .windows(b"HBS_CONPTY_OK".len())
        .any(|window| window == b"HBS_CONPTY_OK")
}

#[cfg(test)]
pub fn probe_bounded_stdin_writer_ack_cancel_and_timeout() -> bool {
    // Acknowledgement is generated only after the writer reports a full
    // frame write, never merely after enqueue.
    let Ok((read, write)) = create_inheritable_pipe(false) else {
        return false;
    };
    let mut writer = start_stdin_writer(write, false);
    let frame = vec![b'a'; super::STDIN_MAX_FRAME_BYTES];
    if writer.try_enqueue(frame.clone()).is_err() {
        return false;
    }
    let (sender, receiver) = outbound_channels(4, 4);
    let mut outbound = OrderedOutbound::new(sender);
    let mut state = output_probe_state(Instant::now() + Duration::from_secs(30));
    let mut termination_reason = None;
    drain_stdin_completions(
        &mut writer,
        &mut outbound,
        &mut state,
        &mut termination_reason,
    );
    if receiver.try_recv_body_ordered().is_ok() {
        return false;
    }
    let raw = read.into_raw() as usize;
    let expected = frame.clone();
    let reader = thread::spawn(move || {
        let mut read = unsafe { File::from_raw_handle(raw as RawHandle) };
        let mut observed = vec![0_u8; expected.len()];
        read.read_exact(&mut observed).is_ok() && observed == expected
    });
    let ack_deadline = Instant::now() + Duration::from_secs(2);
    while writer.pending_bytes != 0 && Instant::now() < ack_deadline {
        drain_stdin_completions(
            &mut writer,
            &mut outbound,
            &mut state,
            &mut termination_reason,
        );
        thread::sleep(Duration::from_millis(2));
    }
    let ack = receiver
        .try_recv_body_ordered()
        .ok()
        .and_then(|body| serde_json::from_slice::<serde_json::Value>(&body).ok());
    if !matches!(reader.join(), Ok(true))
        || writer.pending_bytes != 0
        || termination_reason.is_some()
        || ack
            .as_ref()
            .and_then(|event| event.get("type"))
            .and_then(|value| value.as_str())
            != Some("control_accepted")
        || ack
            .as_ref()
            .and_then(|event| event.get("requestType"))
            .and_then(|value| value.as_str())
            != Some("stdin")
    {
        return false;
    }

    for mode in ["cancel", "timeout"] {
        let Some((mut target, _stream_rx)) = spawn_nonreading_stdin_probe_target() else {
            return false;
        };
        let mut state = output_probe_state(if mode == "timeout" {
            Instant::now()
        } else {
            Instant::now() + Duration::from_secs(30)
        });
        let (sender, receiver) = outbound_channels(16, 4);
        let mut outbound = OrderedOutbound::new(sender);
        let authentication = super::ControlAuthentication {
            execution_id: state.execution_id.clone(),
            lease_token: state.lease_token,
            lease_epoch: state.lease_epoch,
        };
        for _ in 0..(super::STDIN_MAX_PENDING_BYTES / super::STDIN_MAX_FRAME_BYTES) {
            if target
                .stdin_writer
                .try_enqueue(vec![b'z'; super::STDIN_MAX_FRAME_BYTES])
                .is_err()
            {
                return false;
            }
        }
        if target
            .stdin_writer
            .try_enqueue(vec![b'q'; super::STDIN_MAX_FRAME_BYTES])
            != Err(StdinEnqueueError::Full)
        {
            return false;
        }
        let mut overflow_termination_reason = None;
        if handle_control_request(
            ControlRequest::Stdin {
                authentication: authentication.clone(),
                input: vec![b'q'; super::STDIN_MAX_FRAME_BYTES],
            },
            &mut outbound,
            &mut state,
            &mut target,
            &mut overflow_termination_reason,
            &AtomicBool::new(true),
        )
        .is_ok()
            || overflow_termination_reason.is_some()
        {
            return false;
        }
        let Ok(rejected) = build_protocol_error_event(&mut state) else {
            return false;
        };
        if !outbound.try_send_critical(rejected) {
            return false;
        }
        thread::sleep(Duration::from_millis(50));
        let mut reason = None;
        drain_stdin_completions(
            &mut target.stdin_writer,
            &mut outbound,
            &mut state,
            &mut reason,
        );
        let mut events = Vec::new();
        while let Ok(body) = receiver.try_recv_body_ordered() {
            let Ok(event) = serde_json::from_slice::<serde_json::Value>(&body) else {
                return false;
            };
            events.push(event);
        }
        if events.iter().any(|event| {
            event.get("type").and_then(|value| value.as_str()) == Some("control_accepted")
                && event.get("requestType").and_then(|value| value.as_str()) == Some("stdin")
        }) || !events.iter().any(|event| {
            event.get("type").and_then(|value| value.as_str()) == Some("protocol_error")
        }) {
            return false;
        }
        let started = Instant::now();
        if mode == "cancel" {
            if handle_control_request(
                ControlRequest::Terminate {
                    authentication,
                    reason_code: "runtime_command_test_cancel".to_string(),
                    force: true,
                },
                &mut outbound,
                &mut state,
                &mut target,
                &mut reason,
                &AtomicBool::new(true),
            )
            .is_err()
            {
                return false;
            }
        } else {
            if termination_trigger(&state, true, Instant::now())
                != Some(TerminationTrigger::HardSafetyDeadlineExceeded)
            {
                return false;
            }
            reason = Some("runtime_command_hard_safety_timeout".to_string());
            if state.request_termination().is_err() {
                return false;
            }
        }
        unsafe {
            TerminateJobObject(target.job.0, 1);
        }
        if !wait_for_job_settlement(target.job.0, Instant::now() + Duration::from_secs(2))
            || started.elapsed() >= Duration::from_secs(2)
        {
            return false;
        }
        let completion_deadline = Instant::now() + Duration::from_secs(2);
        while !target.stdin_writer.is_settled() && Instant::now() < completion_deadline {
            drain_stdin_completions(
                &mut target.stdin_writer,
                &mut outbound,
                &mut state,
                &mut reason,
            );
            thread::sleep(Duration::from_millis(2));
        }
        if !target.stdin_writer.is_settled() || state.mark_settled().is_err() {
            return false;
        }
        let outcome = TerminalOutcome {
            broker_event_sequence: state.broker_event_sequence.saturating_add(1),
            target_process_spawn_state: "started".to_string(),
            final_state_known: true,
            reason_code: reason.unwrap_or_else(|| "runtime_command_failed".to_string()),
            windows_error_code: None,
            runner_stage: None,
            setup_issue_codes: Vec::new(),
            exit_code: Some(if mode == "timeout" {
                super::WINDOWS_TIMEOUT_EXIT_CODE
            } else {
                1
            }),
            signal: None,
            output_bytes: 0,
            output_truncated: false,
            observed_at_ms: current_time_ms(),
        };
        let Ok(terminal) = build_terminal_event(&mut state, &outcome) else {
            return false;
        };
        if !outbound.try_send_critical(terminal) {
            return false;
        }
        while let Ok(body) = receiver.try_recv_body_ordered() {
            let Ok(event) = serde_json::from_slice::<serde_json::Value>(&body) else {
                return false;
            };
            events.push(event);
        }
        if events
            .last()
            .and_then(|event| event.get("type"))
            .and_then(|value| value.as_str())
            != Some("terminal")
            || events.iter().any(|event| {
                event.get("type").and_then(|value| value.as_str()) == Some("control_accepted")
                    && event.get("requestType").and_then(|value| value.as_str()) == Some("stdin")
            })
            || (mode == "cancel"
                && !events.iter().any(|event| {
                    event.get("type").and_then(|value| value.as_str()) == Some("control_accepted")
                        && event.get("requestType").and_then(|value| value.as_str())
                            == Some("terminate")
                }))
            || (mode == "timeout"
                && events.iter().any(|event| {
                    event.get("type").and_then(|value| value.as_str()) == Some("control_accepted")
                }))
        {
            return false;
        }
    }
    true
}

#[cfg(test)]
pub fn probe_pre_spawn_authentication(
    input: &BootstrapRequest,
    control_frame: Vec<u8>,
) -> (Result<(), &'static str>, bool, String, Option<Vec<u8>>) {
    let mut state = BrokerState::from_bootstrap(input);
    let (message_tx, message_rx) = mpsc::channel();
    let (outbound, outbound_rx) = outbound_channels(4, 4);
    let authenticated = AtomicBool::new(false);
    let lifeline = AtomicBool::new(true);
    let _ = message_tx.send(PipeMessage::Connected);
    let _ = message_tx.send(PipeMessage::Frame(control_frame));
    let result = authenticate_pipe_before_spawn(
        &message_rx,
        &outbound,
        &mut state,
        &authenticated,
        &lifeline,
    );
    (
        result,
        authenticated.load(Ordering::Acquire),
        state.target_process_spawn_state,
        outbound_rx.try_recv_body_ordered().ok(),
    )
}

fn create_kill_on_close_job() -> Result<Handle, &'static str> {
    let job = unsafe { Handle(CreateJobObjectW(null(), null())) };
    if job.is_invalid() {
        return Err("runtime_command_broker_job_create_failed");
    }
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    // The broker directly owns the target and its descendants. Keep
    // breakaway disabled so target-controlled descendants cannot leave
    // lifecycle containment.
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let configured = unsafe {
        SetInformationJobObject(
            job.0,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const c_void,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if configured == 0 {
        return Err("runtime_command_broker_job_config_failed");
    }
    Ok(job)
}

fn job_active_process_count(job: HANDLE) -> Result<u32, &'static str> {
    let mut accounting: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { zeroed() };
    let queried = unsafe {
        QueryInformationJobObject(
            job,
            JobObjectBasicAccountingInformation,
            &mut accounting as *mut _ as *mut c_void,
            size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
            null_mut(),
        )
    };
    if queried == 0 {
        return Err("runtime_command_broker_job_query_failed");
    }
    Ok(accounting.ActiveProcesses)
}

fn process_is_confirmed_in_job(process: HANDLE, job: HANDLE) -> bool {
    let mut in_job = 0;
    unsafe { IsProcessInJob(process, job, &mut in_job) != 0 && in_job != 0 }
}

fn create_current_user_named_pipe(
    pipe_name: &str,
    first_instance: bool,
) -> Result<Handle, &'static str> {
    let sid = current_user_sid_string()?;
    let sddl = to_wide_null(&format!("D:P(A;;GA;;;SY)(A;;GA;;;{sid})"));
    let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
    let converted = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            null_mut(),
        )
    };
    if converted == 0 || descriptor.is_null() {
        return Err("runtime_command_broker_pipe_acl_failed");
    }
    let _descriptor = LocalAllocation(descriptor);
    let security = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor,
        bInheritHandle: 0,
    };
    let pipe_name = to_wide_null(pipe_name);
    let open_mode = PIPE_ACCESS_DUPLEX
        | if first_instance {
            FILE_FLAG_FIRST_PIPE_INSTANCE
        } else {
            0
        };
    let handle = unsafe {
        Handle(CreateNamedPipeW(
            pipe_name.as_ptr(),
            open_mode,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            64 * 1024,
            64 * 1024,
            0,
            &security,
        ))
    };
    if handle.is_invalid() {
        let _ = unsafe { GetLastError() };
        return Err("runtime_command_broker_pipe_create_failed");
    }
    Ok(handle)
}

fn current_user_sid_string() -> Result<String, &'static str> {
    let mut token = Handle::invalid();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token.0) } == 0 {
        return Err("runtime_command_broker_token_open_failed");
    }
    let mut required = 0_u32;
    unsafe {
        GetTokenInformation(token.0, TokenUser, null_mut(), 0, &mut required);
    }
    if required < size_of::<TOKEN_USER>() as u32 {
        return Err("runtime_command_broker_token_query_failed");
    }
    let words = (required as usize).div_ceil(size_of::<usize>());
    let mut buffer = vec![0_usize; words];
    if unsafe {
        GetTokenInformation(
            token.0,
            TokenUser,
            buffer.as_mut_ptr().cast(),
            required,
            &mut required,
        )
    } == 0
    {
        return Err("runtime_command_broker_token_query_failed");
    }
    let token_user = unsafe { &*(buffer.as_ptr() as *const TOKEN_USER) };
    let mut sid_string = null_mut();
    if unsafe { ConvertSidToStringSidW(token_user.User.Sid, &mut sid_string) } == 0
        || sid_string.is_null()
    {
        return Err("runtime_command_broker_sid_string_failed");
    }
    let _sid_allocation = LocalAllocation(sid_string.cast());
    let mut length = 0_usize;
    unsafe {
        while *sid_string.add(length) != 0 {
            length += 1;
        }
    }
    String::from_utf16(unsafe { std::slice::from_raw_parts(sid_string, length) })
        .map_err(|_| "runtime_command_broker_sid_string_failed")
}
