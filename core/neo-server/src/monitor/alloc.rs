//! The heap figure of the status window. Go reports its heap (live and not
//! yet swept objects); Rust has no collector, so the nearest figure is what
//! the allocator handed out and was not given back. The binary installs
//! [`Counting`] as its global allocator (one relaxed atomic add or subtract
//! per allocation, on top of the system allocator); without it (the
//! library's tests) [`live_bytes`] is 0, "unknown".

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicU64, Ordering};

static LIVE: AtomicU64 = AtomicU64::new(0);

/// The system allocator, counting the bytes allocated and not freed.
pub struct Counting;

// SAFETY: every call is forwarded to `System` unchanged; only a counter is
// updated besides.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        let p = unsafe { System.alloc(l) };
        if !p.is_null() {
            LIVE.fetch_add(l.size() as u64, Ordering::Relaxed);
        }
        p
    }

    unsafe fn alloc_zeroed(&self, l: Layout) -> *mut u8 {
        let p = unsafe { System.alloc_zeroed(l) };
        if !p.is_null() {
            LIVE.fetch_add(l.size() as u64, Ordering::Relaxed);
        }
        p
    }

    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        unsafe { System.dealloc(p, l) };
        LIVE.fetch_sub(l.size() as u64, Ordering::Relaxed);
    }

    unsafe fn realloc(&self, p: *mut u8, l: Layout, new_size: usize) -> *mut u8 {
        let q = unsafe { System.realloc(p, l, new_size) };
        if !q.is_null() {
            if new_size >= l.size() {
                LIVE.fetch_add((new_size - l.size()) as u64, Ordering::Relaxed);
            } else {
                LIVE.fetch_sub((l.size() - new_size) as u64, Ordering::Relaxed);
            }
        }
        q
    }
}

/// Bytes allocated through [`Counting`] and not freed (0 when it is not
/// the global allocator).
pub fn live_bytes() -> u64 {
    LIVE.load(Ordering::Relaxed)
}
