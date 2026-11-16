// Where a test can run. Pure logic runs everywhere (the host's
// `dotnet test` included); the rest needs Linux and, for D-Bus, a session
// bus; the tray and the portal need the logged-in GNOME session (run them
// through linux/vm/run-session.sh, which sets WAYLAND_DISPLAY and the bus).
// xUnit 2 decides skips at discovery, so these are attributes.

using System.Runtime.Versioning;

[assembly: SupportedOSPlatform("linux")]

namespace Neo.Platform.Linux.Tests;

/// <summary>Linux only (system libraries: libsecret, GdkPixbuf).</summary>
public sealed class LinuxFactAttribute : FactAttribute
{
    public LinuxFactAttribute()
    {
        if (!OperatingSystem.IsLinux()) Skip = "Linux only";
    }
}

/// <summary>Linux with a D-Bus session bus.</summary>
public sealed class SessionBusFactAttribute : FactAttribute
{
    public SessionBusFactAttribute()
    {
        if (!OperatingSystem.IsLinux()) Skip = "Linux only";
        else if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("DBUS_SESSION_BUS_ADDRESS"))) Skip = "no D-Bus session bus";
    }
}

/// <summary>Inside the graphical session (GNOME Shell with the AppIndicator extension, xdg-desktop-portal).</summary>
public sealed class DesktopFactAttribute : FactAttribute
{
    public DesktopFactAttribute()
    {
        if (!OperatingSystem.IsLinux()) Skip = "Linux only";
        else if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("DBUS_SESSION_BUS_ADDRESS"))) Skip = "no D-Bus session bus";
        else if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("WAYLAND_DISPLAY"))) Skip = "not in the graphical session (run through linux/vm/run-session.sh)";
    }
}
