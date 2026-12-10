// What scripts/shots/macos.mjs needs done in the mumble-neo-mac VM's GUI
// session that has no command-line tool (built there with swiftc, run
// through tart exec):
//
//   mac-helper windows <pid>         the process's on-screen windows, one per line:
//                                    <CGWindowID> <layer> <x> <y> <width> <height> <name>
//   mac-helper display               the main display's mode: <w>x<h>@<pixelW>x<pixelH>
//   mac-helper display <mode>        switch to that mode for this login session
//   mac-helper display restore       back to the user's permanent mode
//   mac-helper hide-others <name>    hide every regular app but Finder and <name>
//   mac-helper focus <window id>     click the window's title bar, park the pointer
//
// The display's default is 1024x768 points (2x), too small for a 1280x800
// window; it offers HiDPI modes up to 1600x1000 points (3200x2000 pixels).
// hide-others uses NSRunningApplication.hide(), which needs no Automation
// permission (System Events does, and the VM has not granted it).
import AppKit
import CoreGraphics
import Foundation

func fail(_ text: String) -> Never {
    FileHandle.standardError.write(Data("mac-helper: \(text)\n".utf8))
    exit(1)
}

func describe(_ m: CGDisplayMode) -> String { "\(m.width)x\(m.height)@\(m.pixelWidth)x\(m.pixelHeight)" }

let args = Array(CommandLine.arguments.dropFirst())
switch args.first {
case "windows":
    guard args.count == 2, let pid = Int(args[1]) else { fail("usage: windows <pid>") }
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    for w in list where (w[kCGWindowOwnerPID as String] as? Int) == pid {
        let b = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
        let n = { (k: String) in Int((b[k] as? Double) ?? 0) }
        print(w[kCGWindowNumber as String] ?? 0, w[kCGWindowLayer as String] ?? 0, n("X"), n("Y"), n("Width"), n("Height"),
              w[kCGWindowName as String] as? String ?? "")
    }
case "display":
    let display = CGMainDisplayID()
    guard let current = CGDisplayCopyDisplayMode(display) else { fail("no display mode") }
    if args.count < 2 {
        print(describe(current))
        exit(0)
    }
    if args[1] == "restore" {
        CGRestorePermanentDisplayConfiguration()
        print(describe(CGDisplayCopyDisplayMode(display)!))
        exit(0)
    }
    if describe(current) == args[1] {
        print(args[1])
        exit(0)
    }
    let opts = [kCGDisplayShowDuplicateLowResolutionModes: true] as CFDictionary
    let modes = CGDisplayCopyAllDisplayModes(display, opts) as? [CGDisplayMode] ?? []
    guard let mode = modes.first(where: { describe($0) == args[1] && $0.isUsableForDesktopGUI() }) else {
        fail("no mode \(args[1]); have \(modes.map(describe).joined(separator: " "))")
    }
    var config: CGDisplayConfigRef?
    guard CGBeginDisplayConfiguration(&config) == .success else { fail("cannot configure the display") }
    CGConfigureDisplayWithDisplayMode(config, display, mode, nil)
    guard CGCompleteDisplayConfiguration(config, .forSession) == .success else { fail("the switch to \(args[1]) failed") }
    print(describe(CGDisplayCopyDisplayMode(display)!))
case "hide-others":
    let keep = Set(["com.apple.finder"])
    let name = args.count > 1 ? args[1] : ""
    for app in NSWorkspace.shared.runningApplications where app.activationPolicy == .regular {
        if keep.contains(app.bundleIdentifier ?? "") || app.localizedName == name || app.processIdentifier == getpid() { continue }
        app.hide()
    }
case "focus":
    // A click in the window's title bar makes its app active and the window
    // key: an app started from the guest agent is not allowed to activate
    // itself (macOS 14's cooperative activation), and an inactive window
    // draws grey traffic lights, grey sidebar text and grey switches. Then
    // the pointer goes to the left edge of the screen, off every window.
    guard args.count == 2, let id = Int(args[1]) else { fail("usage: focus <window id>") }
    let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(id)) as? [[String: Any]] ?? []
    guard let info = list.first, let owner = info[kCGWindowOwnerPID as String] as? Int32,
          let b = info[kCGWindowBounds as String] as? [String: Any],
          let x = b["X"] as? Double, let y = b["Y"] as? Double, let w = b["Width"] as? Double else { fail("no window \(id)") }
    // Two empty spots of the title bar, in case something covers the first.
    var active = false
    for fx in [0.45, 0.2] where !active {
        let at = CGPoint(x: x + w * fx, y: y + 14)
        for t in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
            CGEvent(mouseEventSource: nil, mouseType: t, mouseCursorPosition: at, mouseButton: .left)?.post(tap: .cghidEventTap)
            usleep(80_000)
        }
        // NSWorkspace's frontmost app is updated from the run loop.
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.5))
        active = NSWorkspace.shared.frontmostApplication?.processIdentifier == owner
    }
    let park = CGPoint(x: 1, y: (NSScreen.main?.frame.height ?? 800) / 2)
    CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: park, mouseButton: .left)?.post(tap: .cghidEventTap)
    if !active { fail("the window's app did not become active (is something covering its title bar?)") }
default:
    fail("usage: windows <pid> | display [<mode>|restore] | hide-others [<name>] | focus <window id>")
}
