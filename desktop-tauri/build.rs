fn main() {
    // Inline plugins, so their commands get permissions that a runtime capability
    // for the chosen server's origin can grant:
    //   neo-bridge     bridge.rs: window.neoDesktop's commands (neo-bridge:default)
    //   native-chrome  toolbar.rs: window.neoNativeChrome's commands (native-chrome:default)
    let bridge = tauri_build::InlinedPlugin::new()
        .commands(&["subscribe", "set_ptt_key", "set_badge", "set_status", "switch_server"])
        .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands);
    let native_chrome = tauri_build::InlinedPlugin::new()
        .commands(&["hello", "set_toolbar"])
        .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands);
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .plugin("neo-bridge", bridge)
            .plugin("native-chrome", native_chrome),
    )
    .expect("tauri-build failed");
}
