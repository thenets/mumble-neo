using System;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

namespace NeoSmoke;

public partial class App : Application
{
    private Window? _window;

    public App() => InitializeComponent();

    protected override void OnLaunched(LaunchActivatedEventArgs e)
    {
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
        panel.Children.Add(new TextBlock
        {
            Text = $".NET {Environment.Version}, {System.Runtime.InteropServices.RuntimeInformation.ProcessArchitecture}",
            FontSize = 18,
        });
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
        var args = Environment.GetCommandLineArgs();
        var i = Array.IndexOf(args, "--exit-after");
        if (i >= 0 && i + 1 < args.Length && int.TryParse(args[i + 1], out var secs))
        {
            var timer = Microsoft.UI.Dispatching.DispatcherQueue.GetForCurrentThread().CreateTimer();
            timer.Interval = TimeSpan.FromSeconds(secs);
            timer.Tick += (_, _) => _window.Close();
            timer.Start();
        }
    }
}
