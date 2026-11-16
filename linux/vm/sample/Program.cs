// NeoSmoke: the Linux VM's hello app (linux/vm/smoke.sh). A libadwaita
// window with a header bar and a status page naming the toolkit versions it
// runs against, built in code with Gir.Core. --exit-after N quits after N
// seconds; --title T changes the page title (the Flatpak run sets it).
var exitAfter = 0;
var title = "Mumble Neo VM smoke";
for (var i = 0; i < args.Length - 1; i++)
{
    if (args[i] == "--exit-after") exitAfter = int.Parse(args[i + 1]);
    if (args[i] == "--title") title = args[i + 1];
}

var app = Adw.Application.New("org.thenets.NeoSmoke", Gio.ApplicationFlags.NonUnique);
app.OnActivate += (_, _) =>
{
    var adw = $"{Adw.Functions.GetMajorVersion()}.{Adw.Functions.GetMinorVersion()}.{Adw.Functions.GetMicroVersion()}";
    var gtk = $"{Gtk.Functions.GetMajorVersion()}.{Gtk.Functions.GetMinorVersion()}.{Gtk.Functions.GetMicroVersion()}";
    var sandbox = File.Exists("/.flatpak-info") ? "Flatpak sandbox" : "host";
    var line = $"libadwaita {adw} · GTK {gtk} · .NET {Environment.Version} · {sandbox}";
    Console.WriteLine($"neosmoke: {line}");

    var page = Adw.StatusPage.New();
    page.Title = title;
    page.Description = line;
    page.IconName = "audio-headphones-symbolic";
    var button = Gtk.Button.NewWithLabel("Hello from Gir.Core");
    button.AddCssClass("suggested-action");
    button.AddCssClass("pill");
    button.Halign = Gtk.Align.Center;
    page.Child = button;

    var view = Adw.ToolbarView.New();
    view.AddTopBar(Adw.HeaderBar.New());
    view.Content = page;

    var window = Adw.ApplicationWindow.New(app);
    window.Title = "NeoSmoke";
    window.SetDefaultSize(720, 480);
    window.Content = view;
    window.Present();

    if (exitAfter > 0)
        GLib.Functions.TimeoutAddSeconds(GLib.Constants.PRIORITY_DEFAULT, (uint)exitAfter, () => { app.Quit(); return false; });
};
return app.RunWithSynchronizationContext(null);
