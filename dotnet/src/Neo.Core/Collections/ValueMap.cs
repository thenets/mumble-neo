using System.Collections;
using System.Collections.Immutable;
using System.Diagnostics.CodeAnalysis;

namespace Neo.Core;

/// <summary>
/// An immutable dictionary with value equality: the C# stand-in for a Swift
/// dictionary inside a value type (see ValueList). default is the empty map.
/// Building from pairs keeps the last value of a repeated key, as Swift's
/// Dictionary(_:uniquingKeysWith: { _, b in b }).
/// </summary>
public readonly struct ValueMap<TKey, TValue> : IReadOnlyDictionary<TKey, TValue>, IEquatable<ValueMap<TKey, TValue>>
    where TKey : notnull
{
    private readonly ImmutableDictionary<TKey, TValue>? _map;

    public ValueMap(IEnumerable<KeyValuePair<TKey, TValue>> pairs)
    {
        var b = ImmutableDictionary.CreateBuilder<TKey, TValue>();
        foreach (var (k, v) in pairs) b[k] = v;
        _map = b.ToImmutable();
    }

    private ValueMap(ImmutableDictionary<TKey, TValue> map) => _map = map;

    public static ValueMap<TKey, TValue> Empty => default;

    private ImmutableDictionary<TKey, TValue> Map => _map ?? ImmutableDictionary<TKey, TValue>.Empty;

    public int Count => Map.Count;
    public bool IsEmpty => Map.Count == 0;
    public TValue this[TKey key] => Map[key];
    public IEnumerable<TKey> Keys => Map.Keys;
    public IEnumerable<TValue> Values => Map.Values;

    public bool ContainsKey(TKey key) => Map.ContainsKey(key);
    public bool TryGetValue(TKey key, [MaybeNullWhen(false)] out TValue value) => Map.TryGetValue(key, out value);

    public ValueMap<TKey, TValue> SetItem(TKey key, TValue value) => new(Map.SetItem(key, value));
    public ValueMap<TKey, TValue> SetItems(IEnumerable<KeyValuePair<TKey, TValue>> items) => new(Map.SetItems(items));
    public ValueMap<TKey, TValue> Remove(TKey key) => new(Map.Remove(key));
    public ValueMap<TKey, TValue> RemoveRange(IEnumerable<TKey> keys) => new(Map.RemoveRange(keys));

    public IEnumerator<KeyValuePair<TKey, TValue>> GetEnumerator() => Map.GetEnumerator();
    IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();

    public bool Equals(ValueMap<TKey, TValue> other)
    {
        var a = Map;
        var b = other.Map;
        if (ReferenceEquals(a, b)) return true;
        if (a.Count != b.Count) return false;
        var cmp = EqualityComparer<TValue>.Default;
        foreach (var (k, v) in a)
        {
            if (!b.TryGetValue(k, out var w) || !cmp.Equals(v, w)) return false;
        }
        return true;
    }

    public override bool Equals(object? obj) => obj is ValueMap<TKey, TValue> other && Equals(other);

    public override int GetHashCode()
    {
        // Order-independent: the sum of each pair's hash.
        var h = 0;
        foreach (var (k, v) in Map) h = unchecked(h + HashCode.Combine(k, v));
        return h;
    }

    public static bool operator ==(ValueMap<TKey, TValue> left, ValueMap<TKey, TValue> right) => left.Equals(right);
    public static bool operator !=(ValueMap<TKey, TValue> left, ValueMap<TKey, TValue> right) => !left.Equals(right);

    public static implicit operator ValueMap<TKey, TValue>(Dictionary<TKey, TValue> d) => new(d);

    public override string ToString() => "[" + string.Join(", ", Map.Select(p => $"{p.Key}: {p.Value}")) + "]";
}

public static class ValueMap
{
    public static ValueMap<TKey, TValue> ToValueMap<TKey, TValue>(this IEnumerable<KeyValuePair<TKey, TValue>> pairs)
        where TKey : notnull => new(pairs);

    public static ValueMap<TKey, TValue> ToValueMap<T, TKey, TValue>(
        this IEnumerable<T> items, Func<T, TKey> key, Func<T, TValue> value) where TKey : notnull =>
        new(items.Select(x => KeyValuePair.Create(key(x), value(x))));
}

/// <summary>Swift's dictionary subscript for reference values: the value or null.</summary>
public static class ValueMapReferenceLookup
{
    public static TValue? Get<TKey, TValue>(this ValueMap<TKey, TValue> map, TKey key)
        where TKey : notnull where TValue : class => map.TryGetValue(key, out var v) ? v : null;
}

/// <summary>Swift's dictionary subscript for value-type values: the value or null.</summary>
public static class ValueMapValueLookup
{
    public static TValue? Get<TKey, TValue>(this ValueMap<TKey, TValue> map, TKey key)
        where TKey : notnull where TValue : struct => map.TryGetValue(key, out var v) ? v : null;
}
