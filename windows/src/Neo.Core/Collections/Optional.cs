namespace Neo.Core;

/// <summary>
/// Swift's doubly optional field (T??): None is "unchanged", Some(null) is
/// "set to nothing". default is None. Used where a delta must tell an absent
/// field from one cleared on the wire (UserDelta.ScreenShare).
/// </summary>
public readonly record struct Optional<T>(bool HasValue, T Value)
{
    public static Optional<T> None => default;

    public override string ToString() => HasValue ? $"Some({Value?.ToString() ?? "null"})" : "None";
}

public static class Optional
{
    public static Optional<T> Some<T>(T value) => new(true, value);
}
