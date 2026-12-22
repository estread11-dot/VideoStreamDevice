// «Монитор камеры»: запускает локальный сервер (Node.js) и открывает окно приложения в Edge/Chrome.
// Собирается встроенным в Windows компилятором C# (.NET Framework 4) — см. installer\build.ps1.
//   CameraMonitor.exe               — запустить сервер (если ещё не запущен) и открыть окно
//   CameraMonitor.exe --stop        — остановить сервер (перед обновлением и удалением программы)
//   CameraMonitor.exe --server-only — только запустить сервер (для проверок)
// Порт — 8770 или из переменной VSD_PORT.
using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("Монитор камеры")]
[assembly: System.Reflection.AssemblyProduct("Монитор камеры")]
[assembly: System.Reflection.AssemblyVersion("1.3.0.0")]
[assembly: System.Reflection.AssemblyFileVersion("1.3.0.0")]

static class Launcher
{
    const string Title = "Монитор камеры";

    static int Port()
    {
        int p;
        string env = Environment.GetEnvironmentVariable("VSD_PORT");
        return int.TryParse(env, out p) && p > 0 && p < 65536 ? p : 8770;
    }

    [STAThread]
    static int Main(string[] args)
    {
        string url = "http://127.0.0.1:" + Port() + "/";
        if (Array.IndexOf(args, "--stop") >= 0) return Stop(url);
        bool serverOnly = Array.IndexOf(args, "--server-only") >= 0;
        // Два быстрых запуска подряд не должны поднять два сервера.
        using (Mutex m = new Mutex(false, "VideoStreamMonitor-Launcher"))
        {
            bool locked = false;
            try { locked = m.WaitOne(20000); } catch (AbandonedMutexException) { locked = true; }
            try
            {
                if (!Ping(url))
                {
                    string err = StartServer(url);
                    if (err != null) { Error(err); return 1; }
                }
            }
            catch (Exception e)
            {
                Error("Не удалось запустить сервер монитора: " + e.Message);
                return 1;
            }
            finally
            {
                if (locked) m.ReleaseMutex();
            }
        }
        if (!serverOnly) OpenWindow(url);
        return 0;
    }

    static bool Ping(string url)
    {
        try
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url + "api/ping");
            req.Timeout = 1000;
            req.Proxy = null;
            using (WebResponse resp = req.GetResponse())
            using (StreamReader r = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
            {
                return r.ReadToEnd().Contains("\"vsd-monitor\"");
            }
        }
        catch { return false; }
    }

    static string Root() { return Path.GetDirectoryName(Application.ExecutablePath); }

    /** Node.js: свой (папка node рядом), иначе установленный. */
    static string FindNode(string root)
    {
        string bundled = Path.Combine(root, "node\\node.exe");
        if (File.Exists(bundled)) return bundled;
        foreach (string dir in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';'))
        {
            string d = dir.Trim().Trim('"');
            if (d.Length == 0) continue;
            try
            {
                string p = Path.Combine(d, "node.exe");
                if (File.Exists(p)) return p;
            }
            catch { }
        }
        string pf = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs\\node.exe");
        return File.Exists(pf) ? pf : null;
    }

    static string StartServer(string url)
    {
        string root = Root();
        string server = Path.Combine(root, "app\\server.js");
        if (!File.Exists(server)) server = Path.Combine(root, "server.js");
        if (!File.Exists(server)) return "Не найдены файлы программы (server.js). Переустановите «Монитор камеры».";
        string node = FindNode(root);
        if (node == null) return "Не найден Node.js. Переустановите «Монитор камеры».";
        ProcessStartInfo psi = new ProcessStartInfo(node, "\"" + server + "\" --exit-when-idle --port " + Port());
        psi.WorkingDirectory = Path.GetDirectoryName(server);
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.WindowStyle = ProcessWindowStyle.Hidden;
        Process p = Process.Start(psi);
        for (int i = 0; i < 60; i++)
        {
            if (Ping(url)) return null;
            if (p.HasExited) break;
            Thread.Sleep(250);
        }
        string log = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "VideoStreamMonitor\\server.log");
        return "Сервер монитора не запустился.\nЖурнал: " + log + "\nВозможно, порт " + Port() + " занят другой программой.";
    }

    /** Окно приложения: Edge или Chrome без адресной строки, иначе браузер по умолчанию. */
    static void OpenWindow(string url)
    {
        string pf86 = Environment.GetEnvironmentVariable("ProgramFiles(x86)") ?? "";
        string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        string la = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string[] browsers = {
            Path.Combine(pf86, "Microsoft\\Edge\\Application\\msedge.exe"),
            Path.Combine(pf, "Microsoft\\Edge\\Application\\msedge.exe"),
            Path.Combine(pf, "Google\\Chrome\\Application\\chrome.exe"),
            Path.Combine(pf86, "Google\\Chrome\\Application\\chrome.exe"),
            Path.Combine(la, "Google\\Chrome\\Application\\chrome.exe"),
        };
        foreach (string b in browsers)
        {
            if (Path.IsPathRooted(b) && File.Exists(b))
            {
                // --autoplay-policy: сигналы начала и конца записи звучат без щелчка в окне.
                ProcessStartInfo psi = new ProcessStartInfo(b, "--app=" + url + " --window-size=1280,800 --autoplay-policy=no-user-gesture-required");
                psi.UseShellExecute = false;
                Process.Start(psi);
                return;
            }
        }
        Process.Start(url);
    }

    /** Остановить сервер: он сохраняет запись на компьютер, если она идёт, и завершается. */
    static int Stop(string url)
    {
        if (!Ping(url)) return 0;
        try
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url + "api/quit");
            req.Method = "POST";
            req.Timeout = 10000;
            req.Proxy = null;
            req.Headers.Add("X-VSD-Window", "1");
            req.ContentLength = 0;
            using (req.GetResponse()) { }
        }
        catch { }
        for (int i = 0; i < 120 && Ping(url); i++) Thread.Sleep(250);
        Thread.Sleep(500); // процесс node.exe завершается чуть позже, чем закрывается порт
        return 0;
    }

    static void Error(string text)
    {
        MessageBox.Show(text, Title, MessageBoxButtons.OK, MessageBoxIcon.Error);
    }
}
