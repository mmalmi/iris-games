//! Prevent OS idle sleep and background CPU throttling while a desktop
//! multiplayer session is active. Always released when the session ends.

pub struct SleepGuard {
    _inner: imp::Guard,
}

impl SleepGuard {
    pub fn acquire() -> Self {
        Self {
            _inner: imp::Guard::acquire(),
        }
    }
}

#[cfg(target_os = "windows")]
mod imp {
    use std::ffi::c_void;

    const ES_SYSTEM_REQUIRED: u32 = 0x0000_0001;
    const ES_CONTINUOUS: u32 = 0x8000_0000;
    const PROCESS_POWER_THROTTLING: u32 = 4;
    const PROCESS_POWER_THROTTLING_CURRENT_VERSION: u32 = 1;
    const PROCESS_POWER_THROTTLING_EXECUTION_SPEED: u32 = 0x1;

    #[repr(C)]
    struct ProcessPowerThrottlingState {
        version: u32,
        control_mask: u32,
        state_mask: u32,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentProcess() -> *mut c_void;
        fn SetThreadExecutionState(es_flags: u32) -> u32;
        fn SetProcessInformation(
            h_process: *mut c_void,
            process_information_class: u32,
            process_information: *const c_void,
            process_information_size: u32,
        ) -> i32;
    }

    pub(super) struct Guard;

    impl Guard {
        pub(super) fn acquire() -> Self {
            // Prevent idle sleep and Windows 11 EcoQoS throttling while hosting or connected.
            unsafe {
                SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
                let state = ProcessPowerThrottlingState {
                    version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
                    control_mask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
                    state_mask: 0,
                };
                SetProcessInformation(
                    GetCurrentProcess(),
                    PROCESS_POWER_THROTTLING,
                    (&raw const state).cast(),
                    std::mem::size_of::<ProcessPowerThrottlingState>() as u32,
                );
            }
            Self
        }
    }

    impl Drop for Guard {
        fn drop(&mut self) {
            unsafe {
                SetThreadExecutionState(ES_CONTINUOUS);
                let state = ProcessPowerThrottlingState {
                    version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
                    control_mask: 0,
                    state_mask: 0,
                };
                SetProcessInformation(
                    GetCurrentProcess(),
                    PROCESS_POWER_THROTTLING,
                    (&raw const state).cast(),
                    std::mem::size_of::<ProcessPowerThrottlingState>() as u32,
                );
            }
        }
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
mod imp {
    use dbus::{arg::OwnedFd, blocking::Connection};
    use std::time::Duration;

    const TIMEOUT: Duration = Duration::from_millis(500);
    const APP: &str = "Iris Games";
    const REASON: &str = "Keeping multiplayer session active";

    enum Inhibitor {
        Login1(#[allow(dead_code)] OwnedFd),
        ScreenSaver(Connection, u32),
        None,
    }

    pub(super) struct Guard(Inhibitor);

    impl Guard {
        pub(super) fn acquire() -> Self {
            if let Some(fd) = login1_inhibit() {
                return Self(Inhibitor::Login1(fd));
            }
            if let Some((conn, cookie)) = screensaver_inhibit() {
                return Self(Inhibitor::ScreenSaver(conn, cookie));
            }
            Self(Inhibitor::None)
        }
    }

    impl Drop for Guard {
        fn drop(&mut self) {
            if let Inhibitor::ScreenSaver(conn, cookie) = &self.0 {
                let proxy = conn.with_proxy(
                    "org.freedesktop.ScreenSaver",
                    "/org/freedesktop/ScreenSaver",
                    TIMEOUT,
                );
                let _: Result<(), _> =
                    proxy.method_call("org.freedesktop.ScreenSaver", "UnInhibit", (*cookie,));
            }
        }
    }

    fn login1_inhibit() -> Option<OwnedFd> {
        let conn = Connection::new_system().ok()?;
        let proxy = conn.with_proxy("org.freedesktop.login1", "/org/freedesktop/login1", TIMEOUT);
        for what in ["sleep:idle", "idle"] {
            if let Ok((fd,)) = proxy.method_call::<(OwnedFd,), _, _, _>(
                "org.freedesktop.login1.Manager",
                "Inhibit",
                (what, APP, REASON, "block"),
            ) {
                return Some(fd);
            }
        }
        None
    }

    fn screensaver_inhibit() -> Option<(Connection, u32)> {
        let conn = Connection::new_session().ok()?;
        let proxy = conn.with_proxy(
            "org.freedesktop.ScreenSaver",
            "/org/freedesktop/ScreenSaver",
            TIMEOUT,
        );
        let (cookie,): (u32,) = proxy
            .method_call("org.freedesktop.ScreenSaver", "Inhibit", (APP, REASON))
            .ok()?;
        Some((conn, cookie))
    }
}

#[cfg(target_os = "macos")]
mod imp {
    // The macOS app shell handles App Nap and idle sleep in Swift via ProcessInfo.beginActivity.
    pub(super) struct Guard;

    impl Guard {
        pub(super) fn acquire() -> Self {
            Self
        }
    }
}

#[cfg(test)]
mod tests {
    use super::SleepGuard;

    #[test]
    fn sleep_guard_acquires_and_drops_cleanly() {
        let _guard = SleepGuard::acquire();
    }
}
