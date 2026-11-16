// Remembered secrets (server passwords) in the Windows Credential Manager:
// generic credentials named "Mumble Neo:<account>", the secret as UTF-16 in
// the credential blob, persisted per user on this machine
// (CRED_PERSIST_LOCAL_MACHINE: not roamed). The Mac uses the Keychain.

using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text;
using Neo.Core;

namespace Neo.Platform.Secrets;

[SupportedOSPlatform("windows")]
public sealed partial class CredentialStore(string prefix = CredentialStore.DefaultPrefix) : ISecretStore
{
    public const string DefaultPrefix = "Mumble Neo";
    private const int CRED_TYPE_GENERIC = 1, CRED_PERSIST_LOCAL_MACHINE = 2;
    /// <summary>CRED_MAX_CREDENTIAL_BLOB_SIZE (5 * 512 bytes).</summary>
    private const int MaxBlob = 2560;

    public string Prefix { get; } = prefix;

    public string Target(string account) => $"{Prefix}:{account}";

    public unsafe string? Secret(string account)
    {
        if (!CredRead(Target(account), CRED_TYPE_GENERIC, 0, out var p))
        {
            var err = Marshal.GetLastPInvokeError();
            if (err == 1168 /* ERROR_NOT_FOUND */) return null;
            throw new System.ComponentModel.Win32Exception(err, $"CredRead {Target(account)}");
        }
        try
        {
            var c = (Credential*)p;
            if (c->CredentialBlobSize == 0 || c->CredentialBlob == 0) return "";
            return Encoding.Unicode.GetString((byte*)c->CredentialBlob, (int)c->CredentialBlobSize);
        }
        finally
        {
            CredFree(p);
        }
    }

    public unsafe void SetSecret(string? value, string account)
    {
        var target = Target(account);
        if (string.IsNullOrEmpty(value))
        {
            if (!CredDelete(target, CRED_TYPE_GENERIC, 0))
            {
                var err = Marshal.GetLastPInvokeError();
                if (err != 1168) throw new System.ComponentModel.Win32Exception(err, $"CredDelete {target}: error {err}");
            }
            return;
        }
        var blob = Encoding.Unicode.GetBytes(value);
        if (blob.Length > MaxBlob) throw new ArgumentException("the secret is too long for the Credential Manager", nameof(value));
        fixed (char* t = target)
        fixed (char* u = account)
        fixed (byte* b = blob)
        {
            var c = new Credential
            {
                Type = CRED_TYPE_GENERIC,
                TargetName = (nint)t,
                CredentialBlobSize = (uint)blob.Length,
                CredentialBlob = (nint)b,
                Persist = CRED_PERSIST_LOCAL_MACHINE,
                UserName = (nint)u,
            };
            try
            {
                if (!CredWrite(&c, 0))
                {
                    var err = Marshal.GetLastPInvokeError();
                    throw new System.ComponentModel.Win32Exception(err, $"CredWrite {target}: error {err}");
                }
            }
            finally
            {
                CryptographicOperationsZero(blob);
            }
        }
    }

    private static void CryptographicOperationsZero(byte[] b) => System.Security.Cryptography.CryptographicOperations.ZeroMemory(b);

    /// <summary>CREDENTIALW.</summary>
    [StructLayout(LayoutKind.Sequential)]
    private struct Credential
    {
        public uint Flags;
        public uint Type;
        public nint TargetName;
        public nint Comment;
        public long LastWritten;
        public uint CredentialBlobSize;
        public nint CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public nint Attributes;
        public nint TargetAlias;
        public nint UserName;
    }

    [LibraryImport("advapi32.dll", EntryPoint = "CredReadW", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool CredRead(string target, int type, int flags, out nint credential);

    [LibraryImport("advapi32.dll", EntryPoint = "CredWriteW", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool CredWrite(Credential* credential, int flags);

    [LibraryImport("advapi32.dll", EntryPoint = "CredDeleteW", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool CredDelete(string target, int type, int flags);

    [LibraryImport("advapi32.dll")]
    private static partial void CredFree(nint buffer);
}
