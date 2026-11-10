//! The app's own settings: one JSON file in the app's config directory
//! (mumble-neo-desktop.json), the same shape as desktop/src/store.ts. The web
//! client keeps its own state (identity key, preferences) in the page's storage,
//! per origin, in the web view's persistent data store; none of it is here.
//!
//! Written atomically (temp file and rename) on every change.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub maximized: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Server {
    pub address: String,
    /// Milliseconds since the epoch.
    pub last_used: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    pub version: u32,
    /// Servers opened before, most recent first.
    pub servers: Vec<Server>,
    /// The server to open on launch; None after "Switch server".
    pub last: Option<String>,
    /// Trust-on-first-use pins: address -> SHA-256 of the page certificate (AA:BB:…).
    pub pins: BTreeMap<String, String>,
    pub bounds: Option<Bounds>,
    pub ptt_key: Option<String>,
    pub close_to_tray: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            version: 1,
            servers: Vec::new(),
            last: None,
            pins: BTreeMap::new(),
            bounds: None,
            ptt_key: None,
            close_to_tray: true,
        }
    }
}

/// The settings and where they live.
pub struct Store {
    file: PathBuf,
    config: Mutex<Config>,
}

impl Store {
    /// Loads `dir/mumble-neo-desktop.json`, or starts empty when it is missing or broken.
    pub fn load(dir: &Path) -> Self {
        let file = dir.join("mumble-neo-desktop.json");
        let config = fs::read(&file)
            .ok()
            .and_then(|raw| serde_json::from_slice::<Config>(&raw).ok())
            .map(|mut c| {
                c.version = 1;
                c
            })
            .unwrap_or_default();
        Self {
            file,
            config: Mutex::new(config),
        }
    }

    pub fn get(&self) -> Config {
        self.config.lock().unwrap().clone()
    }

    pub fn update(&self, change: impl FnOnce(&mut Config)) {
        let snapshot = {
            let mut config = self.config.lock().unwrap();
            change(&mut config);
            config.clone()
        };
        if let Err(err) = self.save(&snapshot) {
            eprintln!("mumble-neo: cannot save {}: {err}", self.file.display());
        }
    }

    fn save(&self, config: &Config) -> std::io::Result<()> {
        if let Some(dir) = self.file.parent() {
            fs::create_dir_all(dir)?;
        }
        let tmp = self.file.with_extension(format!("json.{}.tmp", std::process::id()));
        fs::write(&tmp, serde_json::to_vec_pretty(config)?)?;
        fs::rename(tmp, &self.file)
    }

    /// Remembers `address` as used now, most recent first, and as the one to reopen.
    pub fn touch_server(&self, address: &str) {
        let now = now_ms();
        self.update(|c| {
            c.servers.retain(|s| s.address != address);
            c.servers.insert(
                0,
                Server {
                    address: address.to_owned(),
                    last_used: now,
                },
            );
            c.servers.truncate(30);
            c.last = Some(address.to_owned());
        });
    }

    /// Forgets a server and its pin. The web view's storage for it stays, so the
    /// server still knows this identity.
    pub fn forget_server(&self, address: &str) {
        self.update(|c| {
            c.servers.retain(|s| s.address != address);
            c.pins.remove(address);
            if c.last.as_deref() == Some(address) {
                c.last = None;
            }
        });
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mnd-store-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn remembers_servers_most_recent_first_and_survives_a_reload() {
        let dir = temp_dir("order");
        let store = Store::load(&dir);
        store.touch_server("a:1");
        store.touch_server("b:2");
        store.touch_server("a:1");
        store.update(|c| {
            c.pins.insert("a:1".into(), "AA:BB".into());
        });
        let again = Store::load(&dir).get();
        let order: Vec<_> = again.servers.iter().map(|s| s.address.as_str()).collect();
        assert_eq!(order, ["a:1", "b:2"]);
        assert_eq!(again.last.as_deref(), Some("a:1"));

        store.forget_server("a:1");
        let after = Store::load(&dir).get();
        assert!(after.pins.is_empty());
        assert_eq!(after.last, None);
        assert_eq!(after.servers.len(), 1);
    }

    #[test]
    fn reads_the_electron_apps_file_shape() {
        let dir = temp_dir("shape");
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("mumble-neo-desktop.json"),
            r#"{"version":1,"servers":[{"address":"x:1","lastUsed":5}],"last":"x:1",
               "pins":{"x:1":"AA"},"bounds":null,"pttKey":"F8","closeToTray":false}"#,
        )
        .unwrap();
        let c = Store::load(&dir).get();
        assert_eq!(c.ptt_key.as_deref(), Some("F8"));
        assert!(!c.close_to_tray);
        assert_eq!(c.servers[0].last_used, 5);
    }

    #[test]
    fn a_broken_file_starts_empty() {
        let dir = temp_dir("broken");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("mumble-neo-desktop.json"), b"{not json").unwrap();
        assert!(Store::load(&dir).get().servers.is_empty());
    }
}
