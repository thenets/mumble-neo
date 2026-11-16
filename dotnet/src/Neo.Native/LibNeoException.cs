namespace Neo.Native;

/// <summary>
/// A libneo result code that is an error (<c>NEO_E*</c> in libneo.h), as
/// Swift's <c>LibNeoError</c>. Compare <see cref="Code"/> with the
/// <see cref="LibNeo"/> constants (<see cref="LibNeo.EState"/>, ...).
/// </summary>
public sealed class LibNeoException : Exception
{
    public LibNeoException(long code) : base(Describe(code)) => Code = code;

    public LibNeoException() : this(LibNeo.EInval) { }

    public LibNeoException(string message) : base(message) => Code = LibNeo.EInval;

    public LibNeoException(string message, Exception inner) : base(message, inner) => Code = LibNeo.EInval;

    /// <summary>The negative NEO_E* code.</summary>
    public long Code { get; }

    /// <summary>The message Swift's LibNeoError.description gives for a code.</summary>
    public static string Describe(long code) => code switch
    {
        LibNeo.EInval => "invalid argument",
        LibNeo.EBadHandle => "no such client",
        LibNeo.ENotImpl => "not implemented",
        LibNeo.EWait => "transport busy",
        LibNeo.ENotSynced => "not synced",
        LibNeo.EState => "wrong state",
        LibNeo.EPanic => "libneo panicked",
        LibNeo.EClosed => "client closed",
        _ => $"libneo error {code}",
    };

    /// <summary>Throws when <paramref name="rc"/> is negative; returns it otherwise.</summary>
    public static long Check(long rc) => rc < 0 ? throw new LibNeoException(rc) : rc;
}
