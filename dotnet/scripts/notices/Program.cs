using System.Text.Json;
using System.Text.RegularExpressions;

if (args.Length != 4)
    throw new ArgumentException("Usage: Notices <project.assets.json> <publish-directory> <repo-root> <libneo-core.txt>");

string publish = Path.GetFullPath(args[1]);
string licenses = Path.Combine(args[2], "licenses");
string fallbackDir = Path.Combine(licenses, "dotnet");
var fallbacks = File.ReadLines(Path.Combine(fallbackDir, "fallbacks.tsv"))
    .Select(line => line.Split('\t'))
    .ToDictionary(parts => parts[0], parts => parts[1], StringComparer.OrdinalIgnoreCase);

using var assets = JsonDocument.Parse(File.ReadAllText(args[0]));
var packageFolders = assets.RootElement.GetProperty("packageFolders").EnumerateObject().Select(p => p.Name).ToArray();
using var deps = JsonDocument.Parse(File.ReadAllText(Path.Combine(publish, "MumbleNeo.deps.json")));
var libraries = deps.RootElement.GetProperty("libraries");
string targetName = deps.RootElement.GetProperty("runtimeTarget").GetProperty("name").GetString()!;
var packages = deps.RootElement.GetProperty("targets").GetProperty(targetName);

string output = Path.Combine(publish, "licenses");
Directory.CreateDirectory(output);
File.Copy(Path.Combine(licenses, "native", "THIRD_PARTY_NOTICES.txt"),
    Path.Combine(output, "NATIVE_NOTICES.txt"), overwrite: true);
string rustNotices = Path.Combine(output, "RUST_NOTICES.txt");
string core = File.Exists(args[3]) ? File.ReadAllText(args[3]).Trim() : "go";
switch (core)
{
    case "go":
        File.Delete(rustNotices);
        break;
    case "rust":
        File.Copy(Path.Combine(licenses, "core", "RUST_NOTICES.txt"), rustNotices, overwrite: true);
        break;
    default:
        throw new InvalidOperationException($"Unknown libneo core '{core}' in {args[3]}.");
}

var index = new List<string> {
    "Third-party notices for Mumble Neo",
    "",
    "NATIVE_NOTICES.txt covers the app and its native dependencies.",
    "The following files accompany packages declared in the published .NET dependency manifest.",
    "",
};
if (core == "rust")
    index.Insert(3, "RUST_NOTICES.txt covers the optional Rust libneo core.");

foreach (var dependency in packages.EnumerateObject().OrderBy(p => p.Name, StringComparer.Ordinal))
{
    var library = libraries.GetProperty(dependency.Name);
    string? type = library.GetProperty("type").GetString();
    string name = dependency.Name;
    if (type == "runtimepack")
        name = name["runtimepack.".Length..];
    else if (type != "package")
        continue;

    // Windows App SDK build targets copy SDK DLLs into the package outside of
    // the .NET runtime asset list. Include the SDK metapackage and subpackages.
    bool windowsAppSdk = name.StartsWith("Microsoft.WindowsAppSDK", StringComparison.OrdinalIgnoreCase);
    if (!windowsAppSdk && !dependency.Value.TryGetProperty("runtime", out _)
        && !dependency.Value.TryGetProperty("native", out _)
        && !dependency.Value.TryGetProperty("runtimeTargets", out _)
        && !dependency.Value.TryGetProperty("resources", out _))
        continue;

    string packagePath = name.ToLowerInvariant();
    string? package = packageFolders.Select(folder => Path.Combine(folder, packagePath)).FirstOrDefault(Directory.Exists);
    string[] files = package is null ? [] : Directory.GetFiles(package)
        .Where(file => Regex.IsMatch(Path.GetFileName(file),
            @"^(licen[cs]e|copying|notice|third[-_. ]?party[-_. ]?notices?|patents|authors)([-._].*)?$",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
        .OrderBy(Path.GetFileName, StringComparer.Ordinal).ToArray();
    if (fallbacks.TryGetValue(packagePath, out string? fallback))
        files = [.. files, Path.Combine(fallbackDir, fallback)];

    if (!files.Any(file => Regex.IsMatch(Path.GetFileName(file), @"(licen[cs]e|copying)",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)))
        throw new InvalidOperationException($"Missing license files for {name}. Add the upstream text to licenses/dotnet.");

    var packageOutput = Path.Combine(output, packagePath);
    Directory.CreateDirectory(packageOutput);
    index.Add(name);
    foreach (string file in files)
    {
        string filename = Path.GetFileName(file);
        File.Copy(file, Path.Combine(packageOutput, filename), overwrite: true);
        index.Add($"  {packagePath}/{filename}");
    }
    index.Add("");
}
File.WriteAllText(Path.Combine(output, "THIRD_PARTY_NOTICES.txt"), string.Join('\n', index));
