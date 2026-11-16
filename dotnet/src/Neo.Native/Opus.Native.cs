using System.Runtime.InteropServices;

namespace Neo.Native;

// The rest of the opus binding Neo.Audio's voice codec needs (Opus.cs has the
// scaffold's part): the remaining ctl request numbers of opus_defines.h and
// the packet inspectors. Kept in its own file so it does not collide with
// work on the libneo binding.
public static unsafe partial class Opus
{
    public const int SetApplicationRequest = 4000;
    public const int GetApplicationRequest = 4001;
    public const int SetVbrRequest = 4006;
    public const int GetVbrRequest = 4007;
    public const int SetComplexityRequest = 4010;
    public const int GetComplexityRequest = 4011;
    public const int GetInbandFecRequest = 4013;
    public const int GetPacketLossPercRequest = 4015;
    public const int GetDtxRequest = 4017;
    public const int GetSignalRequest = 4025;
    public const int GetLookaheadRequest = 4027;

    public const int SignalVoice = 3001;
    public const int SignalMusic = 3002;

    /// <summary>1 when the packet carries SILK LBRR (in-band FEC) data, 0 when not, or a negative error.</summary>
    [LibraryImport(NativeLibraries.Opus)]
    public static partial int opus_packet_has_lbrr(byte* packet, int len);

    [LibraryImport(NativeLibraries.Opus)]
    public static partial int opus_packet_get_samples_per_frame(byte* data, int fs);

    [LibraryImport(NativeLibraries.Opus)]
    public static partial int opus_packet_get_nb_frames(byte* packet, int len);
}
