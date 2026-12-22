// SPDX-License-Identifier: MPL-2.0
using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;

internal sealed class InstallEngine
{
    internal const int InvalidPath = 123, Occupied = 183, NoSpace = 112, Running = 32, Denied = 5;
    internal readonly string Brand, Previous, Package, Initial;
    internal readonly long Bytes;

    internal static string Setting(string key)
    {
        return Environment.GetEnvironmentVariable("HBS_SETUP_" + key) ?? "";
    }

    internal InstallEngine()
    {
        Brand = Setting("BRAND");
        Previous = Setting("PREVIOUS");
        Package = Setting("PACKAGE");
        Initial = Setting("DIRECTORY");
        long kb;
        if (long.TryParse(Setting("SIZE"), out kb)) Bytes = kb * 1024;
    }

    static bool Same(string a, string b)
    {
        return string.Equals(a, b, StringComparison.OrdinalIgnoreCase);
    }

    // Browsing selects a parent. Typing edits the final destination verbatim.
    internal string Browse(string parent, string name)
    {
        string leaf = Path.GetFileName(parent.TrimEnd('\\'));
        return Same(leaf, name) || Same(leaf, Brand) || Same(leaf, "HongBaoShu")
            ? parent : Path.Combine(parent, name);
    }

    internal string Edit(string text, string name)
    {
        string path = text.Trim().Replace('/', '\\');
        if (path.Length == 0 || !Path.IsPathRooted(path)) return path;
        string root = Path.GetPathRoot(path);
        if (root.Length > 2 && Same(root.TrimEnd('\\'), path.TrimEnd('\\')))
            return Path.Combine(root, name);
        return path.TrimEnd('\\');
    }

    static bool Valid(string path)
    {
        if (string.IsNullOrWhiteSpace(path) || path.StartsWith(@"\\?\") || path.StartsWith(@"\\.\"))
            return false;
        string root = Path.GetPathRoot(path);
        if (root.Length < 3 || !Same(path, Path.GetFullPath(path)) ||
            Same(path.TrimEnd('\\'), root.TrimEnd('\\'))) return false;
        return path.Substring(root.Length).Split('\\').All(segment => segment.Length > 0 &&
            segment.IndexOfAny(Path.GetInvalidFileNameChars()) < 0 && !segment.EndsWith(".") && !segment.EndsWith(" "));
    }

    static bool Exists(string path)
    {
        try { File.GetAttributes(path); return true; }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
    }

    bool Registered(string path)
    {
        return File.Exists(Path.Combine(path, Brand + ".exe")) &&
            File.Exists(Path.Combine(path, "Uninstall " + Brand + ".exe"));
    }

    static bool OverlapsProfile(string path)
    {
        string[] profiles = {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "hongbaoshu-workbench"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "HongBaoShu-Trial-Profile")
        };
        return profiles.Any(profile => (path + "\\").StartsWith(profile + "\\", StringComparison.OrdinalIgnoreCase)
            || (profile + "\\").StartsWith(path + "\\", StringComparison.OrdinalIgnoreCase));
    }

    // A manual uninstall still owns its directory recursively. In-place updates
    // only add a version and change the launcher pointer.
    internal int Check(string path)
    {
        try
        {
            if (!Valid(path) || OverlapsProfile(path)) return InvalidPath;
            string previous = Previous.TrimEnd('\\');
            if (Previous.Length > 0)
            {
                if (!Valid(previous) || OverlapsProfile(previous)) return InvalidPath;
                if (Exists(previous) && (IsLink(previous) || !Directory.Exists(previous) ||
                    (!Registered(previous) && Directory.EnumerateFileSystemEntries(previous).Any()))) return Occupied;
                if (path.StartsWith(previous + "\\", StringComparison.OrdinalIgnoreCase)) return Occupied;
            }
            if (Exists(path) && (IsLink(path) || !Directory.Exists(path) ||
                (!Same(path, previous) && Directory.EnumerateFileSystemEntries(path).Any()))) return Occupied;
            long free;
            if (Bytes > 0 && FreeSpace(path, out free) && free < Bytes) return NoSpace;
            return 0;
        }
        catch (UnauthorizedAccessException) { return Denied; }
        catch (ArgumentException) { return InvalidPath; }
        catch (NotSupportedException) { return InvalidPath; }
        catch (IOException) { return InvalidPath; }
    }

    static bool IsLink(string path)
    {
        return (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0;
    }

    // The worker calls this before uninstallOldVersion, while holding the
    // installer mutex. A missing drive or read-only destination must not cost
    // the user their working copy.
    internal int Prepare()
    {
        int error = Check(Initial);
        if (error != 0) return error;
        try
        {
            Directory.CreateDirectory(Initial);
            string probe = Path.Combine(Initial, Path.GetRandomFileName());
            using (new FileStream(probe, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.DeleteOnClose)) {}
            return Check(Initial);
        }
        catch (UnauthorizedAccessException) { return Denied; }
        catch (IOException) { return Denied; }
    }

    internal static bool FreeSpace(string path, out long bytes)
    {
        bytes = 0;
        try
        {
            if (path.StartsWith(@"\\") || !Path.IsPathRooted(path)) return false;
            bytes = new DriveInfo(Path.GetPathRoot(path)).AvailableFreeSpace;
            return true;
        }
        catch (ArgumentException) { return false; }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    // Sample actual file lengths only on a clean install. Do not count old
    // files on upgrades, follow junctions, or guess progress during extraction.
    static long Copied(DirectoryInfo folder, Process worker)
    {
        if ((folder.Attributes & FileAttributes.ReparsePoint) != 0) return 0;
        long total = 0;
        foreach (var file in folder.EnumerateFiles()) total += file.Length;
        foreach (var child in folder.EnumerateDirectories())
        {
            if (worker.HasExited) break;
            total += Copied(child, worker);
        }
        return total;
    }

    internal int Install(string path, bool shortcut, Action<int> report)
    {
        int error = Check(path);
        if (error != 0) return error;
        string ticket = @"Local\HbsSetup-" + Guid.NewGuid().ToString("N");
        var start = new ProcessStartInfo(Package, "/S /currentuser" + (shortcut ? "" : " --no-desktop-shortcut"));
        start.UseShellExecute = false;
        start.EnvironmentVariables["HBS_SETUP_TICKET"] = ticket;
        start.EnvironmentVariables["HBS_SETUP_TARGET"] = path;
        using (var finishing = new EventWaitHandle(false, EventResetMode.ManualReset, ticket + "-finishing"))
        using (var complete = new EventWaitHandle(false, EventResetMode.ManualReset, ticket + "-complete"))
        using (var worker = Process.Start(start))
        using (var exited = new ManualResetEvent(false))
        {
            exited.SafeWaitHandle = new Microsoft.Win32.SafeHandles.SafeWaitHandle(worker.Handle, false);
            var events = new WaitHandle[] { finishing, exited };
            int last = 0;
            while (WaitHandle.WaitAny(events, 500) == WaitHandle.WaitTimeout)
            {
                if (Bytes <= 0 || Previous.Length != 0 || !Directory.Exists(path)) continue;
                try
                {
                    long copied = Copied(new DirectoryInfo(path), worker);
                    int percent = (int)Math.Min(100, copied * 100 / Bytes);
                    if (percent > last) report(last = percent);
                }
                catch (IOException) { /* The installer may be moving files. */ }
                catch (UnauthorizedAccessException) { /* Progress is optional. */ }
            }
            if (last < 100 && finishing.WaitOne(0)) report(100);
            worker.WaitForExit();
            if (worker.ExitCode != 0) return worker.ExitCode;
            // NSIS Quit can return zero before the install section completes.
            return complete.WaitOne(0) && Registered(path) ? 0 : 2;
        }
    }
}
