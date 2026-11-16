using System.Collections;
using System.Collections.Immutable;
using System.Runtime.CompilerServices;

namespace Neo.Core;

/// <summary>
/// An immutable list with value equality: the C# stand-in for a Swift array
/// inside a value type. Records compare their members with Equals, and an
/// array or ImmutableArray compares by reference, so every list held by a
/// domain record is a ValueList. default is the empty list, so it can be a
/// default parameter value.
/// </summary>
[CollectionBuilder(typeof(ValueList), nameof(ValueList.Create))]
public readonly struct ValueList<T> : IReadOnlyList<T>, IEquatable<ValueList<T>>
{
    private readonly ImmutableArray<T> _items;

    public ValueList(IEnumerable<T> items) => _items = items is ImmutableArray<T> a ? a : [.. items];

    internal ValueList(ImmutableArray<T> items) => _items = items;

    public static ValueList<T> Empty => default;

    private ImmutableArray<T> Items => _items.IsDefault ? [] : _items;

    public int Count => Items.Length;
    public bool IsEmpty => Items.Length == 0;
    public T this[int index] => Items[index];

    public ImmutableArray<T> AsImmutableArray() => Items;

    public bool Contains(T item) => Items.Contains(item);
    public ValueList<T> Add(T item) => new(Items.Add(item));
    public ValueList<T> AddRange(IEnumerable<T> items) => new(Items.AddRange(items));
    public ValueList<T> RemoveAll(Predicate<T> match) => new(Items.RemoveAll(match));
    public ValueList<T> RemoveRange(int index, int count) => new(Items.RemoveRange(index, count));
    public ValueList<T> SetItem(int index, T item) => new(Items.SetItem(index, item));

    public ImmutableArray<T>.Enumerator GetEnumerator() => Items.GetEnumerator();
    IEnumerator<T> IEnumerable<T>.GetEnumerator() => ((IEnumerable<T>)Items).GetEnumerator();
    IEnumerator IEnumerable.GetEnumerator() => ((IEnumerable)Items).GetEnumerator();

    public bool Equals(ValueList<T> other)
    {
        var a = Items;
        var b = other.Items;
        if (a.Length != b.Length) return false;
        var cmp = EqualityComparer<T>.Default;
        for (var i = 0; i < a.Length; i++)
        {
            if (!cmp.Equals(a[i], b[i])) return false;
        }
        return true;
    }

    public override bool Equals(object? obj) => obj is ValueList<T> other && Equals(other);

    public override int GetHashCode()
    {
        var h = new HashCode();
        foreach (var x in Items) h.Add(x);
        return h.ToHashCode();
    }

    public static bool operator ==(ValueList<T> left, ValueList<T> right) => left.Equals(right);
    public static bool operator !=(ValueList<T> left, ValueList<T> right) => !left.Equals(right);

    public static implicit operator ValueList<T>(T[] items) => new(ImmutableArray.Create(items));
    public static implicit operator ValueList<T>(List<T> items) => new([.. items]);
    public static implicit operator ValueList<T>(ImmutableArray<T> items) => new(items);

    public override string ToString() => "[" + string.Join(", ", Items) + "]";
}

public static class ValueList
{
    public static ValueList<T> Create<T>(ReadOnlySpan<T> items) => new(ImmutableArray.Create(items));

    public static ValueList<T> ToValueList<T>(this IEnumerable<T> items) => new(items);
}
