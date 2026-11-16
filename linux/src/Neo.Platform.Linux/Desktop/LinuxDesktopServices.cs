// The desktop halves of Neo.Shell's PlatformServices on Linux, as the
// factories the shell passes (the audio backend is Audio/'s):
//
//   new PlatformServices
//   {
//       AudioBackend = ...,
//       IdentityKeys = LinuxDesktopServices.IdentityKeys,
//       Secrets = LinuxDesktopServices.Secrets,
//       ImageCodec = LinuxDesktopServices.ImageCodec,
//   }
//
// Each is called once, when needed; a failure is survived by Neo.Shell as on
// Windows (a temporary key, passwords for the launch, initials for avatars).

using System.Runtime.Versioning;
using Neo.Core;
using Neo.Platform.Linux.Identity;

namespace Neo.Platform.Linux.Desktop;

[SupportedOSPlatform("linux")]
public static class LinuxDesktopServices
{
    /// <summary>Remembered passwords in the Secret Service (libsecret; the Secret portal in a Flatpak).</summary>
    public static ISecretStore Secrets() => new LibSecretStore(kind: "password");

    /// <summary>The identity key: PKCS#8 in the Secret Service, a 0600 file under $XDG_DATA_HOME without one.</summary>
    public static IIdentityKeySource IdentityKeys() => new LinuxIdentityKeySource();

    /// <summary>GdkPixbuf; throws when libgdk_pixbuf is missing.</summary>
    public static IImageCodec? ImageCodec() => PixbufImageCodec.Create();
}
