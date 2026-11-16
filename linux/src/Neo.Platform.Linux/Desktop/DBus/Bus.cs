// Small helpers over Tmds.DBus.Protocol shared by the D-Bus services (tray,
// dbusmenu, launcher badge, GlobalShortcuts portal): connecting to the
// session bus with an "unavailable" error that says why, the bus daemon's
// NameHasOwner, Properties.Get, and writing variants of any signature with
// the message writer.

using System.Runtime.Versioning;
using Tmds.DBus.Protocol;

namespace Neo.Platform.Linux.Desktop.DBus;

/// <summary>Writes a value of a known signature (the body of a variant, or of a reply).</summary>
public delegate void BodyWriter(ref MessageWriter writer);

/// <summary>A property's value: its D-Bus signature and how to write it.</summary>
public readonly record struct DBusValue(string Signature, BodyWriter Write)
{
    public static DBusValue String(string v) => new("s", (ref MessageWriter w) => w.WriteString(v));
    public static DBusValue Bool(bool v) => new("b", (ref MessageWriter w) => w.WriteBool(v));
    public static DBusValue Int32(int v) => new("i", (ref MessageWriter w) => w.WriteInt32(v));
    public static DBusValue UInt32(uint v) => new("u", (ref MessageWriter w) => w.WriteUInt32(v));
    public static DBusValue Int64(long v) => new("x", (ref MessageWriter w) => w.WriteInt64(v));
    public static DBusValue Path(string v) => new("o", (ref MessageWriter w) => w.WriteObjectPath(v));
    public static DBusValue Strings(string[] v) => new("as", (ref MessageWriter w) => w.WriteArray(v));

    /// <summary>Write it as a variant (its signature, then the value).</summary>
    public void WriteVariant(ref MessageWriter w)
    {
        w.WriteSignature(Signature);
        Write(ref w);
    }
}

[SupportedOSPlatform("linux")]
public static class Bus
{
    public const string DaemonName = "org.freedesktop.DBus";
    public const string DaemonPath = "/org/freedesktop/DBus";
    public const string PropertiesInterface = "org.freedesktop.DBus.Properties";

    /// <summary>A connection to the session bus, or DesktopServiceUnavailableException saying why there is none.</summary>
    public static async Task<DBusConnection> ConnectSessionAsync(string? address = null)
    {
        address ??= DBusAddress.Session;
        if (string.IsNullOrEmpty(address))
            throw new DesktopServiceUnavailableException("there is no D-Bus session bus (DBUS_SESSION_BUS_ADDRESS is not set)");
        var c = new DBusConnection(address);
        try
        {
            await c.ConnectAsync().ConfigureAwait(false);
            return c;
        }
        catch (Exception e)
        {
            c.Dispose();
            throw new DesktopServiceUnavailableException($"cannot connect to the D-Bus session bus ({e.Message})", e);
        }
    }

    public static Task<bool> NameHasOwnerAsync(DBusConnection c, string name)
    {
        using var w = c.GetMessageWriter();
        w.WriteMethodCallHeader(DaemonName, DaemonPath, DaemonName, "NameHasOwner", "s", MessageFlags.None);
        w.WriteString(name);
        return c.CallMethodAsync(w.CreateMessage(), static (m, _) => m.GetBodyReader().ReadBool(), null);
    }

    /// <summary>org.freedesktop.DBus.Properties.Get; DBusErrorReplyException when the object or property is not there.</summary>
    public static Task<VariantValue> GetPropertyAsync(DBusConnection c, string destination, string path, string iface, string name)
    {
        using var w = c.GetMessageWriter();
        w.WriteMethodCallHeader(destination, path, PropertiesInterface, "Get", "ss", MessageFlags.None);
        w.WriteString(iface);
        w.WriteString(name);
        return c.CallMethodAsync(w.CreateMessage(), static (m, _) => m.GetBodyReader().ReadVariantValue(), null);
    }

    /// <summary>Send a signal from an object of ours (false when the connection is gone).</summary>
    public static bool EmitSignal(DBusConnection c, string path, string iface, string member, string? signature, BodyWriter? body)
    {
        var w = c.GetMessageWriter();
        try
        {
            w.WriteSignalHeader(null, path, iface, member, signature);
            body?.Invoke(ref w);
            return c.TrySendMessage(w.CreateMessage());
        }
        finally
        {
            w.Dispose();
        }
    }

    /// <summary>Write a{sv}.</summary>
    public static void WriteProperties(ref MessageWriter w, IEnumerable<KeyValuePair<string, DBusValue>> props)
    {
        var d = w.WriteDictionaryStart();
        foreach (var (k, v) in props)
        {
            w.WriteDictionaryEntryStart();
            w.WriteString(k);
            v.WriteVariant(ref w);
        }
        w.WriteDictionaryEnd(d);
    }

    /// <summary>
    /// Answer org.freedesktop.DBus.Properties (Get, GetAll; Set is refused) for
    /// one interface from a snapshot of its properties. False when the request
    /// is for another interface (the caller replies).
    /// </summary>
    public static bool ReplyProperties(MethodContext ctx, string iface, IReadOnlyDictionary<string, DBusValue> props)
    {
        var r = ctx.Request.GetBodyReader();
        var member = ctx.Request.MemberAsString;
        var asked = r.ReadString();
        if (asked != iface && !(member == "GetAll" && asked.Length == 0)) return false;
        switch (member)
        {
            case "Get":
            {
                var name = r.ReadString();
                if (!props.TryGetValue(name, out var v))
                {
                    ctx.ReplyError("org.freedesktop.DBus.Error.UnknownProperty", $"no property {name} on {iface}");
                    return true;
                }
                Reply(ctx, "v", v.WriteVariant);
                return true;
            }
            case "GetAll":
            {
                Reply(ctx, "a{sv}", (ref MessageWriter w) => WriteProperties(ref w, props));
                return true;
            }
            case "Set":
                ctx.ReplyError("org.freedesktop.DBus.Error.PropertyReadOnly", $"the properties of {iface} are read-only");
                return true;
            default:
                ctx.ReplyUnknownMethodError();
                return true;
        }
    }

    /// <summary>Reply with a body of this signature.</summary>
    public static void Reply(MethodContext ctx, string signature, BodyWriter body)
    {
        if (ctx.NoReplyExpected) return;
        var w = ctx.CreateReplyWriter(signature);
        try
        {
            body(ref w);
            ctx.Reply(w.CreateMessage());
        }
        finally
        {
            w.Dispose();
        }
    }

    /// <summary>Reply with no body.</summary>
    public static void ReplyEmpty(MethodContext ctx)
    {
        if (ctx.NoReplyExpected) return;
        using var w = ctx.CreateReplyWriter(null!);
        ctx.Reply(w.CreateMessage());
    }

    /// <summary>The XML of one interface, with Properties and Introspectable, for Introspect.</summary>
    public static void ReplyIntrospect(MethodContext ctx, string interfaceXml, params string[] children)
    {
        ReadOnlyMemory<byte>[] xml =
        [
            System.Text.Encoding.UTF8.GetBytes(interfaceXml),
            IntrospectionXml.DBusProperties,
            IntrospectionXml.DBusIntrospectable,
        ];
        ctx.ReplyIntrospectXml(xml, (IList<string>)children);
    }
}
