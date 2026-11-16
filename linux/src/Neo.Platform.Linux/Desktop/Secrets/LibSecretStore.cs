// Remembered secrets (server passwords, and the identity key's PKCS#8) in the
// desktop's Secret Service through libsecret: GNOME Keyring, KWallet (its
// Secret Service face) or KeePassXC on the host; inside a Flatpak, libsecret
// switches to the Secret portal by itself (a per-app file encrypted with a
// key the portal hands out), so the sandbox needs no org.freedesktop.secrets
// access. The Windows counterpart is CredentialStore (Credential Manager),
// the Mac's the Keychain.
//
// Items use one schema, "org.thenets.MumbleNeo.Secret", with two string
// attributes: "kind" (password, identity) and "account" (the address key
// for a password). The label is "Mumble Neo: <account>", what Seahorse shows.
//
// Errors are reported as Windows' are: a lookup that finds nothing is null;
// anything else libsecret reports (no Secret Service on the bus, no D-Bus at
// all, a locked collection whose unlock prompt was dismissed, no libsecret)
// throws DesktopServiceUnavailableException with libsecret's message, which
// Neo.Shell's FallbackSecrets survives by keeping passwords for the launch.
//
// The *v (GHashTable) variants are called, never the varargs ones: P/Invoke
// cannot call a C varargs function portably. The schema struct is laid out
// here by hand (SecretSchema is public ABI). Calls block: a collection that
// is locked makes the Secret Service show its unlock prompt, and the call
// waits for the user unless Timeout is set (tests), which cancels it.

using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Neo.Core;
using Neo.Platform.Linux.Desktop.Native;

namespace Neo.Platform.Linux.Desktop;

[SupportedOSPlatform("linux")]
public sealed partial class LibSecretStore : ISecretStore
{
    public const string Lib = "libsecret-1.so.0";
    public const string SchemaName = "org.thenets.MumbleNeo.Secret";
    public const string DefaultLabelPrefix = "Mumble Neo";

    /// <summary>SECRET_COLLECTION_DEFAULT: the user's default keyring (login).</summary>
    public const string DefaultCollection = "default";

    /// <summary>SECRET_COLLECTION_SESSION: in memory until logout, never prompts (tests).</summary>
    public const string SessionCollection = "session";

    private readonly string _kind;

    /// <param name="kind">The "kind" attribute: "password" for ISecretStore's accounts.</param>
    /// <param name="collection">Where new items go (null: the default collection).</param>
    public LibSecretStore(string kind = "password", string? collection = null, string labelPrefix = DefaultLabelPrefix)
    {
        _kind = kind;
        Collection = collection;
        LabelPrefix = labelPrefix;
    }

    public string? Collection { get; }
    public string LabelPrefix { get; }

    /// <summary>Give up (cancel the call) after this long; null waits, e.g. for an unlock prompt.</summary>
    public TimeSpan? Timeout { get; init; }

    /// <summary>Whether libsecret is installed at all (not whether a Secret Service answers).</summary>
    public static bool LibraryPresent => GLib.CanLoad(Lib);

    public string Label(string account) => $"{LabelPrefix}: {account}";

    public string? Secret(string account)
    {
        using var attrs = Attributes(account);
        return Call("lookup", account, (c, err) =>
        {
            var p = secret_password_lookupv_sync(Schema.Pointer, attrs.Handle, c, err);
            if (p == 0) return null;
            try
            {
                return Marshal.PtrToStringUTF8(p) ?? "";
            }
            finally
            {
                secret_password_free(p);
            }
        });
    }

    public void SetSecret(string? value, string account)
    {
        using var attrs = Attributes(account);
        if (string.IsNullOrEmpty(value))
        {
            // Clearing nothing is fine (false without an error).
            Call("clear", account, (c, err) =>
            {
                secret_password_clearv_sync(Schema.Pointer, attrs.Handle, c, err);
                return (string?)null;
            });
            return;
        }
        var label = Label(account);
        Call("store", account, (c, err) =>
        {
            var collection = Collection is null ? 0 : Marshal.StringToCoTaskMemUTF8(Collection);
            var l = Marshal.StringToCoTaskMemUTF8(label);
            var v = Marshal.StringToCoTaskMemUTF8(value);
            try
            {
                secret_password_storev_sync(Schema.Pointer, attrs.Handle, collection, l, v, c, err);
            }
            finally
            {
                // The secret's copy is wiped before it is freed.
                Wipe(v, System.Text.Encoding.UTF8.GetByteCount(value));
                Marshal.FreeCoTaskMem(v);
                Marshal.FreeCoTaskMem(l);
                if (collection != 0) Marshal.FreeCoTaskMem(collection);
            }
            return (string?)null;
        });
    }

    private Utf8StringTable Attributes(string account) =>
        new([new("kind", _kind), new("account", account)]);

    private static unsafe void Wipe(nint p, int length) => new Span<byte>((void*)p, length).Clear();

    /// <summary>Run one sync call with a GError and an optional cancel-on-timeout; throws on an error.</summary>
    private unsafe string? Call(string what, string account, Func<nint, nint, string?> call)
    {
        nint cancellable = 0;
        CancellationTokenSource? cts = null;
        CancellationTokenRegistration reg = default;
        try
        {
            if (Timeout is { } t)
            {
                cancellable = GLib.g_cancellable_new();
                var c = cancellable;
                cts = new CancellationTokenSource(t);
                reg = cts.Token.Register(() => GLib.g_cancellable_cancel(c));
            }
            nint error = 0;
            string? result;
            try
            {
                result = call(cancellable, (nint)(&error));
            }
            catch (Exception e) when (e is DllNotFoundException or EntryPointNotFoundException)
            {
                throw new DesktopServiceUnavailableException($"libsecret is not available ({e.Message})", e);
            }
            if (GLib.TakeError(error) is { } message)
                throw new DesktopServiceUnavailableException($"Secret Service {what} for “{account}” failed: {message}");
            return result;
        }
        finally
        {
            // Waits for a cancel that is running, so the GCancellable outlives it.
            reg.Dispose();
            cts?.Dispose();
            if (cancellable != 0) GLib.g_object_unref(cancellable);
        }
    }

    /// <summary>The SecretSchema, built once and kept for the process.</summary>
    private static class Schema
    {
        public static readonly nint Pointer = Build();

        // struct SecretSchema { const gchar *name; SecretSchemaFlags flags;
        //   SecretSchemaAttribute attributes[32]; gint reserved; gpointer reserved1..7; }
        // struct SecretSchemaAttribute { const gchar *name; SecretSchemaAttributeType type; }
        private static unsafe nint Build()
        {
            var ptr = sizeof(nint);
            var attrSize = ptr * 2; // pointer + enum, padded to the pointer's alignment
            var size = ptr * 2 + 32 * attrSize + ptr + 7 * ptr;
            var p = (byte*)NativeMemory.AllocZeroed((nuint)size);
            *(nint*)p = Marshal.StringToCoTaskMemUTF8(SchemaName);
            *(int*)(p + ptr) = 0; // SECRET_SCHEMA_NONE: the schema name is matched too
            var attrs = p + ptr * 2;
            string[] names = ["kind", "account"];
            for (var i = 0; i < names.Length; i++)
            {
                *(nint*)(attrs + i * attrSize) = Marshal.StringToCoTaskMemUTF8(names[i]);
                *(int*)(attrs + i * attrSize + ptr) = 0; // SECRET_SCHEMA_ATTRIBUTE_STRING
            }
            return (nint)p;
        }
    }

    [LibraryImport(Lib)]
    [return: MarshalAs(UnmanagedType.I4)]
    private static partial int secret_password_storev_sync(nint schema, nint attributes, nint collection, nint label, nint password,
        nint cancellable, nint error);

    [LibraryImport(Lib)]
    private static partial nint secret_password_lookupv_sync(nint schema, nint attributes, nint cancellable, nint error);

    [LibraryImport(Lib)]
    [return: MarshalAs(UnmanagedType.I4)]
    private static partial int secret_password_clearv_sync(nint schema, nint attributes, nint cancellable, nint error);

    [LibraryImport(Lib)]
    private static partial void secret_password_free(nint password);
}
