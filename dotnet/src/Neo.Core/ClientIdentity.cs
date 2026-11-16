using Libneo.V1;

namespace Neo.Core;

/// <summary>
/// How this client names itself to libneo (ClientConfig.client_name and
/// friends). A placeholder of the scaffold that also proves Neo.Proto's
/// generated types are reachable from Neo.Core.
/// </summary>
public static class ClientIdentity
{
    public const string ClientName = "Mumble Neo for Windows";

    /// <summary>The ClientConfig the app hands neo_client_new, without the identity key.</summary>
    public static ClientConfig Config(string version, string os) => new()
    {
        ClientName = ClientName,
        ClientVersion = version,
        Os = os,
    };
}
