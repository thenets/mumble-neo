fn main() {
    // toolbar.rs: an inline plugin, so its commands get permissions a runtime
    // capability for the chosen server's origin can grant ("native-chrome:default").
    let native_chrome = tauri_build::InlinedPlugin::new()
        .commands(&["hello", "set_toolbar"])
        .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands);
    tauri_build::try_build(tauri_build::Attributes::new().plugin("native-chrome", native_chrome))
        .expect("tauri build");
}
