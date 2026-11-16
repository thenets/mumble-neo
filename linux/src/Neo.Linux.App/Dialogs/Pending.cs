// Placeholders for the dialog bodies still to port (each becomes its own
// file, as in windows/src/Neo.App/Dialogs).

using Neo.Core;

namespace Neo.Linux.App;

public abstract class PendingBody(AppModel model, string title) : DialogBody(model)
{
    private readonly Gtk.Widget _root = Ui.DialogHeader(Icon.Hammer, title, "Not drawn yet in this build.");

    public override Gtk.Widget Root => _root;
}

public sealed class ServerInfoBody(AppModel model) : PendingBody(model, "Server info");
public sealed class EncryptionBody(AppModel model) : PendingBody(model, "Encryption");
public sealed class ClassicWarningBody(AppModel model) : PendingBody(model, "Classic clients");
public sealed class IdentityBody(AppModel model) : PendingBody(model, "Identity");
public sealed class UserInfoBody(AppModel model, uint session) : PendingBody(model, $"User {session}");
public sealed class OwnCommentBody(AppModel model, BlobStore blobs) : PendingBody(model, "Your comment") { private readonly BlobStore _b = blobs; }
public sealed class OtherCommentBody(AppModel model, uint session, BlobStore blobs) : PendingBody(model, $"Comment {session}") { private readonly BlobStore _b = blobs; }
public sealed class AvatarBody(AppModel model, BlobStore blobs) : PendingBody(model, "Avatar") { private readonly BlobStore _b = blobs; }
public sealed class VoiceTargetsBody(AppModel model) : PendingBody(model, "Voice targets");
