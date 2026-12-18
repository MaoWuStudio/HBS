// SPDX-License-Identifier: MPL-2.0

#![cfg(windows)]

use std::time::{SystemTime, UNIX_EPOCH};

use windows_sys::Win32::System::SystemInformation::GetTickCount64;

pub const AUTHORIZATION_EXPIRED_REASON: &str = "hbs_command_authorization_expired";
pub const AUTHORIZATION_INVALID_REASON: &str = "hbs_command_launch_authorization_invalid";
pub const MAX_JAVASCRIPT_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LaunchAuthorizationDeadline {
    expires_at_ms: u64,
    expires_at_uptime_ms: u64,
}

impl LaunchAuthorizationDeadline {
    pub fn from_wire(
        expires_at_ms: Option<u64>,
        expires_at_uptime_ms: Option<u64>,
    ) -> Result<Option<Self>, &'static str> {
        match (expires_at_ms, expires_at_uptime_ms) {
            (None, None) => Ok(None),
            (Some(expires_at_ms), Some(expires_at_uptime_ms))
                if expires_at_ms > 0
                    && expires_at_ms <= MAX_JAVASCRIPT_SAFE_INTEGER
                    && expires_at_uptime_ms > 0
                    && expires_at_uptime_ms <= MAX_JAVASCRIPT_SAFE_INTEGER =>
            {
                let deadline = Self {
                    expires_at_ms,
                    expires_at_uptime_ms,
                };
                deadline.ensure_current()?;
                Ok(Some(deadline))
            }
            _ => Err(AUTHORIZATION_INVALID_REASON),
        }
    }

    pub fn expires_at_ms(self) -> u64 {
        self.expires_at_ms
    }

    pub fn expires_at_uptime_ms(self) -> u64 {
        self.expires_at_uptime_ms
    }

    pub fn ensure_current(self) -> Result<(), &'static str> {
        let (wall_now_ms, uptime_now_ms) = clock_snapshot()?;
        self.ensure_current_at(wall_now_ms, uptime_now_ms)
    }

    fn ensure_current_at(self, wall_now_ms: u64, uptime_now_ms: u64) -> Result<(), &'static str> {
        if wall_now_ms >= self.expires_at_ms || uptime_now_ms >= self.expires_at_uptime_ms {
            Err(AUTHORIZATION_EXPIRED_REASON)
        } else {
            Ok(())
        }
    }
}

fn clock_snapshot() -> Result<(u64, u64), &'static str> {
    // Sample monotonic uptime first so wall-clock sampling latency can only
    // shorten the authority window.
    let uptime_ms = unsafe { GetTickCount64() };
    let wall_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| AUTHORIZATION_INVALID_REASON)?
        .as_millis();
    let wall_ms = u64::try_from(wall_ms).map_err(|_| AUTHORIZATION_INVALID_REASON)?;
    Ok((wall_ms, uptime_ms))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dual_clock_deadline_rejects_wall_or_uptime_expiry_and_equality() {
        let deadline = LaunchAuthorizationDeadline {
            expires_at_ms: 2_000,
            expires_at_uptime_ms: 4_000,
        };
        assert_eq!(deadline.ensure_current_at(1_999, 3_999), Ok(()));
        assert_eq!(
            deadline.ensure_current_at(2_000, 3_000),
            Err(AUTHORIZATION_EXPIRED_REASON)
        );
        assert_eq!(
            deadline.ensure_current_at(1_000, 4_000),
            Err(AUTHORIZATION_EXPIRED_REASON)
        );
        assert_eq!(
            deadline.ensure_current_at(2_100, 3_000),
            Err(AUTHORIZATION_EXPIRED_REASON)
        );
        assert_eq!(
            deadline.ensure_current_at(1_000, 4_100),
            Err(AUTHORIZATION_EXPIRED_REASON)
        );
    }

    #[test]
    fn strict_wire_requires_paired_valid_deadlines() {
        assert_eq!(LaunchAuthorizationDeadline::from_wire(None, None), Ok(None));
        assert_eq!(
            LaunchAuthorizationDeadline::from_wire(Some(1), None),
            Err(AUTHORIZATION_INVALID_REASON)
        );
        assert_eq!(
            LaunchAuthorizationDeadline::from_wire(None, Some(1)),
            Err(AUTHORIZATION_INVALID_REASON)
        );
        assert_eq!(
            LaunchAuthorizationDeadline::from_wire(
                Some(MAX_JAVASCRIPT_SAFE_INTEGER + 1),
                Some(u64::MAX),
            ),
            Err(AUTHORIZATION_INVALID_REASON)
        );
    }
}
