using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("Esmero — Agências de Viagens")]
[assembly: System.Reflection.AssemblyProduct("Esmero — Agências de Viagens")]

internal static class Program
{
    private const string MutexName = @"Local\AgenciaViagensDesktopMutex";
    private const string ActivationName = @"Local\AgenciaViagensDesktopActivate";

    [STAThread]
    private static void Main()
    {
        using (var mutex = new Mutex(false, MutexName))
        {
            bool owner;
            try { owner = mutex.WaitOne(0); }
            catch (AbandonedMutexException) { owner = true; }
            if (!owner)
            {
                for (int attempt = 0; attempt < 10; attempt++)
                {
                    try
                    {
                        using (var request = EventWaitHandle.OpenExisting(ActivationName)) request.Set();
                        return;
                    }
                    catch (WaitHandleCannotBeOpenedException) { Thread.Sleep(50); }
                }
                return;
            }
            try
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                using (var activation = new EventWaitHandle(false, EventResetMode.AutoReset, ActivationName))
                using (var launcher = new LauncherContext(activation))
                    Application.Run(launcher);
            }
            finally { mutex.ReleaseMutex(); }
        }
    }
}

internal sealed class LauncherContext : ApplicationContext
{
    private const string Name = "Esmero — Agências de Viagens";
    private readonly string root = AppDomain.CurrentDomain.BaseDirectory;
    private readonly EventWaitHandle activation;
    private readonly JavaScriptSerializer json = new JavaScriptSerializer();
    private readonly System.Windows.Forms.Timer timer;
    private readonly NotifyIcon tray;
    private readonly ContextMenuStrip menu;
    private readonly ToolStripMenuItem open;
    private readonly ToolStripMenuItem backup;
    private readonly Icon icon;
    private SynchronizationContext ui;
    private Process node;
    private string url;
    private bool starting = true;
    private bool exiting;
    private bool disposed;
    private bool dedicatedBrowser;
    private int dedicatedBrowserPid;
    private DateTime browserOpenedAt;
    private DateTime? lastWindowClosedAt;
    private HashSet<IntPtr> previousWindows = new HashSet<IntPtr>();
    private readonly Dictionary<IntPtr, uint> appWindows = new Dictionary<IntPtr, uint>();
    private TaskCompletionSource<BackupMessage> pendingBackup;

    private string DataDirectory { get { return Path.Combine(root, "data"); } }

    internal LauncherContext(EventWaitHandle activation)
    {
        this.activation = activation;
        icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        menu = new ContextMenuStrip();
        open = new ToolStripMenuItem("Abrir Esmero — Agências de Viagens", null, delegate { OpenApp(); }) { Enabled = false };
        backup = new ToolStripMenuItem("Fazer Backup", null, async delegate { await BackupAsync(); }) { Enabled = false };
        menu.Items.AddRange(new ToolStripItem[] {
            open, backup, new ToolStripMenuItem("Abrir Pasta de Dados", null, delegate { OpenDataDirectory(); }),
            new ToolStripSeparator(), new ToolStripMenuItem("Sair", null, async delegate { await ExitAsync(true); })
        });
        tray = new NotifyIcon { Icon = icon ?? SystemIcons.Application, Text = Name, ContextMenuStrip = menu };
        tray.DoubleClick += delegate { OpenApp(); };
        timer = new System.Windows.Forms.Timer { Interval = 300 };
        timer.Tick += Tick;
        timer.Start();
    }

    private async void Tick(object sender, EventArgs args)
    {
        if (exiting) return;
        if (starting)
        {
            if (ui != null) return;
            ui = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();
            SynchronizationContext.SetSynchronizationContext(ui);
            await StartServerAsync();
            return;
        }
        bool reopen = activation.WaitOne(0);
        RefreshWindows();
        if (reopen) OpenApp();
        if (browserOpenedAt == default(DateTime)) return;
        if (appWindows.Count > 0)
        {
            lastWindowClosedAt = null;
            return;
        }
        if (lastWindowClosedAt.HasValue)
        {
            if (DateTime.UtcNow - lastWindowClosedAt.Value >= TimeSpan.FromMilliseconds(900))
                await ExitAsync(false);
        }
        else if (DateTime.UtcNow - browserOpenedAt > TimeSpan.FromSeconds(20))
        {
            timer.Stop();
            MessageBox.Show("Não foi possível abrir a janela do aplicativo. Confira se há um navegador instalado.",
                Name, MessageBoxButtons.OK, MessageBoxIcon.Information);
            await ExitAsync(false);
        }
    }

    private async Task StartServerAsync()
    {
        try
        {
            Directory.CreateDirectory(DataDirectory);
            var start = new ProcessStartInfo {
                FileName = Path.Combine(root, "runtime", "node.exe"),
                Arguments = Quote(Path.Combine(root, "app", "src", "server.ts")),
                WorkingDirectory = root,
                CreateNoWindow = true, UseShellExecute = false,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
            };
            start.EnvironmentVariables["NODE_ENV"] = "production";
            start.EnvironmentVariables["APP_DESKTOP_MODE"] = "1";
            start.EnvironmentVariables["APP_ALLOW_DEMO_SEED"] = "false";
            start.EnvironmentVariables["HOST"] = "127.0.0.1";
            start.EnvironmentVariables["PORT"] = "3333";
            start.EnvironmentVariables["DB_PATH"] = Path.Combine(DataDirectory, "agency.db");
            start.EnvironmentVariables["APP_SECRETS_FILE"] = Path.Combine(DataDirectory, ".agency-secrets.json");
            foreach (string key in new[] {
                "NODE_OPTIONS", "NODE_PATH", "ALLOWED_ORIGINS", "APP_DESKTOP_DEMO", "APP_DISABLE_WEBHOOK_RETRIES",
                "APP_BOOTSTRAP_ADMIN_EMAIL", "APP_BOOTSTRAP_ADMIN_PASSWORD", "APP_BOOTSTRAP_ADMIN_NAME"
            }) start.EnvironmentVariables.Remove(key);

            var ready = new TaskCompletionSource<int>();
            var child = new Process { StartInfo = start, EnableRaisingEvents = true };
            child.OutputDataReceived += delegate(object sender, DataReceivedEventArgs args) {
                if (args.Data != null) ui.Post(delegate { ReadMessage(child, args.Data, ready); }, null);
            };
            child.ErrorDataReceived += delegate { };
            child.Exited += delegate {
                ui.Post(async delegate {
                    if (node != child || exiting) return;
                    if (starting) ready.TrySetResult(0);
                    else
                    {
                        timer.Stop();
                        MessageBox.Show("O aplicativo foi interrompido. Abra-o novamente.",
                            Name, MessageBoxButtons.OK, MessageBoxIcon.Error);
                        await ExitAsync(true);
                    }
                }, null);
            };
            node = child;
            if (!child.Start()) throw new InvalidOperationException("Servidor indisponível.");
            child.StandardInput.NewLine = "\n";
            child.BeginOutputReadLine();
            child.BeginErrorReadLine();
            var winner = await Task.WhenAny(ready.Task, Task.Delay(15000));
            if (winner != ready.Task || ready.Task.Result == 0) throw new InvalidOperationException("Servidor indisponível.");
            string address = "http://127.0.0.1:" + ready.Task.Result;
            if (!await Task.Run(() => CheckHealth(address)) || child.HasExited)
                throw new InvalidOperationException("Servidor indisponível.");
            url = address;
            starting = false;
            open.Enabled = backup.Enabled = true;
            tray.Visible = true;
            OpenApp();
            return;
        }
        catch (Exception)
        {
            timer.Stop();
            MessageBox.Show("Não foi possível iniciar o aplicativo. Confira se a pasta está completa e permite gravação.",
                Name, MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
        await ExitAsync(false);
    }

    public sealed class ReadyMessage { public int port { get; set; } public string url { get; set; } }
    public sealed class BackupMessage { public bool ok { get; set; } public string file_name { get; set; } }

    private void ReadMessage(Process source, string line, TaskCompletionSource<int> ready)
    {
        if (node != source || exiting) return;
        try
        {
            const string readyPrefix = "APP_READY ";
            const string backupPrefix = "APP_BACKUP ";
            if (line.StartsWith(readyPrefix, StringComparison.Ordinal))
            {
                var message = json.Deserialize<ReadyMessage>(line.Substring(readyPrefix.Length));
                if (message.port > 0 && message.port <= 65535 && message.url == "http://127.0.0.1:" + message.port)
                    ready.TrySetResult(message.port);
            }
            else if (line.StartsWith(backupPrefix, StringComparison.Ordinal) && pendingBackup != null)
                pendingBackup.TrySetResult(json.Deserialize<BackupMessage>(line.Substring(backupPrefix.Length)));
        }
        catch (ArgumentException) { }
        catch (InvalidOperationException) { }
    }

    private static bool CheckHealth(string address)
    {
        try
        {
            var request = (HttpWebRequest)WebRequest.Create(address + "/api/health");
            request.Proxy = null;
            request.Timeout = request.ReadWriteTimeout = 1500;
            request.AllowAutoRedirect = false;
            using (var response = (HttpWebResponse)request.GetResponse())
                return response.StatusCode == HttpStatusCode.OK;
        }
        catch (WebException) { return false; }
    }

    private async Task BackupAsync()
    {
        if (node == null || pendingBackup != null || exiting) return;
        var response = new TaskCompletionSource<BackupMessage>();
        pendingBackup = response;
        backup.Enabled = false;
        try
        {
            node.StandardInput.WriteLine("backup");
            var winner = await Task.WhenAny(response.Task, Task.Delay(60000));
            if (exiting) return;
            var saved = winner == response.Task ? response.Task.Result : null;
            if (saved == null || !saved.ok) throw new IOException();
            tray.ShowBalloonTip(3000, "Backup concluído", saved.file_name, ToolTipIcon.Info);
        }
        catch (Exception)
        {
            if (!exiting) tray.ShowBalloonTip(3500, "Não foi possível fazer o backup",
                "Confira o espaço disponível e a permissão da pasta de dados.", ToolTipIcon.Warning);
        }
        finally { pendingBackup = null; backup.Enabled = !exiting; }
    }

    private async void OpenApp()
    {
        if (url == null || exiting) return;
        RefreshWindows();
        foreach (IntPtr window in appWindows.Keys)
        {
            ShowWindowAsync(window, 9);
            SetForegroundWindow(window);
            return;
        }
        if (browserOpenedAt != default(DateTime) && DateTime.UtcNow - browserOpenedAt < TimeSpan.FromSeconds(3))
            return;
        previousWindows = new HashSet<IntPtr>(AgencyWindows().Keys);
        browserOpenedAt = DateTime.UtcNow;
        lastWindowClosedAt = null;
        foreach (string candidate in BrowserCandidates())
        {
            if (!File.Exists(candidate)) continue;
            try
            {
                using (var browser = Process.Start(new ProcessStartInfo {
                    FileName = candidate, UseShellExecute = false,
                    Arguments = "--app=" + Quote(url) + " --user-data-dir=" +
                        Quote(Path.Combine(DataDirectory, "webview")) +
                        " --no-first-run --no-default-browser-check --disable-background-mode"
                }))
                {
                    if (browser == null) continue;
                    dedicatedBrowser = true;
                    dedicatedBrowserPid = browser.Id;
                    return;
                }
            }
            catch (System.ComponentModel.Win32Exception) { }
        }
        try
        {
            using (Process.Start(new ProcessStartInfo(url) { UseShellExecute = true })) { }
            dedicatedBrowser = false;
            return;
        }
        catch (Exception)
        {
            timer.Stop();
            MessageBox.Show("Não foi possível abrir o navegador.", Name, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
        await ExitAsync(false);
    }

    private void RefreshWindows()
    {
        if (browserOpenedAt == default(DateTime)) return;
        bool hadWindow = appWindows.Count > 0;
        foreach (var item in new List<KeyValuePair<IntPtr, uint>>(appWindows))
        {
            uint owner;
            GetWindowThreadProcessId(item.Key, out owner);
            if (owner != item.Value || !IsWindow(item.Key)) appWindows.Remove(item.Key);
        }
        foreach (var item in AgencyWindows())
        {
            if (!previousWindows.Contains(item.Key)) appWindows[item.Key] = item.Value;
        }
        if (hadWindow && appWindows.Count == 0) lastWindowClosedAt = DateTime.UtcNow;
    }

    private async Task ExitAsync(bool closeApp)
    {
        if (exiting) return;
        exiting = true;
        timer.Stop();
        open.Enabled = backup.Enabled = false;
        if (closeApp && dedicatedBrowser)
        {
            RefreshWindows();
            foreach (var window in appWindows)
                if (window.Value == dedicatedBrowserPid) PostMessage(window.Key, 0x0010, IntPtr.Zero, IntPtr.Zero);
        }
        var child = node;
        node = null;
        if (pendingBackup != null) pendingBackup.TrySetResult(null);
        if (child != null) await Task.Run(() => StopProcess(child));
        tray.Visible = false;
        ExitThread();
    }

    private static void StopProcess(Process child)
    {
        using (child)
        {
            try
            {
                if (child.HasExited) return;
                try { child.StandardInput.WriteLine("exit"); }
                catch (IOException) { }
                catch (InvalidOperationException) { }
                if (child.WaitForExit(4500)) return;
                child.Kill();
                child.WaitForExit(1000);
            }
            catch (InvalidOperationException) { }
            catch (System.ComponentModel.Win32Exception) { }
        }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && !disposed)
        {
            disposed = true;
            timer.Dispose();
            tray.Visible = false;
            tray.Dispose();
            menu.Dispose();
            if (icon != null) icon.Dispose();
            if (node != null) StopProcess(node);
        }
        base.Dispose(disposing);
    }

    private void OpenDataDirectory()
    {
        try
        {
            Directory.CreateDirectory(DataDirectory);
            using (Process.Start(new ProcessStartInfo(DataDirectory) { UseShellExecute = true })) { }
        }
        catch (Exception)
        {
            MessageBox.Show("Não foi possível abrir a pasta de dados.", Name, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    private static string Quote(string value) { return "\"" + value + "\""; }

    private static IEnumerable<string> BrowserCandidates()
    {
        var directories = new[] {
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData)
        };
        foreach (string name in new[] { @"Microsoft\Edge\Application\msedge.exe", @"Google\Chrome\Application\chrome.exe" })
            foreach (string directory in directories)
                if (!String.IsNullOrEmpty(directory)) yield return Path.Combine(directory, name);
    }

    private static Dictionary<IntPtr, uint> AgencyWindows()
    {
        var matches = new Dictionary<IntPtr, uint>();
        var title = new StringBuilder(256);
        var className = new StringBuilder(128);
        EnumWindows(delegate(IntPtr window, IntPtr data) {
            if (!IsWindowVisible(window)) return true;
            GetClassName(window, className, className.Capacity);
            string kind = className.ToString();
            if (!kind.StartsWith("Chrome_WidgetWin_", StringComparison.Ordinal) && kind != "MozillaWindowClass" &&
                kind != "ApplicationFrameWindow" && kind != "IEFrame") return true;
            GetWindowText(window, title, title.Capacity);
            string value = title.ToString();
            if (value == Name || value.StartsWith(Name + " - ", StringComparison.Ordinal) ||
                value.StartsWith(Name + " — ", StringComparison.Ordinal) ||
                value.EndsWith("| " + Name, StringComparison.Ordinal))
            {
                uint owner;
                GetWindowThreadProcessId(window, out owner);
                if (owner != 0) matches[window] = owner;
            }
            return true;
        }, IntPtr.Zero);
        return matches;
    }

    private delegate bool WindowVisitor(IntPtr window, IntPtr data);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr window, int command);
    [DllImport("user32.dll")] private static extern bool EnumWindows(WindowVisitor visitor, IntPtr data);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr window, StringBuilder title, int length);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr window, StringBuilder name, int length);
}
