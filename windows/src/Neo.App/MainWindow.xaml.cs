using Microsoft.UI.Xaml;
using Neo.Native;

namespace Neo.App;

/// <summary>
/// The scaffold's window: shows libneo's neo_version() and the opus version,
/// proving both DLLs load next to the exe.
/// </summary>
public sealed partial class MainWindow : Window
{
    public MainWindow()
    {
        InitializeComponent();
        VersionText.Text = Try(() => $"libneo {LibNeo.Version}");
        OpusText.Text = Try(() => Opus.Version);
    }

    private static string Try(Func<string> f)
    {
        try
        {
            return f();
        }
        catch (Exception e)
        {
            return $"{e.GetType().Name}: {e.Message}";
        }
    }
}
