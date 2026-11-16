// Any JSON value: what a stored settings payload parses into before
// coercion, and how unknown fields are kept so they round-trip. A port of
// macos/Sources/NeoKit/Settings/JSONValue.swift. Value equality throughout
// (ValueList / ValueMap), so two parsed payloads compare by content.

using System.Globalization;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace Neo.Core;

public abstract record JsonValue
{
    private JsonValue() { }

    public sealed record Null : JsonValue
    {
        public static readonly Null Value = new();
    }

    public sealed record Bool(bool Value) : JsonValue;
    public sealed record Number(double Value) : JsonValue;
    public sealed record String(string Value) : JsonValue;
    public sealed record Array(ValueList<JsonValue> Items) : JsonValue;
    public sealed record Object(ValueMap<string, JsonValue> Fields) : JsonValue;

    // Literals, as Swift's ExpressibleBy*Literal conformances.
    public static implicit operator JsonValue(bool b) => new Bool(b);
    public static implicit operator JsonValue(int n) => new Number(n);
    public static implicit operator JsonValue(double n) => new Number(n);
    public static implicit operator JsonValue(string s) => new String(s);

    public static JsonValue Arr(params JsonValue[] items) => new Array(items);

    public static JsonValue Obj(params (string Key, JsonValue Value)[] fields) =>
        new Object(fields.Select(f => KeyValuePair.Create(f.Key, f.Value)).ToValueMap());

    public static JsonValue Obj(IEnumerable<KeyValuePair<string, JsonValue>> fields) => new Object(fields.ToValueMap());

    public bool? AsBool => this is Bool b ? b.Value : null;

    /// <summary>A finite number.</summary>
    public double? AsNumber => this is Number n && double.IsFinite(n.Value) ? n.Value : null;

    public string? AsString => this is String s ? s.Value : null;
    public ValueList<JsonValue>? AsArray => this is Array a ? a.Items : (ValueList<JsonValue>?)null;
    public ValueMap<string, JsonValue>? AsObject => this is Object o ? o.Fields : (ValueMap<string, JsonValue>?)null;

    /// <summary>A field of an object; null for a missing key or a non-object.</summary>
    public JsonValue? this[string key] => this is Object o && o.Fields.TryGetValue(key, out var v) ? v : null;

    /// <summary>Parse JSON text; null when it is not JSON.</summary>
    public static JsonValue? Parse(byte[]? data)
    {
        if (data is null) return null;
        try
        {
            using var doc = JsonDocument.Parse(data);
            return From(doc.RootElement);
        }
        catch (JsonException)
        {
            return null;
        }
    }

    public static JsonValue? Parse(string text) => Parse(Encoding.UTF8.GetBytes(text));

    private static JsonValue From(JsonElement e) => e.ValueKind switch
    {
        JsonValueKind.Null => Null.Value,
        JsonValueKind.True => new Bool(true),
        JsonValueKind.False => new Bool(false),
        JsonValueKind.Number => new Number(e.GetDouble()),
        JsonValueKind.String => new String(e.GetString()!),
        JsonValueKind.Array => new Array(e.EnumerateArray().Select(From).ToValueList()),
        JsonValueKind.Object => new Object(e.EnumerateObject().Select(p => KeyValuePair.Create(p.Name, From(p.Value))).ToValueMap()),
        _ => Null.Value,
    };

    private static readonly JsonWriterOptions WriterOptions = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    /// <summary>The JSON text, keys sorted (ordinal), whole numbers as integers.</summary>
    public byte[] Serialized()
    {
        using var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms, WriterOptions)) Write(w, this);
        return ms.ToArray();
    }

    public string SerializedString() => Encoding.UTF8.GetString(Serialized());

    private static void Write(Utf8JsonWriter w, JsonValue v)
    {
        switch (v)
        {
            case Null:
                w.WriteNullValue();
                break;
            case Bool b:
                w.WriteBooleanValue(b.Value);
                break;
            case Number n:
                // Whole numbers as integers, so the blob reads like the web's JSON.
                if (!double.IsFinite(n.Value)) w.WriteNullValue();
                else if (Math.Round(n.Value) == n.Value && Math.Abs(n.Value) < 1e15) w.WriteNumberValue((long)n.Value);
                else w.WriteNumberValue(n.Value);
                break;
            case String s:
                w.WriteStringValue(s.Value);
                break;
            case Array a:
                w.WriteStartArray();
                foreach (var x in a.Items) Write(w, x);
                w.WriteEndArray();
                break;
            case Object o:
                w.WriteStartObject();
                foreach (var (k, x) in o.Fields.OrderBy(p => p.Key, StringComparer.Ordinal))
                {
                    w.WritePropertyName(k);
                    Write(w, x);
                }
                w.WriteEndObject();
                break;
        }
    }

    public sealed override string ToString() => this switch
    {
        Number n => n.Value.ToString(CultureInfo.InvariantCulture),
        _ => SerializedString(),
    };
}
