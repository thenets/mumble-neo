// The chat cues (message, join, leave), synthesised once by Neo.Core's
// ChatSounds (a port of the web's beep.ts) and played with winmm's PlaySound
// from memory, on the system's default output: they never go through the
// voice engine, so they are neither sent nor recorded. The Windows
// counterpart of macos/Sources/NeoApp/Sounds.swift.
//
// PlaySound needs nothing registered (it works unpackaged), and SND_ASYNC
// stops a cue that is still playing before the next starts, as NSSound's
// stop-then-play does on the Mac. The WAV bytes live on the pinned object
// heap: PlaySound reads them after it returns.

using System.Runtime.InteropServices;
using Neo.Core;

namespace Neo.App;

public sealed class ChatSoundPlayer : ICuePlayer
{
    private readonly Dictionary<ChatSound, byte[]> _wavs = [];

    /// <summary>Play a cue; false when PlaySound refused it (no output device, say).</summary>
    public bool Play(ChatSound s)
    {
        if (!_wavs.TryGetValue(s, out var wav))
        {
            var made = ChatSounds.Wav(s);
            wav = GC.AllocateArray<byte>(made.Length, pinned: true);
            made.CopyTo(wav, 0);
            _wavs[s] = wav;
        }
        try
        {
            return PlaySoundW(Marshal.UnsafeAddrOfPinnedArrayElement(wav, 0), 0, SND_ASYNC | SND_NODEFAULT | SND_MEMORY);
        }
        catch (Exception e) when (e is DllNotFoundException or EntryPointNotFoundException)
        {
            Log.Error("chat sound", e);
            return false;
        }
    }

    private const uint SND_ASYNC = 0x0001, SND_NODEFAULT = 0x0002, SND_MEMORY = 0x0004;

    [DllImport("winmm.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool PlaySoundW(nint sound, nint module, uint flags);
}
