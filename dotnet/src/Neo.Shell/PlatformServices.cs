// The OS pieces a shell hands AppServices and EngineFactory: each is a
// factory, called once when (and only if) it is needed, and its failure is
// survived the way the shell always did (a temporary identity key, passwords
// in memory, avatars as initials). Windows: Neo.Platform's WASAPI backend,
// CNG key, Credential Manager and WIC codec (App.xaml.cs).

using Neo.Audio;
using Neo.Core;

namespace Neo.Shell;

public sealed class PlatformServices
{
    /// <summary>The OS audio devices, for the live engine outside test mode (test mode takes Neo.Audio's virtual device).</summary>
    public required Func<IAudioBackend> AudioBackend { get; init; }

    /// <summary>The OS key store that keeps the identity key (not used with NEO_IDENTITY_FILE, or when ephemeral).</summary>
    public required Func<IIdentityKeySource> IdentityKeys { get; init; }

    /// <summary>Where remembered passwords are kept (not used when ephemeral).</summary>
    public required Func<ISecretStore> Secrets { get; init; }

    /// <summary>The avatars' image codec (null, or one that throws: avatars show initials).</summary>
    public Func<IImageCodec?>? ImageCodec { get; init; }

    /// <summary>
    /// The OS cameras (Windows: Media Foundation; Linux: PipeWire / V4L2), for
    /// sending camera video. Null (or a factory that returns null or throws):
    /// cameras are received, never sent. Test mode takes Neo.Video's synthetic
    /// camera instead (NEO_TEST_CAMERA).
    /// </summary>
    public Func<Neo.Video.ICameraDevices?>? CameraDevices { get; init; }

    /// <summary>
    /// Where the avatars' blob cache lives on disk (null: the data directory's
    /// blobs/, as on Windows, where that is %LOCALAPPDATA%). Linux: $XDG_CACHE_HOME/mumble-neo/blobs.
    /// </summary>
    public string? BlobCacheDirectory { get; init; }

    /// <summary>No OS at all: the virtual audio device, keys and passwords in memory, no codec (tests).</summary>
    public static PlatformServices None { get; } = new()
    {
        AudioBackend = () => new VirtualAudioBackend(new VirtualDeviceOptions { Clock = VirtualClock.RealTime }),
        IdentityKeys = () => new StorageKeySource(new MemoryKeyStorage()),
        Secrets = () => new MemorySecrets(),
    };
}

/// <summary>Plays a chat cue (message, join, leave) outside the voice engine; false when the OS refused it.</summary>
public interface ICuePlayer
{
    bool Play(ChatSound sound);
}

/// <summary>The unread count on the app's icon (Windows: the taskbar overlay; Linux: the launcher entry).</summary>
public interface IBadge : IDisposable
{
    /// <summary>Show the count (0 removes the badge); negative when the OS refused it.</summary>
    int SetCount(int count);
}
