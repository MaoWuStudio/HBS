// SPDX-License-Identifier: MPL-2.0
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32;

// .NET Framework, independent of Electron and its DLLs. The root executable is
// only a launcher. Never interpret a file association or URL as a worker verb.
internal static class VersionLauncher
{
    const string App = "鸿宝书.exe", Worker = "HbsUpdate.exe", Inventory = ".hbs-files";
    static readonly string Self = System.Reflection.Assembly.GetExecutingAssembly().Location;
    static readonly string Here = Path.GetDirectoryName(Self);
    static readonly string CacheRoot = Path.Combine(Environment.GetEnvironmentVariable("LOCALAPPDATA") ??
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "hongbaoshu-workbench-updater");
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

    public sealed class Pointer
    {
        public string current { get; set; }
        public string previous { get; set; }
    }

    static string Env(string name) { return Environment.GetEnvironmentVariable("HBS_SETUP_" + name) ?? ""; }
    static bool Same(string a, string b) { return string.Equals(a, b, StringComparison.OrdinalIgnoreCase); }
    static void Require(bool ok) { if (!ok) throw new InvalidDataException("Invalid update layout or incomplete payload."); }
    static void Log(string message)
    {
        try {
            string log = Path.Combine(CacheRoot, "install.log");
            Directory.CreateDirectory(Path.GetDirectoryName(log));
            File.AppendAllText(log, DateTime.UtcNow.ToString("o") + " " + message + Environment.NewLine, Utf8);
        } catch (Exception) { /* An unavailable cache must never block launching the installed app. */ }
    }

    static void Plain(string path, bool directory)
    {
        var flags = File.GetAttributes(path);
        Require((flags & FileAttributes.ReparsePoint) == 0 && ((flags & FileAttributes.Directory) != 0) == directory);
    }

    static string Slot(string root, string id)
    {
        Guid value;
        Require(Guid.TryParseExact(id, "N", out value));
        Plain(root, true);
        string versions = Path.Combine(root, "versions");
        Plain(versions, true);
        return Path.Combine(versions, id);
    }

    static Pointer Read(string root)
    {
        string file = Path.Combine(root, "current.json");
        Plain(file, false);
        var state = Json.Deserialize<Pointer>(File.ReadAllText(file, Utf8));
        Plain(Slot(root, state.current), true);
        if (state.previous != null) Slot(root, state.previous);
        return state;
    }

    static void Publish(string target, string contents)
    {
        string temp = target + "." + Guid.NewGuid().ToString("N");
        using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
            byte[] data = Utf8.GetBytes(contents);
            stream.Write(data, 0, data.Length);
            stream.Flush(true);
        }
        try {
            if (File.Exists(target)) { Plain(target, false); File.Replace(temp, target, null); }
            else File.Move(temp, target);
        } finally { if (File.Exists(temp)) File.Delete(temp); }
    }

    static string Hash(string file)
    {
        using (var sha = SHA256.Create())
        using (var input = File.OpenRead(file))
            return BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
    }

    // Never traverse a junction, absolute name, alternate stream or parent.
    static string Child(string folder, string relative)
    {
        string[] parts = relative.Split('\\');
        for (int i = 0; i < parts.Length; i++) {
            string part = parts[i];
            Require(part.Length > 0 && !part.EndsWith(".") && !part.EndsWith(" ") &&
                part.IndexOfAny(Path.GetInvalidFileNameChars()) < 0);
            folder = Path.Combine(folder, part);
            if (i < parts.Length - 1) Plain(folder, true);
        }
        return folder;
    }

    static void Prepare(string root)
    {
        string id = Env("STAGE");
        if (id.Length != 0) {
            Require(Same(root, Env("PREVIOUS")) && Same(root, Env("EXPECTED_ROOT")));
            Require(Read(root).current == Env("FROM"));
        } else id = Guid.NewGuid().ToString("N");
        long bytes = checked(long.Parse(Env("SIZE")) * 1024);
        string drive = Path.GetPathRoot(root);
        string tempDrive = Path.GetPathRoot(Here);
        long scratch = new FileInfo(Env("PACKAGE")).Length;
        if ((drive.Length == 3 && new DriveInfo(drive).AvailableFreeSpace < bytes + (Same(drive, tempDrive) ? scratch : 0)) ||
            (tempDrive.Length == 3 && new DriveInfo(tempDrive).AvailableFreeSpace < scratch))
            throw new IOException("Not enough free space", unchecked((int)0x80070070));
        Directory.CreateDirectory(Path.Combine(root, "versions"));
        string dir = Slot(root, id);
        Require(!Directory.Exists(dir));
        Directory.CreateDirectory(dir);
        Plain(dir, true);
        string header = Env("VERSION") + "\n" + Guid.Parse(Env("GUID")).ToString("D") + "\n";
        File.WriteAllText(Path.Combine(dir, ".hbs-extracting"),
            header + File.ReadAllText(Path.Combine(Here, "payload.sha256"), Utf8), Utf8);
        File.Copy(Self, Path.Combine(dir, Worker));
        File.WriteAllText(Path.Combine(Here, "stage.ini"), "[update]\r\nid=" + id + "\r\n", Encoding.ASCII);
    }

    static void Seal(string dir)
    {
        Plain(dir, true);
        string version = Env("VERSION");
        Guid guid = Guid.Parse(Env("GUID"));
        var lines = new List<string> { version, guid.ToString("D") };
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var row in File.ReadLines(Path.Combine(Here, "payload.sha256"), Utf8)) {
            var fields = row.Split('\t');
            Require(fields.Length == 2 && names.Add(fields[1]));
            string file = Child(dir, fields[1]);
            Plain(file, false);
            Require(Hash(file) == fields[0]);
            var stat = new FileInfo(file);
            lines.Add(row + "\t" + stat.Length + "\t" + stat.LastWriteTimeUtc.Ticks);
        }
        Require(names.Contains(App) && names.Contains(Worker) && names.Contains(@"resources\app.asar"));
        Publish(Path.Combine(dir, Inventory), string.Join("\n", lines) + "\n");
        File.Delete(Path.Combine(dir, ".hbs-extracting"));
        Log("verified " + version + " files=" + names.Count);
    }

    // The parent pins the inventory digest when staging completes. Check file
    // identities again after shutdown without hashing the whole installation twice.
    static string[] CheckSlot(string dir, string digest, bool checkCode)
    {
        Plain(dir, true);
        string file = Path.Combine(dir, Inventory);
        Plain(file, false);
        Require(Hash(file) == digest);
        string[] lines = File.ReadAllLines(file, Utf8);
        foreach (string row in lines.Skip(2)) {
            string[] fields = row.Split('\t');
            Require(fields.Length == 4);
            string entry = Child(dir, fields[1]);
            Plain(entry, false);
            var stat = new FileInfo(entry);
            Require(stat.Length == long.Parse(fields[2]) && stat.LastWriteTimeUtc.Ticks == long.Parse(fields[3]));
            if (checkCode && (Same(fields[1], App) || Same(fields[1], Worker) || Same(fields[1], @"resources\app.asar")))
                Require(Hash(entry) == fields[0]);
        }
        return lines;
    }

    static void DisplayVersion(string root, string[] lines)
    {
        try {
            string guid = Guid.Parse(lines[1]).ToString("D");
            using (var user = RegistryKey.OpenBaseKey(RegistryHive.CurrentUser, RegistryView.Registry64))
            using (var product = user.OpenSubKey(@"Software\" + guid))
            using (var entry = user.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\" + guid, true))
                if (product != null && entry != null && Same(product.GetValue("InstallLocation") as string, root))
                    entry.SetValue("DisplayVersion", lines[0]);
        } catch (Exception e) { Log("display version " + e.GetType().Name); }
    }

    static void Cache(string package, bool pending)
    {
        try {
            string cache = CacheRoot;
            Directory.CreateDirectory(cache);
            Plain(cache, true);
            string target = Path.Combine(cache, "installer.exe");
            if (Same(target, package)) return;
            string temp = package;
            if (pending) {
                Require(Same(Path.GetDirectoryName(package), Path.Combine(cache, "pending")));
                Plain(Path.GetDirectoryName(package), true);
                Plain(package, false);
            } else {
                temp = Path.Combine(cache, Guid.NewGuid().ToString("N") + ".tmp");
                File.Copy(package, temp);
            }
            if (File.Exists(target)) { Plain(target, false); File.Replace(temp, target, null); }
            else File.Move(temp, target);
            // A manual installer has no corresponding downloaded map.
            if (!pending && !Same(Path.GetDirectoryName(package), Path.Combine(cache, "pending")))
                File.Delete(Path.Combine(cache, "current.blockmap"));
        } catch (Exception e) { Log("installer cache not refreshed " + e.GetType().Name); }
    }

    static void Start(string root, string arguments)
    {
        string dir = Slot(root, Read(root).current);
        string program = Path.Combine(dir, App);
        Plain(program, false);
        var info = new ProcessStartInfo(program, arguments) { UseShellExecute = false };
        // Shell launches and "open with" must retain the caller's working directory.
        foreach (string key in info.EnvironmentVariables.Keys.Cast<string>().ToArray())
            if (key.StartsWith("HBS_SETUP_", StringComparison.OrdinalIgnoreCase)) info.EnvironmentVariables.Remove(key);
        using (var child = Process.Start(info)) Require(child != null);
    }

    static string ProfileArgument(string[] args)
    {
        if (args.Length == 6) return "";
        Require(args.Length == 7 && Path.IsPathRooted(args[6]) && args[6].IndexOf('"') < 0);
        string profile = Path.GetFullPath(args[6]);
        // Windows treats backslashes immediately before a closing quote as escapes.
        return " \"--user-data-dir=" + (profile.EndsWith("\\") ? profile + "\\" : profile) + "\"";
    }

    static void Switch(string root, string id, string digest, string package, string restartArgs, bool background)
    {
        string dir = Slot(root, id);
        string[] lines = CheckSlot(dir, digest, background);
        string pointer = Path.Combine(root, "current.json");
        var old = File.Exists(pointer) ? Read(root) : null;
        string launcher = Path.Combine(root, App);
        if (background) {
            Require(old != null && Same(Here, Slot(root, old.current)) && old.current != id);
            Plain(launcher, false);
        }
        Publish(pointer, Json.Serialize(new Pointer { current = id, previous = old == null ? null : old.current }));
        try {
            // For flat 1.0.x installs replace only the executable, after all new
            // files and the pointer are durable. Keep the original installation.
            if (!background && old == null && File.Exists(launcher)) {
                Plain(launcher, false);
                string temp = Path.Combine(root, "launcher-" + id + ".tmp");
                File.Copy(Self, temp);
                File.Replace(temp, launcher, Path.Combine(root, "legacy-" + id + ".exe"));
            }
            if (restartArgs != null) Start(root, restartArgs);
        } catch {
            if (old != null) Publish(pointer, Json.Serialize(old));
            else {
                string legacy = Path.Combine(root, "legacy-" + id + ".exe");
                if (File.Exists(legacy)) File.Replace(legacy, launcher, null);
                File.Delete(pointer);
            }
            throw;
        }
        Log("activated " + lines[0] + " id=" + id + " restart=" + (restartArgs != null));
        DisplayVersion(root, lines);
        Cache(package, background);
    }

    // Only retire files originally recorded by setup. Extra data, modified files,
    // links and directories that are still in use are retained.
    static void Retire(string dir, string guid)
    {
        Plain(dir, true);
        bool complete = File.Exists(Path.Combine(dir, Inventory));
        string inventory = Path.Combine(dir, complete ? Inventory : ".hbs-extracting");
        Plain(inventory, false);
        string[] rows = File.ReadAllLines(inventory, Utf8);
        Require(rows.Length >= 5 && Same(rows[1], guid));
        var folders = new HashSet<string>();
        foreach (string row in rows.Skip(2)) {
            var fields = row.Split('\t');
            Require(fields.Length == (complete ? 4 : 2));
            string file;
            try { file = Child(dir, fields[1]); }
            catch (DirectoryNotFoundException) { continue; }
            catch (FileNotFoundException) { continue; }
            if (File.Exists(file)) {
                Plain(file, false);
                if (Hash(file) != fields[0]) continue;
                File.Delete(file);
            }
            for (string folder = Path.GetDirectoryName(file); !Same(folder, dir); folder = Path.GetDirectoryName(folder))
                folders.Add(folder);
        }
        foreach (string folder in folders.OrderByDescending(s => s.Length))
            if (!Directory.EnumerateFileSystemEntries(folder).Any()) Directory.Delete(folder);
        File.Delete(inventory);
        if (!Directory.EnumerateFileSystemEntries(dir).Any()) Directory.Delete(dir);
    }

    static void Confirm(string root, int pid)
    {
        var state = Read(root);
        Require(Same(Slot(root, state.current), Here));
        Log("startup confirmed " + state.current);
        // Setup may still be finishing an extraction begun by a previous process.
        string guid = Guid.Parse(File.ReadLines(Path.Combine(Here, Inventory), Utf8).Skip(1).First()).ToString("D");
        Mutex setup;
        if (Mutex.TryOpenExisting(guid, out setup)) { setup.Dispose(); return; }
        DateTime started;
        using (var parent = Process.GetProcessById(pid)) started = parent.StartTime.ToUniversalTime();
        string versions = Path.Combine(root, "versions");
        foreach (string child in Directory.EnumerateDirectories(versions)) {
            string id = Path.GetFileName(child);
            Guid unused;
            if (!Guid.TryParseExact(id, "N", out unused) || Same(id, state.current) || Same(id, state.previous)) continue;
            try {
                Plain(child, true);
                string file = Path.Combine(child, Inventory);
                if (!File.Exists(file)) file = Path.Combine(child, ".hbs-extracting");
                // Never race a slow first window with this run's background download.
                if (File.Exists(file) && File.GetLastWriteTimeUtc(file) < started) Retire(child, guid);
            } catch (Exception e) { Log("retained " + id + " " + e.GetType().Name); }
        }
    }

    static int Run(string[] args)
    {
        if (Same(Path.GetFileName(Self), App)) {
            // Forward the original Windows argument tail, including quoted paths.
            string raw = Environment.CommandLine;
            int end = raw.StartsWith("\"") ? raw.IndexOf('"', 1) + 1 : raw.IndexOf(' ');
            Start(Here, end > 0 ? raw.Substring(end) : "");
            return 0;
        }
        Require(Same(Path.GetFileName(Self), Worker) && args.Length > 0);
        if (args[0] == "prepare") { Prepare(Env("DIRECTORY")); return 0; }
        if (args[0] == "seal") { Seal(Slot(Env("DIRECTORY"), args[1])); return 0; }
        bool install = args[0] == "install";
        string root = install ? Env("DIRECTORY") : Path.GetDirectoryName(Path.GetDirectoryName(Here));
        if (args[0] == "verify") {
            CheckSlot(Slot(root, args[1]), args[2], false);
            return 0;
        }
        if (args[0] == "activate") {
            try {
                using (var parent = Process.GetProcessById(int.Parse(args[2]))) {
                    if (parent.StartTime <= Process.GetCurrentProcess().StartTime) parent.WaitForExit();
                }
            }
            catch (ArgumentException) { /* The Electron parent has already exited. */ }
        }
        using (var mutex = new Mutex(false, @"Local\HBS-VersionSwitch-" + HashName(root))) {
            try { mutex.WaitOne(); } catch (AbandonedMutexException) { }
            try {
                if (args[0] == "confirm") Confirm(root, int.Parse(args[1]));
                else if (install) Switch(root, args[1], Hash(Path.Combine(Slot(root, args[1]), Inventory)), Env("PACKAGE"), null, false);
                else if (args[0] == "activate") {
                    bool restart = args[5] == "restart";
                    string profile = ProfileArgument(args);
                    try { Switch(root, args[1], args[3], args[4], restart ? "--updated" + profile : null, true); }
                    catch {
                        // Only a failure before starting the new process can return
                        // to the previous executable without crossing a DB migration.
                        if (restart && Same(Here, Slot(root, Read(root).current))) Start(root, "--hbs-update-failed" + profile);
                        throw;
                    }
                }
                else throw new InvalidDataException();
            } finally { mutex.ReleaseMutex(); }
        }
        return 0;
    }

    static string HashName(string root)
    {
        using (var sha = SHA256.Create())
            return BitConverter.ToString(sha.ComputeHash(Utf8.GetBytes(root.ToUpperInvariant()))).Replace("-", "");
    }

    static int Main(string[] args)
    {
        try {
            AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
            AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);
            return Run(args);
        }
        catch (Exception e) {
            int code = e.HResult & 0xffff;
            Log("failed " + (Same(Path.GetFileName(Self), App) ? "launch" : args.FirstOrDefault()) + " " + e.GetType().Name + " " + code);
            if (Same(Path.GetFileName(Self), App))
                System.Windows.Forms.MessageBox.Show("无法打开当前版本，请重新运行安装程序。\nUnable to start this version. Run Setup again.", "鸿宝书");
            return code == 0 ? 1 : code;
        }
    }
}
