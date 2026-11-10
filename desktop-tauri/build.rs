fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().plugin(
        // bridge.rs: window.neoDesktop's commands, granted at runtime to the chosen
        // server's origin only. Declaring them here makes Tauri generate their
        // permissions (neo-bridge:default allows all of them).
        "neo-bridge",
        tauri_build::InlinedPlugin::new()
            .commands(&["subscribe", "set_ptt_key", "set_badge", "set_status", "switch_server"])
            .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands),
    ))
    .expect("tauri-build failed");
}
