// Global hot keys: a WH_KEYBOARD_LL hook on its own thread (with the message
// loop a low-level hook needs), watching the keys GlobalKeyPlan.Wanted
// asks for: the global push-to-talk accelerator and the voice-target keys.
// Unlike RegisterHotKey it sees key-up too, which push-to-talk needs, needs no
// admin rights, and never swallows a key: every event goes on to the next
// hook and the focused app.
//
// Matching: a registration goes down when its virtual key goes down with
// exactly its modifiers held (Shift, Ctrl, Alt, Win; tracked from the hook's
// own events), once (auto-repeat is ignored); it goes up when that key comes
// up, whatever the modifiers do meanwhile. A voice-target key is matched by
// its KeyboardEvent.code too, using the extended flag, so the numpad's Enter
// is not the main Enter and Num-Lock-off numpad keys are not the arrows.
//
// KeyDown/KeyUp are raised through the SynchronizationContext given (the UI
// thread), or on the hook thread, which must then return quickly: Windows
// drops a low-level hook that keeps it waiting (LowLevelHooksTimeout).
//
// Test seams: Inject runs an event through the same matching without the OS;
// InputInjection.SendKey sends a real one (SendInput), which the hook sees in
// the interactive desktop session.

using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Neo.Core;

namespace Neo.Platform.Input;

[SupportedOSPlatform("windows")]
public sealed partial class GlobalKeyHook : IDisposable
{
    private const int WH_KEYBOARD_LL = 13;
    private const uint WM_KEYDOWN = 0x100, WM_KEYUP = 0x101, WM_SYSKEYDOWN = 0x104, WM_SYSKEYUP = 0x105, WM_QUIT = 0x12;
    private const uint LLKHF_EXTENDED = 0x01;

    [ThreadStatic] private static GlobalKeyHook? t_hook;

    private readonly SynchronizationContext? _context;
    private readonly object _lock = new();
    private GlobalKeyPlan.Registration[] _plan = [];
    private readonly Dictionary<uint, GlobalKeyPlan.Registration> _active = [];
    private KeyModifiers _held;
    private Thread? _thread;
    private uint _threadId;
    private nint _hook;

    public GlobalKeyHook(SynchronizationContext? context = null) => _context = context;

    /// <summary>A registered key went down (exact modifiers).</summary>
    public event Action<GlobalKeyPlan.Registration>? KeyDown;

    /// <summary>A key that went down came up.</summary>
    public event Action<GlobalKeyPlan.Registration>? KeyUp;

    /// <summary>Every event the hook saw (vk, down, extended): diagnostics and tests. Raised on the hook thread.</summary>
    public event Action<int, bool, bool>? RawEvent;

    public bool Running => _hook != 0;

    /// <summary>Install the hook on its own thread; throws when Windows refuses it.</summary>
    public void Start()
    {
        if (_thread is not null) return;
        using var ready = new ManualResetEventSlim();
        Exception? error = null;
        _thread = new Thread(() =>
        {
            _threadId = GetCurrentThreadId();
            t_hook = this;
            unsafe
            {
                _hook = SetWindowsHookExW(WH_KEYBOARD_LL, &HookProc, GetModuleHandleW(0), 0);
            }
            if (_hook == 0) error = new System.ComponentModel.Win32Exception(Marshal.GetLastPInvokeError(), "SetWindowsHookEx(WH_KEYBOARD_LL)");
            ready.Set();
            if (_hook == 0) return;
            try
            {
                while (GetMessageW(out var msg, 0, 0, 0) > 0)
                {
                    TranslateMessage(msg);
                    DispatchMessageW(msg);
                }
            }
            finally
            {
                UnhookWindowsHookEx(_hook);
                _hook = 0;
                t_hook = null;
            }
        })
        { Name = "neo.keys.hook", IsBackground = true, Priority = ThreadPriority.AboveNormal };
        _thread.Start();
        ready.Wait();
        if (error is not null)
        {
            _thread.Join();
            _thread = null;
            throw error;
        }
    }

    /// <summary>The keys to watch (GlobalKeyPlan.Wanted). Keys held down that are no longer wanted go up.</summary>
    public void SetPlan(IEnumerable<GlobalKeyPlan.Registration> registrations)
    {
        var released = new List<GlobalKeyPlan.Registration>();
        lock (_lock)
        {
            _plan = registrations.ToArray();
            foreach (var (id, reg) in _active.ToList())
            {
                if (_plan.Contains(reg)) continue;
                _active.Remove(id);
                released.Add(reg);
            }
        }
        foreach (var r in released) Raise(KeyUp, r);
    }

    public IReadOnlyList<GlobalKeyPlan.Registration> Plan
    {
        get
        {
            lock (_lock) return _plan;
        }
    }

    /// <summary>Test seam: run one key event through the matching, as if the hook had seen it.</summary>
    public void Inject(int vk, bool down, bool extended = false) => Process(vk, down, extended);

    public void Dispose()
    {
        if (_thread is null) return;
        PostThreadMessageW(_threadId, WM_QUIT, 0, 0);
        _thread.Join();
        _thread = null;
    }

    private void Process(int vk, bool down, bool extended)
    {
        List<(Action<GlobalKeyPlan.Registration>?, GlobalKeyPlan.Registration)>? raise = null;
        lock (_lock)
        {
            if (ModifierOf(vk) is { } m)
            {
                _held = down ? _held | m : _held & ~m;
            }
            if (down)
            {
                foreach (var r in _plan)
                {
                    if (r.VirtualKey != vk || _active.ContainsKey(r.Id)) continue;
                    if ((_held & ChordMask) != (r.Modifiers & ChordMask)) continue;
                    if (r.Action is GlobalKeyPlan.HotKeyAction.Binding b && KeyCodes.Code(vk, extended) is { } code && code != b.Code) continue;
                    _active[r.Id] = r;
                    (raise ??= []).Add((KeyDown, r));
                }
            }
            else
            {
                foreach (var (id, r) in _active.ToList())
                {
                    if (r.VirtualKey != vk) continue;
                    _active.Remove(id);
                    (raise ??= []).Add((KeyUp, r));
                }
            }
        }
        if (raise is null) return;
        foreach (var (e, r) in raise) Raise(e, r);
    }

    private const KeyModifiers ChordMask = KeyModifiers.Shift | KeyModifiers.Control | KeyModifiers.Alt | KeyModifiers.Win;

    private static KeyModifiers? ModifierOf(int vk) => vk switch
    {
        KeyCodes.VkShift or KeyCodes.VkLShift or KeyCodes.VkRShift => KeyModifiers.Shift,
        KeyCodes.VkControl or KeyCodes.VkLControl or KeyCodes.VkRControl => KeyModifiers.Control,
        KeyCodes.VkMenu or KeyCodes.VkLMenu or KeyCodes.VkRMenu => KeyModifiers.Alt,
        KeyCodes.VkLWin or KeyCodes.VkRWin => KeyModifiers.Win,
        _ => null,
    };

    private void Raise(Action<GlobalKeyPlan.Registration>? handler, GlobalKeyPlan.Registration r)
    {
        if (handler is null) return;
        if (_context is { } c) c.Post(_ => handler(r), null);
        else handler(r);
    }

    [UnmanagedCallersOnly]
    private static unsafe nint HookProc(int code, nint wParam, nint lParam)
    {
        if (code >= 0 && t_hook is { } self)
        {
            var k = (KbdLlHookStruct*)lParam;
            var msg = (uint)wParam;
            var down = msg is WM_KEYDOWN or WM_SYSKEYDOWN;
            var up = msg is WM_KEYUP or WM_SYSKEYUP;
            if (down || up)
            {
                try
                {
                    var ext = (k->Flags & LLKHF_EXTENDED) != 0;
                    self.RawEvent?.Invoke((int)k->VkCode, down, ext);
                    self.Process((int)k->VkCode, down, ext);
                }
                catch
                {
                    // Never let an exception unwind into user32.
                }
            }
        }
        return CallNextHookEx(0, code, wParam, lParam);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KbdLlHookStruct
    {
        public uint VkCode;
        public uint ScanCode;
        public uint Flags;
        public uint Time;
        public nuint ExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Msg
    {
        public nint Hwnd;
        public uint Message;
        public nint WParam;
        public nint LParam;
        public uint Time;
        public int X, Y;
        public uint Private;
    }

    [LibraryImport("user32.dll", SetLastError = true)]
    private static unsafe partial nint SetWindowsHookExW(int idHook, delegate* unmanaged<int, nint, nint, nint> proc, nint module, uint threadId);

    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool UnhookWindowsHookEx(nint hook);

    [LibraryImport("user32.dll")]
    private static partial nint CallNextHookEx(nint hook, int code, nint wParam, nint lParam);

    [LibraryImport("user32.dll")]
    private static partial int GetMessageW(out Msg msg, nint hwnd, uint min, uint max);

    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool TranslateMessage(in Msg msg);

    [LibraryImport("user32.dll")]
    private static partial nint DispatchMessageW(in Msg msg);

    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool PostThreadMessageW(uint threadId, uint msg, nint wParam, nint lParam);

    [LibraryImport("kernel32.dll")]
    private static partial uint GetCurrentThreadId();

    [LibraryImport("kernel32.dll")]
    private static partial nint GetModuleHandleW(nint name);
}

/// <summary>Real keyboard input through SendInput (tests and the spike; needs the interactive desktop).</summary>
[SupportedOSPlatform("windows")]
public static partial class InputInjection
{
    private const uint INPUT_KEYBOARD = 1, KEYEVENTF_EXTENDEDKEY = 0x1, KEYEVENTF_KEYUP = 0x2;

    /// <summary>Send one key event; false when Windows did not take it (no desktop, UIPI).</summary>
    public static unsafe bool SendKey(int vk, bool down, bool extended = false)
    {
        var input = new KeyInput
        {
            Type = INPUT_KEYBOARD,
            Vk = (ushort)vk,
            Scan = (ushort)MapVirtualKeyW((uint)vk, 0),
            Flags = (down ? 0 : KEYEVENTF_KEYUP) | (extended ? KEYEVENTF_EXTENDEDKEY : 0),
        };
        return SendInput(1, &input, sizeof(KeyInput)) == 1;
    }

    /// <summary>INPUT with a KEYBDINPUT (40 bytes on 64-bit).</summary>
    [StructLayout(LayoutKind.Explicit, Size = 40)]
    private struct KeyInput
    {
        [FieldOffset(0)] public uint Type;
        [FieldOffset(8)] public ushort Vk;
        [FieldOffset(10)] public ushort Scan;
        [FieldOffset(12)] public uint Flags;
        [FieldOffset(16)] public uint Time;
        [FieldOffset(24)] public nuint ExtraInfo;
    }

    [LibraryImport("user32.dll", SetLastError = true)]
    private static unsafe partial uint SendInput(uint count, KeyInput* inputs, int size);

    [LibraryImport("user32.dll")]
    private static partial uint MapVirtualKeyW(uint code, uint mapType);
}
