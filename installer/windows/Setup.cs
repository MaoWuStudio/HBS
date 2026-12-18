// SPDX-License-Identifier: MPL-2.0
using System;
using System.IO;
using System.Reflection;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Documents;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Imaging;
using Forms = System.Windows.Forms;

internal sealed class Setup
{
    readonly InstallEngine engine;
    internal readonly Window View;
    readonly bool chinese;
    bool expanded, busy;
    string folderName;
    int exitCode = 1;

    [STAThread]
    static int Main(string[] args)
    {
        var engine = new InstallEngine();
        if (args.Length == 1 && args[0] == "--check")
        {
            if (InstallEngine.Setting("TICKET") != "" && InstallEngine.Setting("TARGET") != engine.Initial)
                return InstallEngine.InvalidPath;
            return engine.Prepare();
        }
        if (engine.Package.Length == 0 || engine.Brand.Length == 0) return 2;
        try
        {
            var app = new Application();
            var setup = new Setup(engine);
            app.Run(setup.View);
            return setup.exitCode;
        }
        catch (Exception error)
        {
            MessageBox.Show(error.GetBaseException().Message, "鸿宝书 · HongBaoShu", MessageBoxButton.OK, MessageBoxImage.Error);
            return 2;
        }
    }

    static Stream Resource(string name) { return Assembly.GetExecutingAssembly().GetManifestResourceStream(name); }
    string T(string zh, string en) { return chinese ? zh : en; }
    T Find<T>(string name) where T : FrameworkElement { return (T)View.FindName(name); }
    Button Button(string name) { return Find<Button>(name); }
    TextBlock Label(string name) { return Find<TextBlock>(name); }
    TextBox PathBox { get { return Find<TextBox>("Path"); } }
    CheckBox Shortcut { get { return Find<CheckBox>("Shortcut"); } }
    void Show(string name, bool on) { Find<FrameworkElement>(name).Visibility = on ? Visibility.Visible : Visibility.Collapsed; }

    internal Setup(InstallEngine model)
    {
        engine = model;
        chinese = InstallEngine.Setting("LANGUAGE") == "2052";
        using (var stream = Resource("Setup.xaml")) View = (Window)XamlReader.Load(stream);
        View.Title = T("鸿宝书安装", "HongBaoShu Setup");
        var logo = new BitmapImage();
        using (var stream = Resource("Mark.png"))
        {
            logo.BeginInit();
            logo.CacheOption = BitmapCacheOption.OnLoad;
            logo.StreamSource = stream;
            logo.EndInit();
        }
        View.Icon = Find<Image>("Mark").Source = Find<Image>("SmallMark").Source = logo;
        Label("Version").Text = T("版本 ", "Version ") + InstallEngine.Setting("VERSION") +
            (engine.Bytes > 0 ? T("  ·  需 ", "  ·  Requires ") + Size(engine.Bytes) : "");
        AutomationProperties.SetName(Button("Minimize"), T("最小化", "Minimize"));
        AutomationProperties.SetName(Button("Dismiss"), T("关闭", "Close"));
        Button("Minimize").Click += delegate { View.WindowState = WindowState.Minimized; };
        Button("Dismiss").Click += delegate { View.Close(); };
        Find<Grid>("TitleBar").MouseLeftButtonDown += delegate(object sender, MouseButtonEventArgs e) {
            if (e.OriginalSource == sender && e.ButtonState == MouseButtonState.Pressed) View.DragMove();
        };
        View.Closing += (s, e) => { if (busy) e.Cancel = true; };
        View.PreviewKeyDown += Escape;
        Button("Install").Content = T("安装", "Install");
        Button("Install").Click += delegate { Install(); };
        View.ContentRendered += delegate { Button("Install").Focus(); };
        Label("ToggleText").Text = T("安装选项", "Installation options");
        AutomationProperties.SetName(Button("Toggle"), Label("ToggleText").Text);
        Button("Toggle").Click += delegate { Expand(!expanded); };
        Expand(false, false);
        Label("Location").Text = T("安装位置", "Install location");
        Label("Account").Text = T("仅当前用户", "Current account only");
        var help = T("浏览时自动补上应用文件夹名。可直接修改完整路径，请使用空文件夹或原安装目录。",
            "Browsing adds the app folder. Edit the full path to rename it. Choose an empty folder or the existing installation.");
        AutomationProperties.SetName(Button("Help"), T("安装位置说明", "About the location"));
        AutomationProperties.SetHelpText(Button("Help"), help);
        var tip = new ToolTip { PlacementTarget = Button("Help"), MaxWidth = 350 };
        tip.Content = new TextBlock { Text = help, TextWrapping = TextWrapping.Wrap, MaxWidth = 320 };
        Button("Help").ToolTip = tip;
        Button("Help").GotKeyboardFocus += delegate { tip.IsOpen = true; };
        Button("Help").LostKeyboardFocus += delegate { tip.IsOpen = false; };
        Button("Help").Click += delegate { tip.IsOpen = true; };
        AutomationProperties.SetLabeledBy(PathBox, Label("Location"));
        folderName = engine.Brand;
        PathBox.Text = engine.Initial;
        CommitPath();
        PathBox.LostKeyboardFocus += delegate { CommitPath(); };
        Button("Browse").Content = T("浏览", "Browse");
        Button("Browse").Click += delegate { Browse(); };
        Shortcut.Content = T("在桌面创建快捷方式", "Create a desktop shortcut");
        Shortcut.IsChecked = InstallEngine.Setting("SHORTCUT") != "0";
        Label("NoticeText").Text = T("安装说明与隐私", "Installation and privacy");
        AutomationProperties.SetName(Button("Notice"), Label("NoticeText").Text);
        Button("Notice").Click += delegate { Policy(true); };
        Label("BackText").Text = T("返回", "Back");
        AutomationProperties.SetName(Button("Back"), Label("BackText").Text);
        Button("Back").Click += delegate { Policy(false); };
        Label("PolicyTitle").Text = T("安装说明与隐私", "Installation and privacy");
        AutomationProperties.SetLabeledBy(Find<RichTextBox>("Policy"), Label("PolicyTitle"));
        Label("BusyHint").Text = T("安装过程中请勿关闭电脑。此阶段无法安全中止。", "Keep the computer on. Setup cannot safely stop during this step.");
        Label("Success").Text = T("已安装到这台电脑", "Installed on this computer");
        Button("Launch").Content = T("打开鸿宝书", "Open HongBaoShu");
        Button("Launch").Click += delegate { exitCode = 10; View.Close(); };
        Label("FailureTitle").Text = T("安装没有完成", "Installation did not complete");
        Button("Retry").Content = T("重试", "Retry");
        Button("Retry").Click += delegate { Install(); };
        Button("Change").Content = T("更改安装位置", "Change location");
        Button("Change").Click += delegate { Screen("Ready"); Expand(true, false); PathBox.Focus(); PathBox.SelectAll(); };
        Button("Details").Click += delegate { Details(!Find<TextBox>("Diagnostic").IsVisible); };
        AutomationProperties.SetName(Find<TextBox>("Diagnostic"), T("安装诊断", "Setup diagnostics"));
    }

    static string Size(long n)
    {
        return n >= 1073741824 ? (n / 1073741824.0).ToString("0.0") + " GB" : Math.Ceiling(n / 1048576.0) + " MB";
    }

    void CommitPath()
    {
        try
        {
            PathBox.Text = engine.Edit(PathBox.Text, folderName);
            var name = Path.GetFileName(PathBox.Text);
            if (!string.IsNullOrWhiteSpace(name)) folderName = name;
            long bytes;
            Label("Space").Text = InstallEngine.FreeSpace(PathBox.Text, out bytes) ? T("可用 ", "Free ") + Size(bytes) : "";
        }
        catch (Exception e)
        {
            if (!(e is ArgumentException || e is IOException || e is NotSupportedException)) throw;
            Label("Space").Text = "";
        }
    }

    sealed class Owner : Forms.IWin32Window
    {
        public IntPtr Handle { get; set; }
    }

    void Browse()
    {
        using (var picker = new Forms.FolderBrowserDialog())
        {
            picker.Description = T("选择安装位置", "Select an installation folder");
            if (Directory.Exists(PathBox.Text)) picker.SelectedPath = PathBox.Text;
            var owner = new Owner { Handle = new WindowInteropHelper(View).Handle };
            if (picker.ShowDialog(owner) != Forms.DialogResult.OK) return;
            PathBox.Text = engine.Browse(picker.SelectedPath, folderName);
            CommitPath();
            PathBox.Focus();
            PathBox.Select(PathBox.Text.LastIndexOf('\\') + 1, folderName.Length);
        }
    }

    static void Transition<T>(T target, DependencyProperty property, double value, bool animate)
        where T : DependencyObject, IAnimatable
    {
        double from = (double)target.GetValue(property);
        target.BeginAnimation(property, null);
        target.SetValue(property, value);
        if (animate) target.BeginAnimation(property, new DoubleAnimation(from, value, TimeSpan.FromMilliseconds(150)));
    }

    void Expand(bool open, bool animate = true)
    {
        expanded = open;
        ((RotateTransform)View.FindName("Chevron")).Angle = open ? 90 : 0;
        Show("Options", open);
        var box = Find<Canvas>("BrandBox");
        var transform = (ScaleTransform)Find<StackPanel>("Brand").RenderTransform;
        animate = animate && View.IsVisible && SystemParameters.ClientAreaAnimation;
        Transition(box, FrameworkElement.HeightProperty, open ? 50 : 108, animate);
        Transition(transform, ScaleTransform.ScaleXProperty, open ? .55 : 1, animate);
        Transition(transform, ScaleTransform.ScaleYProperty, open ? .55 : 1, animate);
        Transition(Label("Version"), UIElement.OpacityProperty, open ? 0 : 1, animate);
        Find<StackPanel>("Ready").Margin = new Thickness(0, open ? 12 : 20, 0, 0);
    }

    void Escape(object sender, KeyEventArgs e)
    {
        if (e.Key != Key.Escape) return;
        e.Handled = true;
        var tip = (ToolTip)Button("Help").ToolTip;
        if (tip.IsOpen) tip.IsOpen = false;
        else if (Button("Back").IsVisible) Policy(false);
        else if (Find<TextBox>("Diagnostic").IsVisible) Details(false);
        else if (expanded) { Expand(false); Button("Toggle").Focus(); }
        else if (!busy) View.Close();
    }

    Paragraph AddParagraph(FlowDocument document, string text, bool heading = false)
    {
        var block = new Paragraph(new Run(text)) {
            Margin = new Thickness(0, heading && document.Blocks.Count > 0 ? 9 : 0, 0, heading ? 4 : 7),
            LineHeight = 22, FontSize = heading ? 14 : 13,
            Foreground = heading ? (Brush)View.Resources["Accent"] : View.Foreground,
            FontWeight = heading ? FontWeights.SemiBold : FontWeights.Normal
        };
        document.Blocks.Add(block);
        return block;
    }

    void Policy(bool open)
    {
        Show("Center", !open);
        Show("Back", open);
        Show("Privacy", open);
        Button("Install").IsDefault = !open;
        if (!open) { Button("Notice").Focus(); return; }
        var field = Find<RichTextBox>("Policy");
        var document = new FlowDocument {
            TextAlignment = TextAlignment.Left,
            FontFamily = View.FontFamily
        };
        var location = AddParagraph(document, T("安装位置", "Install location"), true);
        location.Inlines.Add(new Run("    " + PathBox.Text) {
            Foreground = View.Foreground, FontWeight = FontWeights.Normal, FontSize = 13
        });
        AddParagraph(document, T("仅为当前用户安装。安装程序会注册鸿宝书链接，并将鸿宝书加入 Markdown 文件的「打开方式」，保留现有默认应用。",
            "Setup installs for this account, registers HongBaoShu links and adds HongBaoShu to Open With for Markdown files. Your default app stays the same."));
        AddParagraph(document, T("隐私说明", "Privacy policy"), true);
        using (var reader = new StreamReader(Resource("Privacy.md")))
        {
            string[] translations = Regex.Split(reader.ReadToEnd(), @"(?m)^## English\s*$");
            var policy = chinese ? Regex.Replace(translations[0], @"^#[^\n]*", "") : translations[1];
            foreach (var raw in Regex.Replace(policy, @"\[(.*?)\]\((.*?)\)", "$1 ($2)").Split('\n'))
            {
                var line = raw.Trim();
                if (line == "" || line.StartsWith("| 操作 |") || line.StartsWith("| --- |")) continue;
                var row = Regex.Match(line, @"^\| (.*?) \| (.*?) \|$");
                if (row.Success)
                {
                    AddParagraph(document, row.Groups[1].Value, true);
                    AddParagraph(document, row.Groups[2].Value);
                }
                else if (line.StartsWith("## ")) AddParagraph(document, line.Substring(3), true);
                else AddParagraph(document, line);
            }
        }
        field.Document = document;
        field.ScrollToHome();
        field.Focus();
    }

    internal void Screen(string page)
    {
        busy = page == "Busy";
        Button("Dismiss").IsEnabled = !busy;
        Show("Center", page != "Failed");
        foreach (var id in new[] { "Ready", "Busy", "Done", "Failed" }) Show(id, id == page);
        foreach (var id in new[] { "Install", "Launch", "Retry" })
            Button(id).IsDefault = (id == "Install" && page == "Ready") || (id == "Launch" && page == "Done") || (id == "Retry" && page == "Failed");
    }

    internal void Progress(int value)
    {
        var progress = Find<ProgressBar>("Progress");
        progress.IsIndeterminate = value == 0 || value == 100;
        progress.Value = value;
        Label("Stage").Text = value == 100 ? T("正在完成安装", "Finishing installation") :
            value == 0 ? T("正在准备并解压程序文件", "Preparing and unpacking files") : T("正在复制程序文件", "Copying application files");
        Label("Percent").Text = progress.IsIndeterminate ? "" : value + "%";
        AutomationProperties.SetName(progress, Label("Stage").Text);
    }

    void Details(bool open)
    {
        Show("Diagnostic", open);
        Button("Details").Content = T("详细信息", "Details") + (open ? "  ⌄" : "  ›");
    }

    internal void Result(int code, string detail)
    {
        // Only clicking Launch may return the shell's launch request (10).
        exitCode = code == 10 ? 2 : code;
        if (code == 0)
        {
            Screen("Done");
            string link = engine.Brand + ".lnk";
            var locations = new System.Collections.Generic.List<string>();
            if (File.Exists(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), link)))
                locations.Add(T("桌面", "Desktop"));
            if (File.Exists(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), link)))
                locations.Add(T("开始菜单", "Start menu"));
            Label("Links").Text = locations.Count == 0 ? "" : T("快捷方式　", "Shortcuts  ") + string.Join(" · ", locations);
            Button("Launch").Focus();
            return;
        }
        Screen("Failed");
        string reason;
        switch (code)
        {
            case InstallEngine.Occupied: reason = T("目录已有其他文件，或原安装目录无法确认。请检查原安装位置，或选择新的空文件夹。", "The folder contains other files or the previous installation could not be verified. Check the previous location or choose an empty folder."); break;
            case InstallEngine.InvalidPath: reason = T("请指定有效的应用文件夹，不能直接安装到磁盘根目录。", "Choose a valid app folder below the drive root."); break;
            case InstallEngine.NoSpace: reason = T("目标磁盘空间不足。请清理空间或选择其他磁盘。", "Free up space or choose a different drive."); break;
            case InstallEngine.Running: reason = T("请保存工作并关闭正在运行的鸿宝书，然后重试。", "Save your work and close HongBaoShu before retrying."); break;
            case InstallEngine.Denied: reason = T("当前账户无法访问该目录，请检查权限或更换位置。", "Check folder permissions or choose another location."); break;
            default: reason = T("安装程序未能确认完成。请检查磁盘空间、文件占用和目录权限后重试。", "Setup could not confirm completion. Check disk space, open files and folder permissions, then retry."); break;
        }
        Label("Reason").Text = reason;
        Find<TextBox>("Diagnostic").Text = "Setup · " + code + "\n" + PathBox.Text + "\n" + detail;
        Details(false);
        Button("Retry").Focus();
    }

    async void Install()
    {
        if (busy) return;
        CommitPath();
        string path = PathBox.Text;
        bool shortcut = Shortcut.IsChecked == true;
        Expand(false, false);
        Screen("Busy");
        Progress(0);
        var progress = new Progress<int>(value => { if (busy) Progress(value); });
        try
        {
            int code = await Task.Run(() => engine.Install(path, shortcut, ((IProgress<int>)progress).Report));
            Result(code, "");
        }
        catch (Exception error) { Result(2, error.GetBaseException().Message); }
    }
}
