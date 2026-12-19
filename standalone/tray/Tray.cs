// OpenWorld Server: the Windows tray app for the standalone dedicated server.
//
// It runs openworld-server.exe (next to it) with no window, keeps it running
// (starts it again when it stops, for example after a restart from the
// dashboard), and puts an icon next to the clock:
//   Open dashboard     signs in by itself (the key goes in the address's #key=)
//   Show log           the server's output (server.log in the data folder)
//   Open data folder   settings (server.json), saves and the dashboard key
//   Restart server
//   Start with Windows on by default (HKCU\...\Run)
//   Quit               saves and stops the server, then closes (so does Stop in the dashboard)
// One copy runs at a time; starting it again opens the dashboard.
// Settings and saves: %LOCALAPPDATA%\OpenWorld Server. PORT from the
// environment or port.txt in that folder (default 10000).
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace OpenWorldServer
{
    static class Program
    {
        [STAThread]
        static void Main(string[] args)
        {
            using (var single = new Mutex(true, @"Local\OpenWorldServerTray", out bool first))
            {
                if (!first)
                {
                    // Already running: ask that copy to open the dashboard.
                    try { using (var signal = EventWaitHandle.OpenExisting(@"Local\OpenWorldServerOpen")) signal.Set(); } catch { }
                    return;
                }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new TrayApp(args.Contains("--background")));
            }
        }
    }

    sealed class TrayApp : ApplicationContext
    {
        const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        const string RunName = "OpenWorld Server";
        const string ReleasesApi = "https://api.github.com/repos/kingimann/openworld/releases?per_page=30";
        const string ReleasesPage = "https://github.com/kingimann/openworld/releases";

        readonly string appDir = AppDomain.CurrentDomain.BaseDirectory;
        readonly string dataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "OpenWorld Server");
        readonly NotifyIcon icon;
        readonly ToolStripMenuItem statusItem, startupItem, updateItem;
        readonly System.Windows.Forms.Timer watch;
        readonly EventWaitHandle openSignal = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\OpenWorldServerOpen");
        readonly SynchronizationContext ui;
        readonly int port;
        Process server;
        StreamWriter log;
        bool quitting;
        int quickExits;
        DateTime startedAt, nextStart = DateTime.MinValue;
        string updateUrl;

        string ServerExe => Path.Combine(appDir, "openworld-server.exe");
        string LogFile => Path.Combine(dataDir, "server.log");
        string Dashboard => "http://localhost:" + port + "/admin";

        public TrayApp(bool background)
        {
            ui = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();
            Directory.CreateDirectory(dataDir);
            port = ReadPort();

            var menu = new ContextMenuStrip();
            statusItem = new ToolStripMenuItem("Starting…") { Enabled = false };
            menu.Items.Add(statusItem);
            menu.Items.Add(new ToolStripSeparator());
            var open = new ToolStripMenuItem("Open dashboard", null, (s, e) => OpenDashboard()) { Font = new Font(menu.Font, FontStyle.Bold) };
            menu.Items.Add(open);
            menu.Items.Add("Show log", null, (s, e) => Shell(LogFile));
            menu.Items.Add("Open data folder", null, (s, e) => Shell(dataDir));
            menu.Items.Add("Restart server", null, (s, e) => Restart());
            menu.Items.Add(new ToolStripSeparator());
            startupItem = new ToolStripMenuItem("Start with Windows", null, (s, e) => SetStartup(!StartsWithWindows())) { Checked = StartsWithWindows() };
            menu.Items.Add(startupItem);
            updateItem = new ToolStripMenuItem("Update available", null, (s, e) => Shell(updateUrl ?? ReleasesPage)) { Visible = false };
            menu.Items.Add(updateItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Quit", null, (s, e) => Quit());

            icon = new NotifyIcon { Icon = LoadIcon(), Text = "OpenWorld Server", ContextMenuStrip = menu, Visible = true };
            icon.DoubleClick += (s, e) => OpenDashboard();
            icon.BalloonTipClicked += (s, e) => OpenDashboard();

            // First run: start with Windows unless turned off later.
            string firstRun = Path.Combine(dataDir, "tray-installed");
            bool isFirst = !File.Exists(firstRun);
            if (isFirst) { SetStartup(true); File.WriteAllText(firstRun, DateTime.UtcNow.ToString("o")); }
            else if (StartsWithWindows()) SetStartup(true);   // the folder may have moved: keep the path current

            if (!File.Exists(ServerExe))
            {
                MessageBox.Show("openworld-server.exe is missing. Keep it in the same folder as OpenWorld Server.exe.", "OpenWorld Server", MessageBoxButtons.OK, MessageBoxIcon.Error);
                quitting = true;
                ExitThread();
                return;
            }
            StartServer();

            watch = new System.Windows.Forms.Timer { Interval = 1000 };
            watch.Tick += (s, e) => Tick();
            watch.Start();
            ThreadPool.RegisterWaitForSingleObject(openSignal, (st, to) => ui.Post(_ => OpenDashboard(), null), null, -1, false);

            if (isFirst) WhenReady(() => OpenDashboard());
            else if (!background) WhenReady(() => icon.ShowBalloonTip(4000, "OpenWorld Server is running", "Double-click the icon to open the dashboard.", ToolTipIcon.Info));
            new Thread(CheckForUpdate) { IsBackground = true }.Start();
        }

        // ---------------- The server process ----------------

        void StartServer()
        {
            try
            {
                RotateLog();
                log = new StreamWriter(new FileStream(LogFile, FileMode.Append, FileAccess.Write, FileShare.ReadWrite), new UTF8Encoding(false)) { AutoFlush = true };
                var info = new ProcessStartInfo(ServerExe)
                {
                    WorkingDirectory = dataDir, UseShellExecute = false, CreateNoWindow = true,
                    RedirectStandardOutput = true, RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
                };
                info.EnvironmentVariables["DATA_DIR"] = dataDir;
                info.EnvironmentVariables["PORT"] = port.ToString();
                server = new Process { StartInfo = info, EnableRaisingEvents = true };
                server.OutputDataReceived += (s, e) => Line(e.Data);
                server.ErrorDataReceived += (s, e) => Line(e.Data);
                server.Start();
                Job.Add(server);   // the server goes when this app goes, even if it is killed
                server.BeginOutputReadLine();
                server.BeginErrorReadLine();
                startedAt = DateTime.UtcNow;
                SetStatus("Running on port " + port);
            }
            catch (Exception ex)
            {
                SetStatus("Could not start: " + ex.Message);
                nextStart = DateTime.UtcNow.AddSeconds(30);
            }
        }

        void Line(string text)
        {
            if (text == null) return;
            try { lock (this) log?.WriteLine(text); } catch { }
            if (text.StartsWith("Listed on ")) ui.Post(_ => SetStatus("Running · listed in the server list"), null);
            else if (text.StartsWith("The server list refused this server")) ui.Post(_ => SetStatus("Running · not listed (see the dashboard)"), null);
        }

        void Tick()
        {
            if (quitting) return;
            if (server != null && server.HasExited && server.ExitCode == 3)
            {
                // Stopped on purpose from the dashboard: close the tray app too.
                quitting = true;
                try { lock (this) log?.Dispose(); } catch { }
                icon.Visible = false;
                ExitThread();
                return;
            }
            if (server != null && server.HasExited)
            {
                // Stopped (a restart from the dashboard, or a crash): start it again.
                bool quick = (DateTime.UtcNow - startedAt).TotalSeconds < 20;
                quickExits = quick ? quickExits + 1 : 0;
                server.Dispose();
                server = null;
                try { lock (this) { log?.Dispose(); log = null; } } catch { }
                int wait = quickExits >= 3 ? 30 : 2;
                if (quickExits == 3)
                    icon.ShowBalloonTip(8000, "The server keeps stopping", LastLogLine() + "\nRight-click the icon and pick Show log.", ToolTipIcon.Warning);
                SetStatus(quickExits >= 3 ? "Stopped · trying again in 30 s" : "Restarting…");
                nextStart = DateTime.UtcNow.AddSeconds(wait);
            }
            if (server == null && DateTime.UtcNow >= nextStart) StartServer();
        }

        void Restart()
        {
            if (!Post("restart")) { try { server?.Kill(); } catch { } }
            SetStatus("Restarting…");
        }

        void Quit()
        {
            quitting = true;
            SetStatus("Stopping…");
            if (server != null && !server.HasExited)
            {
                // Ask it to save and stop; kill it if it hasn't after 10 seconds.
                Post("stop");
                if (!server.WaitForExit(10000)) { try { server.Kill(); } catch { } }
            }
            try { lock (this) log?.Dispose(); } catch { }
            icon.Visible = false;
            ExitThread();
        }

        // A dashboard API call with the key (admin.js).
        bool Post(string call)
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/admin/api/" + call);
                req.Method = "POST";
                req.Timeout = 5000;
                req.ContentType = "application/json";
                req.Headers["authorization"] = "Bearer " + Key();
                req.Headers["x-dashboard"] = "1";
                var body = Encoding.UTF8.GetBytes("{}");
                using (var s = req.GetRequestStream()) s.Write(body, 0, body.Length);
                using (var r = (HttpWebResponse)req.GetResponse()) return (int)r.StatusCode == 200;
            }
            catch { return false; }
        }

        // ---------------- Dashboard, log, startup ----------------

        string Key()
        {
            string env = Environment.GetEnvironmentVariable("ADMIN_TOKEN");
            if (!string.IsNullOrEmpty(env)) return env.Trim();
            try { return File.ReadAllText(Path.Combine(dataDir, "admin-token")).Trim(); } catch { return ""; }
        }

        void OpenDashboard()
        {
            string key = Key();
            Shell(Dashboard + (key.Length > 0 ? "#key=" + Uri.EscapeDataString(key) : ""));
        }

        // Runs fn once the server answers (or after 20 seconds).
        void WhenReady(Action fn)
        {
            new Thread(() =>
            {
                for (int i = 0; i < 40; i++)
                {
                    try
                    {
                        var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/health");
                        req.Timeout = 1000;
                        using (req.GetResponse()) break;
                    }
                    catch { Thread.Sleep(500); }
                }
                ui.Post(_ => fn(), null);
            }) { IsBackground = true }.Start();
        }

        bool StartsWithWindows()
        {
            using (var k = Registry.CurrentUser.OpenSubKey(RunKey)) return k?.GetValue(RunName) is string;
        }

        void SetStartup(bool on)
        {
            try
            {
                using (var k = Registry.CurrentUser.CreateSubKey(RunKey))
                {
                    if (on) k.SetValue(RunName, "\"" + Application.ExecutablePath + "\" --background");
                    else k.DeleteValue(RunName, false);
                }
            }
            catch { }
            if (startupItem != null) startupItem.Checked = StartsWithWindows();
        }

        int ReadPort()
        {
            if (int.TryParse(Environment.GetEnvironmentVariable("PORT"), out int p) && p > 0 && p < 65536) return p;
            try { if (int.TryParse(File.ReadAllText(Path.Combine(dataDir, "port.txt")).Trim(), out p) && p > 0 && p < 65536) return p; } catch { }
            return 10000;
        }

        void RotateLog()
        {
            try
            {
                var f = new FileInfo(LogFile);
                if (f.Exists && f.Length > 5 * 1024 * 1024) { File.Copy(LogFile, LogFile + ".old", true); File.WriteAllText(LogFile, ""); }
            }
            catch { }
        }

        string LastLogLine()
        {
            try
            {
                using (var fs = new FileStream(LogFile, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                using (var r = new StreamReader(fs))
                {
                    var lines = r.ReadToEnd().Split('\n').Select(l => l.Trim()).Where(l => l.Length > 0).ToArray();
                    string last = lines.LastOrDefault() ?? "";
                    return last.Length > 180 ? last.Substring(0, 180) + "…" : last;
                }
            }
            catch { return ""; }
        }

        void SetStatus(string text)
        {
            statusItem.Text = text;
            string tip = "OpenWorld Server · " + text;
            icon.Text = tip.Length > 63 ? tip.Substring(0, 63) : tip;
        }

        static void Shell(string target)
        {
            try { Process.Start(new ProcessStartInfo(target) { UseShellExecute = true }); } catch { }
        }

        static Icon LoadIcon()
        {
            try { using (var s = Assembly.GetExecutingAssembly().GetManifestResourceStream("app.ico")) return new Icon(s); }
            catch { return SystemIcons.Application; }
        }

        // A newer server-v* release on GitHub: show "Update available" in the menu.
        void CheckForUpdate()
        {
            try
            {
                ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
                var req = (HttpWebRequest)WebRequest.Create(ReleasesApi);
                req.UserAgent = "OpenWorldServer";
                req.Timeout = 10000;
                string json;
                using (var r = new StreamReader(req.GetResponse().GetResponseStream())) json = r.ReadToEnd();
                Version mine = Assembly.GetExecutingAssembly().GetName().Version, best = mine;
                string bestUrl = null;
                foreach (System.Text.RegularExpressions.Match m in System.Text.RegularExpressions.Regex.Matches(json,
                    "\"html_url\"\\s*:\\s*\"([^\"]+/releases/tag/server-v([0-9.]+))\""))
                {
                    if (Version.TryParse(m.Groups[2].Value, out Version v) && Normal(v) > Normal(best)) { best = v; bestUrl = m.Groups[1].Value; }
                }
                if (bestUrl != null) ui.Post(_ => { updateUrl = bestUrl; updateItem.Text = "Update available: " + best; updateItem.Visible = true; }, null);
            }
            catch { }
        }

        // A Windows job object that kills its processes when this app's handle closes.
        static class Job
        {
            [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
            static extern IntPtr CreateJobObject(IntPtr attributes, string name);
            [System.Runtime.InteropServices.DllImport("kernel32.dll")]
            static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits info, int length);
            [System.Runtime.InteropServices.DllImport("kernel32.dll")]
            static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

            [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
            struct BasicLimits { public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
            [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
            struct IoCounters { public ulong a, b, c, d, e, f; }
            [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
            struct ExtendedLimits { public BasicLimits Basic; public IoCounters Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }

            static IntPtr handle = IntPtr.Zero;
            public static void Add(Process p)
            {
                try
                {
                    if (handle == IntPtr.Zero)
                    {
                        handle = CreateJobObject(IntPtr.Zero, null);
                        var info = new ExtendedLimits();
                        info.Basic.LimitFlags = 0x2000;   // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                        SetInformationJobObject(handle, 9, ref info, System.Runtime.InteropServices.Marshal.SizeOf(typeof(ExtendedLimits)));
                    }
                    AssignProcessToJobObject(handle, p.Handle);
                }
                catch { }
            }
        }

        static Version Normal(Version v) => new Version(v.Major, v.Minor, Math.Max(0, v.Build), Math.Max(0, v.Revision));
    }
}
