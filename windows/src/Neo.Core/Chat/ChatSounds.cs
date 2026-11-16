// The chat cues, synthesised: a port of macos/Sources/NeoKit/Chat/ChatSounds.swift
// (web/src/components/beep.ts). Each is a few sine tones one after another,
// each starting at Level and falling exponentially to silence over 90% of
// its step (what the web's exponentialRampToValueAtTime to 0.0001 does).
// The app plays the WAV outside the voice engine.

using System.Buffers.Binary;
using System.Text;

namespace Neo.Core;

public static class ChatSounds
{
    public sealed record Tones(ValueList<double> Freqs, double Step, double Level);

    /// <summary>beep(): 880 Hz for 0.2 s; presenceChime(): rising for a join, falling for a leave.</summary>
    public static Tones TonesOf(ChatSound s) => s switch
    {
        ChatSound.Message => new Tones([880], 0.2, 0.08),
        ChatSound.Join => new Tones([587, 880], 0.11, 0.06),
        _ => new Tones([880, 587], 0.11, 0.06),
    };

    public static float[] Samples(ChatSound s, double rate = 44_100)
    {
        var t = TonesOf(s);
        var perStep = (int)Math.Round(t.Step * rate, MidpointRounding.AwayFromZero);
        var ramp = t.Step * 0.9;
        const double floorLevel = 0.0001;
        var output = new float[perStep * t.Freqs.Count];
        for (var i = 0; i < t.Freqs.Count; i++)
        {
            var w = 2 * Math.PI * t.Freqs[i] / rate;
            for (var n = 0; n < perStep; n++)
            {
                var sec = n / rate;
                var gain = sec >= ramp ? floorLevel : t.Level * Math.Pow(floorLevel / t.Level, sec / ramp);
                output[i * perStep + n] = (float)(gain * Math.Sin(w * n));
            }
        }
        return output;
    }

    /// <summary>16-bit mono PCM WAV of samples.</summary>
    public static byte[] Wav(float[] samples, int rate = 44_100)
    {
        var bytes = samples.Length * 2;
        var d = new byte[44 + bytes];
        Encoding.ASCII.GetBytes("RIFF").CopyTo(d, 0);
        BinaryPrimitives.WriteUInt32LittleEndian(d.AsSpan(4), (uint)(36 + bytes));
        Encoding.ASCII.GetBytes("WAVEfmt ").CopyTo(d, 8);
        BinaryPrimitives.WriteUInt32LittleEndian(d.AsSpan(16), 16);
        BinaryPrimitives.WriteUInt16LittleEndian(d.AsSpan(20), 1); // PCM
        BinaryPrimitives.WriteUInt16LittleEndian(d.AsSpan(22), 1); // mono
        BinaryPrimitives.WriteUInt32LittleEndian(d.AsSpan(24), (uint)rate);
        BinaryPrimitives.WriteUInt32LittleEndian(d.AsSpan(28), (uint)(rate * 2));
        BinaryPrimitives.WriteUInt16LittleEndian(d.AsSpan(32), 2);
        BinaryPrimitives.WriteUInt16LittleEndian(d.AsSpan(34), 16);
        Encoding.ASCII.GetBytes("data").CopyTo(d, 36);
        BinaryPrimitives.WriteUInt32LittleEndian(d.AsSpan(40), (uint)bytes);
        for (var i = 0; i < samples.Length; i++)
        {
            var v = (short)(Math.Max(-1f, Math.Min(1f, samples[i])) * short.MaxValue);
            BinaryPrimitives.WriteInt16LittleEndian(d.AsSpan(44 + i * 2), v);
        }
        return d;
    }

    public static byte[] Wav(ChatSound s) => Wav(Samples(s));
}
