// A plain Win32 top-level window on its own STA thread with a message loop,
// for the desktop-session tests and the spike (the taskbar badge needs a
// window with a taskbar button). Work runs on the window's thread through
// Run(); the loop records "TaskbarButtonCreated".

using System.Collections.Concurrent;
using System.Runtime.InteropServices;

namespace Neo.Platform.Tests;

public sealed partial class TestWindow : IDisposable
{
    private const uint WM_APP_RUN = 0x8001, WM_CLOSE = 0x10, WS_OVERLAPPEDWINDOW = 0x00CF0000, WS_VISIBLE = 0x10000000;
    private static uint s_taskbarCreated;
    private static volatile bool s_taskbarButton;

    private readonly Thread _thread;
    private readonly ConcurrentQueue<Action> _work = new();
    private readonly ManualResetEventSlim _ready = new();

    public nint Hwnd { get; private set; }

    /// <summary>Whether the taskbar has made this window's button (TaskbarButtonCreated came).</summary>
    public bool HasTaskbarButton => s_taskbarButton;

    public TestWindow(string title)
    {
        _thread = new Thread(() => Loop(title)) { IsBackground = true, Name = "test-window" };
        _thread.SetApartmentState(ApartmentState.STA);
        _thread.Start();
        _ready.Wait();
        if (Hwnd == 0) throw new InvalidOperationException("CreateWindowEx failed");
    }

    /// <summary>Run f on the window's thread and wait for it.</summary>
    public T Run<T>(Func<T> f)
    {
        T result = default!;
        Exception? error = null;
        using var done = new ManualResetEventSlim();
        _work.Enqueue(() =>
        {
            try
            {
                result = f();
            }
            catch (Exception e)
            {
                error = e;
            }
            done.Set();
        });
        PostMessageW(Hwnd, WM_APP_RUN, 0, 0);
        done.Wait();
        if (error is not null) throw error;
        return result;
    }

    public bool WaitForTaskbarButton(TimeSpan timeout)
    {
        var end = DateTime.UtcNow + timeout;
        while (!s_taskbarButton && DateTime.UtcNow < end) Thread.Sleep(50);
        return s_taskbarButton;
    }

    private unsafe void Loop(string title)
    {
        s_taskbarCreated = RegisterWindowMessageW("TaskbarButtonCreated");
        var cls = "NeoTestWindow" + Environment.CurrentManagedThreadId;
        fixed (char* clsName = cls)
        {
            var wc = new WndClass
            {
                WndProc = (nint)(delegate* unmanaged<nint, uint, nint, nint, nint>)&WndProc,
                Instance = GetModuleHandleW(0),
                ClassName = (nint)clsName,
                Background = 6, // COLOR_WINDOW + 1
            };
            RegisterClassW(&wc);
            Hwnd = CreateWindowExW(0, cls, title, WS_OVERLAPPEDWINDOW, 200, 200, 480, 240, 0, 0, wc.Instance, 0);
        }
        if (Hwnd != 0) Shell.TaskbarBadge.AllowTaskbarMessages(Hwnd);
        _ready.Set();
        if (Hwnd == 0) return;
        // The first ShowWindow of a process takes the STARTUPINFO show state
        // (hidden under run-interactive.ps1); the second one is honoured.
        ShowWindow(Hwnd, 5);
        ShowWindow(Hwnd, 5);
        while (GetMessageW(out var msg, 0, 0, 0) > 0)
        {
            if (msg.Message == WM_APP_RUN)
            {
                while (_work.TryDequeue(out var a)) a();
                continue;
            }
            TranslateMessage(msg);
            DispatchMessageW(msg);
        }
    }

    [UnmanagedCallersOnly]
    private static nint WndProc(nint hwnd, uint msg, nint w, nint l)
    {
        if (msg == s_taskbarCreated && s_taskbarCreated != 0) s_taskbarButton = true;
        if (msg == 0x2 /* WM_DESTROY */) PostQuitMessage(0);
        return DefWindowProcW(hwnd, msg, w, l);
    }

    public void Dispose()
    {
        if (Hwnd != 0) PostMessageW(Hwnd, WM_CLOSE, 0, 0);
        _thread.Join(5000);
        _ready.Dispose();
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WndClass
    {
        public uint Style;
        public nint WndProc;
        public int ClsExtra, WndExtra;
        public nint Instance, Icon, Cursor, Background, MenuName, ClassName;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Msg
    {
        public nint Hwnd;
        public uint Message;
        public nint WParam, LParam;
        public uint Time;
        public int X, Y;
        public uint Private;
    }

    [LibraryImport("user32.dll", StringMarshalling = StringMarshalling.Utf16)]
    private static partial uint RegisterWindowMessageW(string name);

    [LibraryImport("user32.dll")]
    private static unsafe partial ushort RegisterClassW(WndClass* wc);

    [LibraryImport("user32.dll", StringMarshalling = StringMarshalling.Utf16, SetLastError = true)]
    private static partial nint CreateWindowExW(uint exStyle, string cls, string title, uint style, int x, int y, int w, int h, nint parent, nint menu, nint instance, nint param);

    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool ShowWindow(nint hwnd, int cmd);

    [LibraryImport("user32.dll")]
    private static partial int GetMessageW(out Msg msg, nint hwnd, uint min, uint max);

    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool TranslateMessage(in Msg msg);

    [LibraryImport("user32.dll")]
    private static partial nint DispatchMessageW(in Msg msg);

    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool PostMessageW(nint hwnd, uint msg, nint w, nint l);

    [LibraryImport("user32.dll")]
    private static partial void PostQuitMessage(int code);

    [LibraryImport("user32.dll")]
    private static partial nint DefWindowProcW(nint hwnd, uint msg, nint w, nint l);

    [LibraryImport("kernel32.dll")]
    private static partial nint GetModuleHandleW(nint name);
}
