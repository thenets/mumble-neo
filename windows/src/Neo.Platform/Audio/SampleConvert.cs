// Sample format conversion between a WASAPI buffer and the engine's float32
// interleaved frames. Shared-mode streams are opened as float32 (with
// AUTOCONVERTPCM the audio engine converts), so this only runs when a device
// refuses that and its mix format is integer PCM. Real-time safe: no
// allocation, pointer loops only.

using Neo.Platform.Interop;

namespace Neo.Platform.Audio;

internal enum SampleKind { Float32, Int16, Int24, Int32 }

internal static unsafe class SampleConvert
{
    public static SampleKind? KindOf(in WaveFormatExtensible f)
    {
        if (f.IsFloat && f.BitsPerSample == 32) return SampleKind.Float32;
        if (!f.IsPcm) return null;
        return f.BitsPerSample switch
        {
            16 => SampleKind.Int16,
            24 => SampleKind.Int24,
            32 => SampleKind.Int32,
            _ => null,
        };
    }

    public static int BytesPerSample(SampleKind k) => k switch
    {
        SampleKind.Int16 => 2,
        SampleKind.Int24 => 3,
        _ => 4,
    };

    /// <summary>samples (frames x channels) from src into dst.</summary>
    public static void ToFloat(byte* src, Span<float> dst, SampleKind kind)
    {
        var n = dst.Length;
        switch (kind)
        {
            case SampleKind.Float32:
                new ReadOnlySpan<float>(src, n).CopyTo(dst);
                break;
            case SampleKind.Int16:
                {
                    var s = (short*)src;
                    for (var i = 0; i < n; i++) dst[i] = s[i] * (1f / 32768f);
                    break;
                }
            case SampleKind.Int24:
                for (var i = 0; i < n; i++)
                {
                    var b = src + 3 * i;
                    var v = (b[0] << 8) | (b[1] << 16) | (b[2] << 24);
                    dst[i] = v * (1f / 2147483648f);
                }
                break;
            case SampleKind.Int32:
                {
                    var s = (int*)src;
                    for (var i = 0; i < n; i++) dst[i] = s[i] * (1f / 2147483648f);
                    break;
                }
        }
    }

    /// <summary>src (frames x channels) into dst, clipped.</summary>
    public static void FromFloat(ReadOnlySpan<float> src, byte* dst, SampleKind kind)
    {
        var n = src.Length;
        switch (kind)
        {
            case SampleKind.Float32:
                src.CopyTo(new Span<float>(dst, n));
                break;
            case SampleKind.Int16:
                {
                    var d = (short*)dst;
                    for (var i = 0; i < n; i++) d[i] = (short)Math.Clamp(src[i] * 32767f, -32768f, 32767f);
                    break;
                }
            case SampleKind.Int24:
                for (var i = 0; i < n; i++)
                {
                    var v = (int)Math.Clamp(src[i] * 8388607f, -8388608f, 8388607f);
                    var b = dst + 3 * i;
                    b[0] = (byte)v;
                    b[1] = (byte)(v >> 8);
                    b[2] = (byte)(v >> 16);
                }
                break;
            case SampleKind.Int32:
                {
                    var d = (int*)dst;
                    for (var i = 0; i < n; i++) d[i] = (int)Math.Clamp(src[i] * 2147483647.0, -2147483648.0, 2147483647.0);
                    break;
                }
        }
    }
}
