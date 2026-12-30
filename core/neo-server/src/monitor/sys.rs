//! One reading of the process and the machine (Go: `monitor/sys.go`,
//! `sys_unix.go`, `proc_linux.go`).
//!
//! - CPU time: `getrusage(RUSAGE_SELF)` on every Unix, as Go.
//! - Disk: `statvfs` of the data directory (Go: `statfs`).
//! - Linux: the load averages from `/proc/loadavg`, the resident set and
//!   the thread count from `/proc/self/status` (`VmRSS`, `Threads`), the
//!   system memory from `/proc/meminfo` (`MemTotal`), as Go reads them.
//! - macOS: `getloadavg`, `proc_pidinfo(PROC_PIDTASKINFO)` (resident size,
//!   threads) and `sysctl hw.memsize`; Go reports these as unknown there.
//! - The heap is what [`super::alloc::Counting`] counts (0 when the binary
//!   does not install it); `runtime_bytes` (Go: memory the runtime holds
//!   from the OS) is the resident set. Threads stand in for goroutines.
//!   There is no garbage collector, so its fields stay 0.

use std::time::Duration;

/// One reading. Zero / false fields are unknown on this platform.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct SysSample {
    /// Process CPU time used so far.
    pub cpu: Duration,
    pub cpu_ok: bool,
    pub load: [f64; 3],
    pub load_ok: bool,
    pub rss: u64,
    pub mem_total: u64,
    pub heap: u64,
    pub runtime_bytes: u64,
    pub threads: u32,
    pub disk_free: u64,
    pub disk_total: u64,
    pub disk_ok: bool,
}

/// Reads [`SysSample`]s (tests replace it).
#[derive(Default)]
pub(crate) struct Reader;

impl Reader {
    pub(crate) fn read(&mut self, data_dir: &str) -> SysSample {
        let mut s = SysSample::default();
        if let Some(cpu) = process_cpu() {
            (s.cpu, s.cpu_ok) = (cpu, true);
        }
        if let Some(l) = load_avg() {
            (s.load, s.load_ok) = (l, true);
        }
        (s.rss, s.threads) = rss_and_threads();
        s.mem_total = system_memory();
        if let Some((free, total)) = disk_space(data_dir) {
            (s.disk_free, s.disk_total, s.disk_ok) = (free, total, true);
        }
        s.heap = super::alloc::live_bytes();
        s.runtime_bytes = s.rss;
        s
    }
}

/// The CPU time (user + system) the process has used.
#[cfg(unix)]
fn process_cpu() -> Option<Duration> {
    // SAFETY: getrusage writes into the zeroed struct it is given.
    let mut ru: libc::rusage = unsafe { std::mem::zeroed() };
    if unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut ru) } != 0 {
        return None;
    }
    let tv = |t: libc::timeval| {
        Duration::from_secs(t.tv_sec.max(0) as u64) + Duration::from_micros(t.tv_usec.max(0) as u64)
    };
    Some(tv(ru.ru_utime) + tv(ru.ru_stime))
}

/// The free (available to us) and total bytes of the file system holding
/// `dir`.
#[cfg(unix)]
fn disk_space(dir: &str) -> Option<(u64, u64)> {
    let path = std::ffi::CString::new(if dir.is_empty() { "." } else { dir }).ok()?;
    // SAFETY: statvfs writes into the zeroed struct it is given.
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(path.as_ptr(), &mut st) } != 0 {
        return None;
    }
    #[allow(clippy::unnecessary_cast)]
    let (bs, avail, blocks) = (st.f_frsize as u64, st.f_bavail as u64, st.f_blocks as u64);
    Some((avail * bs, blocks * bs))
}

#[cfg(not(unix))]
fn process_cpu() -> Option<Duration> {
    None
}

#[cfg(not(unix))]
fn disk_space(_: &str) -> Option<(u64, u64)> {
    None
}

/// Reads `/proc/loadavg`.
#[cfg(target_os = "linux")]
fn load_avg() -> Option<[f64; 3]> {
    parse_loadavg(&std::fs::read_to_string("/proc/loadavg").ok()?)
}

#[cfg(any(target_os = "linux", test))]
fn parse_loadavg(s: &str) -> Option<[f64; 3]> {
    let f: Vec<&str> = s.split_whitespace().collect();
    if f.len() < 3 {
        return None;
    }
    let mut out = [0.0; 3];
    for i in 0..3 {
        out[i] = f[i].parse().ok()?;
    }
    Some(out)
}

/// `VmRSS` (bytes) and `Threads` from `/proc/self/status`.
#[cfg(target_os = "linux")]
fn rss_and_threads() -> (u64, u32) {
    let Ok(s) = std::fs::read_to_string("/proc/self/status") else {
        return (0, 0);
    };
    (
        proc_kb(&s, "VmRSS:"),
        proc_field(&s, "Threads:").unwrap_or(0) as u32,
    )
}

/// `MemTotal` from `/proc/meminfo`.
#[cfg(target_os = "linux")]
fn system_memory() -> u64 {
    std::fs::read_to_string("/proc/meminfo").map_or(0, |s| proc_kb(&s, "MemTotal:"))
}

/// The first number after `key` at the start of a line.
#[cfg(any(target_os = "linux", test))]
fn proc_field(s: &str, key: &str) -> Option<u64> {
    s.lines()
        .find_map(|l| l.strip_prefix(key))?
        .split_whitespace()
        .next()?
        .parse()
        .ok()
}

/// "key   123 kB" in a /proc file, in bytes (0 when missing).
#[cfg(any(target_os = "linux", test))]
fn proc_kb(s: &str, key: &str) -> u64 {
    proc_field(s, key).map_or(0, |v| v * 1024)
}

#[cfg(target_os = "macos")]
fn load_avg() -> Option<[f64; 3]> {
    let mut l = [0f64; 3];
    // SAFETY: getloadavg writes at most 3 doubles into the array.
    (unsafe { libc::getloadavg(l.as_mut_ptr(), 3) } == 3).then_some(l)
}

#[cfg(target_os = "macos")]
fn rss_and_threads() -> (u64, u32) {
    // SAFETY: proc_pidinfo writes at most `size` bytes into the zeroed
    // struct and returns how many it wrote.
    let mut ti: libc::proc_taskinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_taskinfo>() as libc::c_int;
    let n = unsafe {
        libc::proc_pidinfo(
            libc::getpid(),
            libc::PROC_PIDTASKINFO,
            0,
            (&mut ti as *mut libc::proc_taskinfo).cast(),
            size,
        )
    };
    if n != size {
        return (0, 0);
    }
    (ti.pti_resident_size, ti.pti_threadnum.max(0) as u32)
}

#[cfg(target_os = "macos")]
fn system_memory() -> u64 {
    let mut v: u64 = 0;
    let mut len = std::mem::size_of::<u64>();
    // SAFETY: hw.memsize is a 64-bit integer; len bounds the write.
    let r = unsafe {
        libc::sysctlbyname(
            c"hw.memsize".as_ptr(),
            (&mut v as *mut u64).cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    if r == 0 { v } else { 0 }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn load_avg() -> Option<[f64; 3]> {
    None
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn rss_and_threads() -> (u64, u32) {
    (0, 0)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn system_memory() -> u64 {
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proc_files_parse_like_go() {
        assert_eq!(
            parse_loadavg("0.52 0.41 0.30 2/345 6789\n"),
            Some([0.52, 0.41, 0.30])
        );
        assert_eq!(parse_loadavg("0.5 x 0.3"), None);
        assert_eq!(parse_loadavg("0.5"), None);
        let status = "Name:\tmumble-neo\nVmPeak:\t  2000 kB\nVmRSS:\t   51200 kB\nThreads:\t17\n";
        assert_eq!(proc_kb(status, "VmRSS:"), 51200 * 1024);
        assert_eq!(proc_field(status, "Threads:"), Some(17));
        assert_eq!(proc_kb(status, "VmSwap:"), 0);
        assert_eq!(
            proc_kb("MemTotal:       16318496 kB\n", "MemTotal:"),
            16318496 * 1024
        );
    }

    /// The real reading on this machine: CPU time and disk on every Unix;
    /// the load, the resident set, the threads and the memory on Linux and
    /// macOS (Go: TestRunSamples checks the Linux ones).
    #[test]
    fn reads_this_process() {
        let dir = tempfile::tempdir().unwrap();
        let s = Reader.read(dir.path().to_str().unwrap());
        if cfg!(unix) {
            assert!(s.cpu_ok && s.disk_ok && s.disk_total > 0, "{s:?}");
        }
        if cfg!(any(target_os = "linux", target_os = "macos")) {
            assert!(
                s.load_ok && s.rss > 0 && s.threads > 0 && s.mem_total >= s.rss,
                "{s:?}"
            );
            assert_eq!(s.runtime_bytes, s.rss);
        }
    }
}
