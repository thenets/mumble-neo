using System;
using System.Threading;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

namespace NeoSmoke;

public static class Program
{
    [STAThread]
    public static int Main(string[] args)
    {
        WinRT.ComWrappersSupport.InitializeComWrappers();
        Application.Start(_ =>
        {
            var context = new Microsoft.UI.Dispatching.DispatcherQueueSynchronizationContext(
                Microsoft.UI.Dispatching.DispatcherQueue.GetForCurrentThread());
            SynchronizationContext.SetSynchronizationContext(context);
            _ = new App(args);
        });
        return 0;
    }
}

public sealed class App : Application
{
    private readonly string[] _args;
    private Window? _window;

    public App(string[] args) => _args = args;

    protected override void OnLaunched(LaunchActivatedEventArgs e)
    {
        // No App.xaml, so the default control styles are added by hand.
        Resources.MergedDictionaries.Add(new XamlControlsResources());

        var status = new TextBlock { Text = "Click the button", FontSize = 18 };
        var button = new Button { Content = "Hello" };
        button.Click += (_, _) => status.Text = "Clicked";

        var panel = new StackPanel
        {
            Spacing = 16,
            Padding = new Thickness(32),
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Center,
        };
        panel.Children.Add(new TextBlock { Text = "mumble-neo WinUI 3 smoke test", FontSize = 32 });
        panel.Children.Add(new TextBlock { Text = $".NET {Environment.Version}, {System.Runtime.InteropServices.RuntimeInformation.ProcessArchitecture}", FontSize = 18 });
        panel.Children.Add(button);
        panel.Children.Add(status);

        _window = new Window
        {
            Title = "NeoSmoke",
            Content = new Grid { Children = { panel } },
            SystemBackdrop = new MicaBackdrop(),
        };
        _window.AppWindow.Resize(new Windows.Graphics.SizeInt32(900, 600));
        _window.Activate();

        // --exit-after N: close by itself, for unattended runs.
        var i = Array.IndexOf(_args, "--exit-after");
        if (i >= 0 && i + 1 < _args.Length && int.TryParse(_args[i + 1], out var secs))
        {
            var timer = Microsoft.UI.Dispatching.DispatcherQueue.GetForCurrentThread().CreateTimer();
            timer.Interval = TimeSpan.FromSeconds(secs);
            timer.Tick += (_, _) => _window.Close();
            timer.Start();
        }
    }
}
