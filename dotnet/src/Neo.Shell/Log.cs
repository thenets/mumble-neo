// Errors the app survives (a view that failed to draw) or dies of (an
// unhandled exception): to stderr and to %TEMP%\mumble-neo.log, since a
// WinUI fail-fast leaves only "0xc000027b in Microsoft.UI.Xaml.dll" in the
// event log.

namespace Neo.Shell;

public static class Log
{
    public static string PathName { get; } = Path.Combine(Path.GetTempPath(), "mumble-neo.log");

    public static void Info(string text) => Write($"{DateTime.Now:O} mumble-neo: {text}");

    public static void Error(string where, Exception? e)
    {
        Write($"{DateTime.Now:O} mumble-neo: {where}: {e}");
    }

    private static void Write(string line)
    {
        Console.Error.WriteLine(line);
        try
        {
            File.AppendAllText(PathName, line + Environment.NewLine);
        }
        catch (IOException)
        {
        }
        catch (UnauthorizedAccessException)
        {
        }
    }
}
