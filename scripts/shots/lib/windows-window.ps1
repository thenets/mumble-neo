<#
Part of scripts/shots/windows.mjs (docs/screenshots.md): runs in the VM's
desktop session (windows/vm/run-interactive.ps1), where the app's windows
are, and acts on one top-level window of a process, found by its exact title.

  -Place x,y,w,h   move and size the window so that what is VISIBLE (DWM's
                   extended frame bounds: no invisible resize borders) is
                   that rectangle, in physical pixels
  -Out path.png    a PNG of the window: PrintWindow(PW_RENDERFULLCONTENT)
                   (WinUI's composition content too, whatever covers the
                   window, never the mouse pointer), cropped to the extended
                   frame bounds, the rounded Windows 11 corners made
                   transparent (antialiased, -Radius px)
  -Park x,y        put the mouse pointer there first (somewhere no hover
                   state shows)
  -Click x,y       if the window is not the active one, click there (relative
                   to its visible frame: a bare spot of its title bar), so the
                   title bar is drawn as active

Prints "window hwnd= rect= frame= dpi= active=" and, with -Out, "saved w= h=".
#>
param(
    [Parameter(Mandatory = $true)][int]$ProcessId,
    [Parameter(Mandatory = $true)][string]$Title,
    [string]$Place,
    [string]$Out,
    [string]$Park,
    [string]$Click,
    [int]$Radius = 8
)
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;

public static class NeoShotWin
{
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
    public delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint flags);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr c);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size);

    public static IntPtr Find(uint pid, string title)
    {
        IntPtr found = IntPtr.Zero;
        EnumWindows((h, l) =>
        {
            uint p; GetWindowThreadProcessId(h, out p);
            if (p != pid || !IsWindowVisible(h)) return true;
            var sb = new StringBuilder(512); GetWindowText(h, sb, 512);
            if (sb.ToString() == title) { found = h; return false; }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    public static RECT Frame(IntPtr h)
    {
        RECT r;
        if (DwmGetWindowAttribute(h, 9 /* DWMWA_EXTENDED_FRAME_BOUNDS */, out r, Marshal.SizeOf(typeof(RECT))) != 0) GetWindowRect(h, out r);
        return r;
    }

    /// <summary>Move/size so the extended frame bounds become (x, y, w, h).</summary>
    public static void Place(IntPtr h, int x, int y, int w, int hh)
    {
        RECT r, f; GetWindowRect(h, out r); f = Frame(h);
        int dl = f.L - r.L, dt = f.T - r.T, dr = r.R - f.R, db = r.B - f.B;
        SetWindowPos(h, IntPtr.Zero, x - dl, y - dt, w + dl + dr, hh + dt + db, 0x0004 | 0x0010 /* NOZORDER | NOACTIVATE */);
    }

    public static string Shot(IntPtr h, string path, int radius)
    {
        RECT r, f; GetWindowRect(h, out r); f = Frame(h);
        int w = r.R - r.L, hh = r.B - r.T;
        using (var full = new Bitmap(w, hh, PixelFormat.Format32bppArgb))
        {
            using (var g = Graphics.FromImage(full))
            {
                IntPtr dc = g.GetHdc();
                bool ok = PrintWindow(h, dc, 2 /* PW_RENDERFULLCONTENT */);
                g.ReleaseHdc(dc);
                if (!ok) throw new Exception("PrintWindow failed");
            }
            int cx = f.L - r.L, cy = f.T - r.T, cw = f.R - f.L, ch = f.B - f.T;
            using (var crop = full.Clone(new Rectangle(cx, cy, cw, ch), PixelFormat.Format32bppArgb))
            {
                var data = crop.LockBits(new Rectangle(0, 0, cw, ch), ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
                var px = new byte[data.Stride * ch];
                Marshal.Copy(data.Scan0, px, 0, px.Length);
                var src = (byte[])px.Clone();
                for (int y = 0; y < ch; y++)
                    for (int x = 0; x < cw; x++)
                    {
                        int i = y * data.Stride + x * 4;
                        double outer = Coverage(x, y, 0, cw, ch, radius);
                        double inner = Coverage(x, y, 1, cw, ch, radius - 1);
                        if (outer >= 1 && inner >= 1) { px[i + 3] = 255; continue; }
                        // The 1 px window border, which PrintWindow leaves black: the content
                        // just inside it, 20% darker (Windows 11's light frame), antialiased
                        // along the rounded corners, transparent outside them.
                        int sx = Math.Min(Math.Max(x, 1 + radius / 2), cw - 2 - radius / 2), sy = Math.Min(Math.Max(y, 1 + radius / 2), ch - 2 - radius / 2);
                        if (x > radius && x < cw - 1 - radius) sx = x;
                        if (y > radius && y < ch - 1 - radius) sy = y;
                        int j = sy * data.Stride + sx * 4;
                        double edge = outer > 0 ? (outer - inner) / outer : 0;
                        for (int k = 0; k < 3; k++) px[i + k] = (byte)Math.Round(src[j + k] * (1 - 0.2 * edge));
                        px[i + 3] = (byte)Math.Round(255 * outer);
                    }
                Marshal.Copy(px, 0, data.Scan0, px.Length);
                crop.UnlockBits(data);
                crop.Save(path, ImageFormat.Png);
            }
            return "saved w=" + cw + " h=" + ch;
        }
    }

    /// <summary>How much of pixel (x, y) is inside the w x h rectangle inset by `inset`, its corners of radius r (4x4 supersampled).</summary>
    static double Coverage(int x, int y, int inset, int w, int h, int r)
    {
        int n = 0;
        for (int sy = 0; sy < 4; sy++)
            for (int sx = 0; sx < 4; sx++)
            {
                double px = x + (sx + 0.5) / 4, py = y + (sy + 0.5) / 4;
                double l = inset, t = inset, rr = w - inset, b = h - inset;
                if (px < l || px > rr || py < t || py > b) continue;
                double ox = px < l + r ? l + r : px > rr - r ? rr - r : px;
                double oy = py < t + r ? t + r : py > b - r ? b - r : py;
                double dx = px - ox, dy = py - oy;
                if (dx * dx + dy * dy <= (double)r * r) n++;
            }
        return n / 16.0;
    }

    /// <summary>
    /// Make the window the active one (its title bar drawn as active). This
    /// process may not take the foreground for it (the foreground lock), and a
    /// key press would make WinUI draw keyboard focus rectangles: a left click
    /// at (x, y), a point of the window's own empty title bar, does it as a
    /// user would.
    /// </summary>
    public static bool Activate(IntPtr h, int x, int y)
    {
        if (GetForegroundWindow() == h) return true;
        SetForegroundWindow(h);
        if (GetForegroundWindow() == h) return true;
        SetCursorPos(x, y);
        System.Threading.Thread.Sleep(100);
        mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);   // LEFTDOWN
        mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);   // LEFTUP
        System.Threading.Thread.Sleep(300);
        return GetForegroundWindow() == h;
    }
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, int data, UIntPtr extra);
}
'@
[void][NeoShotWin]::SetProcessDpiAwarenessContext([IntPtr](-4))   # per-monitor v2: physical pixels

$hwnd = [IntPtr]::Zero
$deadline = (Get-Date).AddSeconds(20)
while ($hwnd -eq [IntPtr]::Zero) {
    $hwnd = [NeoShotWin]::Find([uint32]$ProcessId, $Title)
    if ($hwnd -ne [IntPtr]::Zero) { break }
    if ((Get-Date) -gt $deadline) { throw "no visible window '$Title' of process $ProcessId" }
    Start-Sleep -Milliseconds 250
}
if ($Place) {
    $p = $Place -split ','
    [NeoShotWin]::Place($hwnd, [int]$p[0], [int]$p[1], [int]$p[2], [int]$p[3])
    Start-Sleep -Milliseconds 300
}
$f = [NeoShotWin]::Frame($hwnd)
$active = $true
if ($Click) { $p = $Click -split ','; $active = [NeoShotWin]::Activate($hwnd, $f.L + [int]$p[0], $f.T + [int]$p[1]) }
if ($Park) { $p = $Park -split ','; [void][NeoShotWin]::SetCursorPos([int]$p[0], [int]$p[1]) }
$r = New-Object NeoShotWin+RECT; [void][NeoShotWin]::GetWindowRect($hwnd, [ref]$r)
Write-Output ("window hwnd={0} rect={1},{2},{3},{4} frame={5},{6},{7},{8} dpi={9} active={10}" -f $hwnd, $r.L, $r.T, $r.R, $r.B, $f.L, $f.T, $f.R, $f.B, [NeoShotWin]::GetDpiForWindow($hwnd), [int]$active)
# Windows 11's corner radius is 8 px at 100%, scaled with the window's DPI.
if ($Out) { Start-Sleep -Milliseconds 400; Write-Output ([NeoShotWin]::Shot($hwnd, $Out, [int][Math]::Round($Radius * [NeoShotWin]::GetDpiForWindow($hwnd) / 96.0))) }
