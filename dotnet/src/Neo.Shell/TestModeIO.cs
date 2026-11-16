// Test mode's channel to the suite (TestModeCore.cs): "neotest" lines out, one
// command per line in. As on the Mac, the lines go to stdout and commands
// come from stdin, and stdin closing quits. With NEO_TEST_CONTROL=tcp:<host>:<port>
// the app also listens on TCP, for a suite on another machine (the Windows
// VM suite drives the app from the Mac host): each client first gets every
// line said so far, then the live ones; its lines are commands; stdin is not
// read; and once the last client has gone, the app quits.

using System.Net;
using System.Net.Sockets;
using System.Text;

namespace Neo.Shell;

public sealed class TestModeIO : IDisposable
{
    /// <summary>Where a command came from: its answers that are not for everyone go back there.</summary>
    public sealed class Client
    {
        private readonly TestModeIO _io;
        private readonly Stream? _stream;

        internal Client(TestModeIO io, Stream? stream)
        {
            _io = io;
            _stream = stream;
        }

        /// <summary>A line for this client only (stdout for stdin's commands).</summary>
        public void Reply(string line)
        {
            if (_stream is null) _io.WriteStdout(line);
            else _io.Send(this, line);
        }

        internal Stream? Stream => _stream;
    }

    private readonly object _lock = new();
    private readonly List<string> _history = [];
    private readonly List<Client> _clients = [];
    /// <summary>The UI thread (the context current at construction; the thread pool without one).</summary>
    private readonly SynchronizationContext _ui = SynchronizationContext.Current ?? new SynchronizationContext();
    private readonly Action<string, Client> _command;
    private readonly Action _gone;
    private readonly Stream _stdout = Console.OpenStandardOutput();
    private TcpListener? _listener;
    private bool _hadClient;
    private volatile bool _closed;

    /// <param name="command">A command line, on the UI thread.</param>
    /// <param name="gone">The suite went away (stdin closed, or the last TCP client), on the UI thread.</param>
    public TestModeIO(TestControl control, Action<string, Client> command, Action gone)
    {
        _command = command;
        _gone = gone;
        if (control.IsTcp)
        {
            var addr = IPAddress.TryParse(control.Host, out var a) ? a : IPAddress.Any;
            _listener = new TcpListener(addr, control.Port);
            _listener.Start();
            Port = ((IPEndPoint)_listener.LocalEndpoint).Port;
            new Thread(Accept) { IsBackground = true, Name = "neotest.accept" }.Start();
        }
        else
        {
            new Thread(ReadStdin) { IsBackground = true, Name = "neotest.stdin" }.Start();
        }
    }

    /// <summary>The TCP port listened on (0 without TCP).</summary>
    public int Port { get; }

    /// <summary>A line for the suite: stdout, and every TCP client (and the ones that connect later).</summary>
    public void Say(string line)
    {
        WriteStdout(line);
        List<Client> clients;
        lock (_lock)
        {
            _history.Add(line);
            clients = [.. _clients];
        }
        foreach (var c in clients) Send(c, line);
    }

    private void WriteStdout(string line)
    {
        try
        {
            lock (_stdout)
            {
                _stdout.Write(Encoding.UTF8.GetBytes(line + "\n"));
                _stdout.Flush();
            }
        }
        catch (IOException)
        {
        }
        catch (ObjectDisposedException)
        {
        }
    }

    private void Send(Client c, string line)
    {
        if (c.Stream is not { } s) return;
        var bytes = Encoding.UTF8.GetBytes(line + "\n");
        try
        {
            lock (c) s.Write(bytes);
        }
        catch (Exception e) when (e is IOException or ObjectDisposedException or SocketException)
        {
            // The reader notices the close and drops the client.
        }
    }

    private void Accept()
    {
        while (!_closed)
        {
            TcpClient tcp;
            try
            {
                tcp = _listener!.AcceptTcpClient();
            }
            catch (Exception) when (_closed)
            {
                return;
            }
            catch (SocketException)
            {
                continue;
            }
            tcp.NoDelay = true;
            var client = new Client(this, tcp.GetStream());
            // The history first, under the lock, so no live line is missed or doubled.
            lock (_lock)
            {
                foreach (var line in _history) Send(client, line);
                _clients.Add(client);
                _hadClient = true;
            }
            new Thread(() => ReadClient(tcp, client)) { IsBackground = true, Name = "neotest.client" }.Start();
        }
    }

    private void ReadClient(TcpClient tcp, Client client)
    {
        try
        {
            using var reader = new StreamReader(tcp.GetStream(), Encoding.UTF8);
            while (reader.ReadLine() is { } line)
            {
                Dispatch(line, client);
            }
        }
        catch (Exception e) when (e is IOException or ObjectDisposedException or SocketException)
        {
        }
        bool last;
        lock (_lock)
        {
            _clients.Remove(client);
            last = _clients.Count == 0 && _hadClient;
        }
        tcp.Dispose();
        if (last && !_closed) _ui.Post(_ => _gone(), null);
    }

    private void ReadStdin()
    {
        var client = new Client(this, null);
        try
        {
            using var reader = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
            while (reader.ReadLine() is { } line)
            {
                Dispatch(line, client);
                if (line.Trim() == "quit") return;
            }
        }
        catch (IOException)
        {
        }
        // stdin closed: the suite went away.
        if (!_closed) _ui.Post(_ => _gone(), null);
    }

    private void Dispatch(string line, Client client)
    {
        if (line.Trim().Length == 0) return;
        _ui.Post(_ => _command(line, client), null);
    }

    /// <summary>Stop listening and drop the clients (after the last line is out).</summary>
    public void Dispose()
    {
        _closed = true;
        try
        {
            _listener?.Stop();
        }
        catch (SocketException)
        {
        }
        List<Client> clients;
        lock (_lock) clients = [.. _clients];
        foreach (var c in clients)
        {
            try
            {
                c.Stream?.Flush();
                c.Stream?.Dispose();
            }
            catch (Exception e) when (e is IOException or ObjectDisposedException)
            {
            }
        }
    }
}
