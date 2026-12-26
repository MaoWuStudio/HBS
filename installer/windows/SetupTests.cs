// SPDX-License-Identifier: MPL-2.0
// Built into a separate test executable. Never linked into HbsSetup.exe.
using System;
using System.IO;
using System.Threading;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Documents;
using System.Windows.Media;
using System.Windows.Media.Imaging;

internal static class SetupTests
{
    static void Require(bool ok, string scenario)
    {
        if (!ok) throw new Exception(scenario);
    }

    static void Set(string key, string value)
    {
        Environment.SetEnvironmentVariable("HBS_SETUP_" + key, value);
    }

    static void Click(Window view, string name)
    {
        ((Button)view.FindName(name)).RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
    }

    static void Render(Window view, string name)
    {
        var content = (FrameworkElement)view.Content;
        var size = new Size(560, 400);
        content.Measure(size);
        content.Arrange(new Rect(size));
        content.UpdateLayout();
        Require(view.Width == 560 && view.Height == 400 && content.DesiredSize.Width <= size.Width &&
            content.DesiredSize.Height <= size.Height, "layout " + name);
        if (Environment.GetEnvironmentVariable("HBS_RENDER_SETUP") != "1") return;
        var bitmap = new RenderTargetBitmap(840, 600, 144, 144, PixelFormats.Pbgra32);
        bitmap.Render(content);
        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(bitmap));
        using (var stream = File.Create(name + ".png")) encoder.Save(stream);
    }

    static void ExerciseView(string language)
    {
        Set("LANGUAGE", language);
        var setup = new Setup(new InstallEngine());
        Window view = setup.View;
        var path = (TextBox)view.FindName("Path");
        var shortcut = (CheckBox)view.FindName("Shortcut");
        Require(path.Text == @"F:\鸿宝书" && shortcut.IsChecked == true, "root startup");
        Render(view, language + "-ready");
        Click(view, "Toggle");
        Render(view, language + "-options");
        Require(Math.Abs(((Canvas)view.FindName("BrandBox")).ActualHeight - 50) <= 1, "compact brand");
        path.Text = @"F:\HBS";
        shortcut.IsChecked = false;
        Click(view, "Notice");
        var policy = (RichTextBox)view.FindName("Policy");
        var doc = policy.Document;
        var text = new TextRange(doc.ContentStart, doc.ContentEnd).Text;
        Require(policy.IsReadOnly && text.Contains(@"F:\HBS") && text.Contains("GitHub") &&
            text.Contains("security/advisories/new") && !text.Contains("| ---") &&
            !((Button)view.FindName("Install")).IsDefault, "offline policy");
        Render(view, language + "-privacy");
        Require(policy.ExtentHeight > policy.ViewportHeight && policy.ViewportHeight > 0, "scrollable policy");
        Click(view, "Back");
        Require(path.Text == @"F:\HBS" && shortcut.IsChecked == false &&
            ((Border)view.FindName("Options")).Visibility == Visibility.Visible && ((Button)view.FindName("Install")).IsDefault, "back preserved choices");
        Click(view, "Toggle");
        setup.Screen("Busy");
        setup.Progress(48);
        Require(!((Button)view.FindName("Dismiss")).IsEnabled && ((ProgressBar)view.FindName("Progress")).Value == 48, "busy");
        Render(view, language + "-copy");
        setup.Progress(100);
        Require(((ProgressBar)view.FindName("Progress")).IsIndeterminate, "finishing");
        Render(view, language + "-finishing");
        setup.Result(InstallEngine.Occupied, "sample");
        Click(view, "Details");
        Require(((TextBox)view.FindName("Diagnostic")).Text.Contains("sample"), "failure diagnostics");
        Render(view, language + "-failure");
        Click(view, "Change");
        Require(path.Text == @"F:\HBS", "edit after failure");
        Click(view, "Toggle");
        setup.Result(0, "");
        Require(((Button)view.FindName("Launch")).IsDefault, "launch on confirmed success");
        Render(view, language + "-done");
        view.Close();
    }

    [STAThread]
    public static int Main(string[] args)
    {
        // The same fixture stands in for the inner installer. A clean process
        // exit alone cannot certify success, even if files happen to exist.
        if (args.Length > 0)
        {
            if (args.Length != 3 || args[0] != "/S" || args[2] != "--no-desktop-shortcut") return 90;
            if (InstallEngine.Setting("TARGET") != Path.Combine(Environment.CurrentDirectory, "test app")) return 91;
            if (InstallEngine.Setting("TEST_RESULT") == "complete")
            {
                using (var ev = EventWaitHandle.OpenExisting(InstallEngine.Setting("TICKET") + "-finishing")) ev.Set();
                using (var ev = EventWaitHandle.OpenExisting(InstallEngine.Setting("TICKET") + "-complete")) ev.Set();
            }
            return 0;
        }
        try
        {
            Set("BRAND", "鸿宝书");
            Set("PREVIOUS", "");
            Set("DIRECTORY", @"F:\");
            Set("SHORTCUT", "1");
            Set("VERSION", "1.0.0-beta.1");
            Set("PACKAGE", System.Reflection.Assembly.GetExecutingAssembly().Location);
            Set("SIZE", "0");
            var engine = new InstallEngine();
            Require(engine.Browse(@"F:\", "鸿宝书") == @"F:\鸿宝书", "root browse");
            Require(engine.Browse(@"D:\Apps\鸿宝书", "鸿宝书") == @"D:\Apps\鸿宝书", "brand already present");
            Require(engine.Browse(@"D:\HongBaoShu", "鸿宝书") == @"D:\HongBaoShu", "latin brand");
            Require(engine.Edit(@"F:\HBS", "鸿宝书") == @"F:\HBS" && engine.Browse(@"D:\Apps", "HBS") == @"D:\Apps\HBS", "manual name");
            foreach (string invalid in new[] { @"C:\", @"\\server\share", @"D:\Apps\..", "relative", @"C:\apps\.", @"C:\..\x" })
                Require(engine.Check(invalid) == InstallEngine.InvalidPath, "invalid " + invalid);
            string target = Path.Combine(Environment.CurrentDirectory, "test app");
            Require(engine.Check(target) == 0, "new");
            Directory.CreateDirectory(target);
            Require(engine.Check(target) == 0, "empty");
            string unrelated = Path.Combine(target, "notes.txt");
            File.WriteAllText(unrelated, "keep");
            Require(engine.Check(target) == InstallEngine.Occupied && File.ReadAllText(unrelated) == "keep", "occupied");
            Set("PREVIOUS", target);
            engine = new InstallEngine();
            Require(engine.Check(target) == InstallEngine.Occupied, "registration alone does not own arbitrary files");
            File.WriteAllText(Path.Combine(target, "鸿宝书.exe"), "");
            File.WriteAllText(Path.Combine(target, "Uninstall 鸿宝书.exe"), "");
            Require(engine.Check(target) == 0 && engine.Check(Path.Combine(target, "child")) == InstallEngine.Occupied, "upgrade");
            string profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "hongbaoshu-workbench");
            Require(engine.Check(profile) == InstallEngine.InvalidPath &&
                engine.Check(Path.Combine(profile, "versions")) == InstallEngine.InvalidPath, "profile isolation");
            Set("SIZE", "8000000000000");
            Require(new InstallEngine().Check(target) == InstallEngine.NoSpace, "upgrade needs space alongside current app");
            Set("SIZE", "0");
            Set("TEST_RESULT", "aborted");
            Require(engine.Install(target, false, delegate {}) == 2, "zero without receipt");
            Set("TEST_RESULT", "complete");
            int stage = 0;
            Require(engine.Install(target, false, n => stage = n) == 0 && stage == 100, "finishing and successful receipt");
            Set("SIZE", "1300000");
            var app = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
            foreach (string lcid in new[] { "2052", "1028", "1033", "1041", "1042", "1036", "1031", "3082", "1049", "1046", "1040" }) ExerciseView(lcid);
            app.Shutdown();
            return 0;
        }
        catch (Exception e) { Console.Error.WriteLine(e); return 1; }
    }
}
