// «Монитор камеры»: запускает локальный сервер (Node.js) и открывает окно приложения в Edge/Chrome.
// Собирается встроенным в Windows компилятором C# (.NET Framework 4) — см. installer\build.ps1 (он же задаёт версию).
//   CameraMonitor.exe                — запустить сервер (если ещё не запущен) и открыть окно
//   CameraMonitor.exe --stop         — остановить сервер перед обновлением и удалением программы: если идёт запись
//                                      на компьютер — сначала спросить, если она сохраняется — дождаться конца
//   CameraMonitor.exe --stop --quiet — то же, но без вопросов и окон
//   CameraMonitor.exe --server-only  — только запустить сервер, без вопросов и окон (для проверок)
//   CameraMonitor.exe --keep-awake   — не давать компьютеру уснуть, пока открыт стандартный ввод (так его запускает
//                                      сервер на время записи), а если сервер пропал посреди записи — запустить его снова
// Код завершения: 0 — сделано, 1 — не получилось, 2 — отменил пользователь.
// Порт — 8770 или из переменной VSD_PORT.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("Монитор камеры")]
[assembly: System.Reflection.AssemblyProduct("Монитор камеры")]

static class Launcher
{
    const string Title = "Монитор камеры";
    const int Done = 0, Failed = 1, Cancelled = 2;

    static readonly int port = Port();
    static readonly string url = "http://127.0.0.1:" + port + "/";
    static bool quiet;                   // без окон и вопросов
    static volatile string status = "";  // что сейчас происходит — для окна ожидания

    static int Port()
    {
        int p;
        string env = Environment.GetEnvironmentVariable("VSD_PORT");
        return int.TryParse(env, out p) && p > 0 && p < 65536 ? p : 8770;
    }

    [STAThread]
    static int Main(string[] args)
    {
        if (Array.IndexOf(args, "--keep-awake") >= 0) return KeepAwake();
        bool serverOnly = Array.IndexOf(args, "--server-only") >= 0;
        quiet = serverOnly || Array.IndexOf(args, "--quiet") >= 0;
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        if (Array.IndexOf(args, "--stop") >= 0) return Stop();

        string error = null;
        int code = Wait(delegate { error = Start(); return error == null ? Done : Failed; });
        if (error != null) Error(error);
        if (code != Done) return code;
        if (!serverOnly) OpenWindow();
        return Done;
    }

    // ---------------- Связь с сервером ----------------

    /**
     * Слушает ли кто-нибудь порт сервера. Это верный признак, что сервер работает: занятый делом или уже
     * завершающийся сервер на запросы не отвечает, но порт (и свои файлы) отпускает только вместе с процессом.
     */
    static bool Listening()
    {
        foreach (IPEndPoint e in IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners())
        {
            if (e.Port == port && e.Address.Equals(IPAddress.Loopback)) return true;
        }
        return false;
    }

    /** Ответ на запрос к серверу: null — ответа нет, "" — ответил не наш сервер. */
    static string Ask(string method, string path, int timeout)
    {
        try
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url + path);
            req.Method = method;
            req.Timeout = timeout;
            req.ReadWriteTimeout = timeout;
            req.KeepAlive = false;
            req.Proxy = null;
            if (method == "POST")
            {
                req.Headers.Add("X-VSD-Window", "1");
                req.ContentLength = 0;
            }
            using (WebResponse resp = req.GetResponse())
            using (StreamReader r = new StreamReader(resp.GetResponseStream(), Encoding.UTF8)) return r.ReadToEnd();
        }
        catch (WebException e)
        {
            if (e.Response == null) return null;
            e.Response.Close();
            return "";
        }
        catch (IOException) { return null; }
    }

    /** В готовое видео сейчас добавляется бегущая строка (узнаём вместе с состоянием записи). */
    static bool tickerBusy;

    /** Состояние записи на компьютер (idle, starting, recording, saving); null — сервер не ответил, "" — на порту другая программа. */
    static string RecordingState()
    {
        if (!Listening()) return null; // запрос к закрытому порту Windows повторяла бы целую секунду
        string text = Ask("GET", "api/ping", 1000);
        if (text == null) return null;
        if (!text.Contains("\"vsd-monitor\"")) return "";
        tickerBusy = Regex.IsMatch(text, "\"ticker\"\\s*:\\s*true");
        Match m = Regex.Match(text, "\"recording\"\\s*:\\s*\"(\\w+)\"");
        return m.Success ? m.Groups[1].Value : "idle";
    }

    // ---------------- Запуск ----------------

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

    /** Запустить сервер, если он ещё не работает. @return null или текст ошибки. */
    static string Start()
    {
        status = "«Монитор камеры» запускается…";
        try
        {
            // Два быстрых запуска подряд не должны поднять два сервера.
            using (Mutex m = new Mutex(false, "VideoStreamMonitor-Launcher" + (port == 8770 ? "" : "-" + port)))
            {
                bool locked = false;
                try { locked = m.WaitOne(60000); } catch (AbandonedMutexException) { locked = true; }
                try { return StartServer(); }
                finally { if (locked) m.ReleaseMutex(); }
            }
        }
        catch (Exception e)
        {
            return "Не удалось запустить «Монитор камеры»: " + e.Message;
        }
    }

    static string StartServer()
    {
        Process p = null;
        int starts = 0;
        Stopwatch time = Stopwatch.StartNew();
        while (time.Elapsed.TotalSeconds < 45)
        {
            string state = RecordingState();
            if (!string.IsNullOrEmpty(state)) return null;
            if (p != null && p.HasExited && p.ExitCode != 0) break; // сервер запустился и сразу сломался
            if (state == "") return "«Монитор камеры» не может запуститься: его порт " + port + " занят другой программой.\nЗакройте её или перезагрузите компьютер и попробуйте снова.";
            // Порт занят, а ответа нет: сервер уже запущен, но занят делом или как раз завершается. Второй сервер рядом
            // с ним не заработает (сразу выйдет с кодом 0), поэтому ждём ответа, а освободится порт — запускаем.
            bool taken = Listening();
            if (!taken && (p == null || p.HasExited))
            {
                if (++starts > 3) break;
                string node, server, error = FindFiles(out node, out server);
                if (error != null) return error;
                p = Run(node, server);
            }
            Thread.Sleep(100);
        }
        string log = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "VideoStreamMonitor\\server.log");
        return "«Монитор камеры» не запустился. Попробуйте ещё раз, а если не поможет — перезагрузите компьютер.\n"
            + "Возможно, его порт " + port + " занят другой программой.\n\nЖурнал: " + log;
    }

    static string FindFiles(out string node, out string server)
    {
        string root = Root();
        node = null;
        server = Path.Combine(root, "app\\server.js");
        if (!File.Exists(server)) server = Path.Combine(root, "server.js");
        if (!File.Exists(server)) return "Не найдены файлы программы (server.js). Переустановите «Монитор камеры».";
        node = FindNode(root);
        return node == null ? "Не найден Node.js. Переустановите «Монитор камеры»." : null;
    }

    static Process Run(string node, string server)
    {
        ProcessStartInfo psi = new ProcessStartInfo(node, "\"" + server + "\" --exit-when-idle --port " + port);
        psi.WorkingDirectory = Path.GetDirectoryName(server);
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.WindowStyle = ProcessWindowStyle.Hidden;
        // Эта программа нужна серверу, чтобы компьютер не уснул во время записи, а папку «Видео» (её могли перенести)
        // самому серверу пришлось бы узнавать долго.
        psi.EnvironmentVariables["VSD_LAUNCHER"] = Application.ExecutablePath;
        string videos = Environment.GetFolderPath(Environment.SpecialFolder.MyVideos, Environment.SpecialFolderOption.DoNotVerify);
        if (videos.Length > 0) psi.EnvironmentVariables["VSD_VIDEOS_DIR"] = videos;
        return Process.Start(psi);
    }

    /** Окно приложения: Edge или Chrome без адресной строки, иначе браузер по умолчанию. */
    static void OpenWindow()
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

    // ---------------- Остановка ----------------

    /** Остановить сервер. Запись на компьютер при этом не пропадает: сервер сохраняет её и только потом завершается. */
    static int Stop()
    {
        string state = null;
        status = "«Монитор камеры» закрывается…";
        int code = Wait(delegate
        {
            // Занятый сервер отвечает не сразу. Если за полминуты ответа так и нет, порт занят другой программой.
            for (Stopwatch time = Stopwatch.StartNew(); state == null && time.Elapsed.TotalSeconds < 30 && Listening(); )
            {
                state = RecordingState();
                if (state == null) Thread.Sleep(250);
            }
            return Done;
        });
        if (code != Done || string.IsNullOrEmpty(state)) return code;
        if (!quiet && (state == "recording" || state == "starting") && !Confirm(
            "Сейчас идёт запись на компьютер. Остановить её?\n\nУже записанное видео сохранится, и «Монитор камеры» закроется.")) return Cancelled;
        if (!quiet && tickerBusy && !Confirm(
            "Сейчас в готовое видео добавляется бегущая строка. Прервать?\n\nИсходное видео не изменится, строку можно будет добавить заново.")) return Cancelled;
        return Wait(WaitStopped);
    }

    static int WaitStopped()
    {
        bool asked = false;
        int gone = 0;
        // Большой файл сохраняется долго, всё остальное — секунды.
        Stopwatch all = Stopwatch.StartNew(), stuck = Stopwatch.StartNew();
        for (; all.Elapsed.TotalMinutes < 20 && stuck.Elapsed.TotalSeconds < 90; Thread.Sleep(250))
        {
            if (!Listening())
            {
                if (++gone < 3) continue;
                Thread.Sleep(500); // node.exe отпускает свои файлы чуть позже, чем порт
                return Done;
            }
            gone = 0;
            string state = RecordingState();
            if (state == "saving")
            {
                status = "Сохраняется запись с камеры. Подождите: большой файл может сохраняться несколько минут, дальше всё продолжится само.";
                stuck.Restart();
            }
            // Просим завершиться, только когда файл сохранён: версия 1.3 оборвала бы сохранение на середине.
            else if (state != null && !asked) asked = Ask("POST", "api/quit", 10000) != null;
        }
        return Failed;
    }

    // ---------------- Не давать компьютеру уснуть ----------------

    [DllImport("kernel32.dll")]
    static extern uint SetThreadExecutionState(uint flags);

    static int KeepAwake()
    {
        // ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED. Действует, пока жив этот поток, — поэтому, даже если
        // сервер пропадёт, компьютер снова сможет уснуть: ввод закроется, и программа завершится.
        SetThreadExecutionState(0x80000003);
        bool finished = false;
        try
        {
            using (Stream input = Console.OpenStandardInput())
            {
                byte[] buf = new byte[256];
                while (input.Read(buf, 0, buf.Length) > 0) finished = true; // сервер прощается, когда запись закончена
            }
        }
        catch (IOException) { }
        if (finished) return Done;
        // Ввод закрылся без прощания: сервер аварийно завершился посреди записи. Поднимаем его снова — окно подключится
        // к нему само, а из недописанного файла он соберёт видео.
        quiet = true;
        return Start() == null ? Done : Failed;
    }

    // ---------------- Сообщения ----------------

    static void Error(string text)
    {
        if (quiet) Console.Error.WriteLine(text);
        else MessageBox.Show(text, Title, MessageBoxButtons.OK, MessageBoxIcon.Error);
    }

    static bool Confirm(string text)
    {
        // Невидимое окно «поверх всех» как владелец — иначе вопрос мог бы открыться за окном установки.
        using (Form owner = new Form())
        {
            owner.TopMost = true;
            return MessageBox.Show(owner, text, Title, MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) == DialogResult.Yes;
        }
    }

    /**
     * Выполнить work в отдельном потоке. Если это затянулось, пользователь видит окно: что происходит (status),
     * сколько уже прошло, и кнопку «Отменить». @return то, что вернула work, или Cancelled.
     */
    static int Wait(Func<int> work)
    {
        if (quiet) return work();
        int result = Failed;
        Thread t = new Thread(delegate() { try { result = work(); } catch (Exception) { } });
        t.IsBackground = true; // отменили — программа завершается, не дожидаясь его
        t.Start();
        if (t.Join(1500)) return result;
        using (Form form = WaitForm(t)) form.ShowDialog();
        return t.IsAlive ? Cancelled : result;
    }

    static Form WaitForm(Thread work)
    {
        Form form = new Form();
        form.Text = Title;
        try { form.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); }
        catch (ArgumentException) { } // программа лежит в сетевой папке
        form.Font = SystemFonts.MessageBoxFont;
        form.AutoScaleMode = AutoScaleMode.None;
        // Размеры ниже — для обычного шрифта Windows. У кого в настройках крупный текст, у того и окно крупнее.
        float k = form.Font.Height / 15f;
        Func<int, int, int, int, Rectangle> box = delegate(int x, int y, int w, int h)
        {
            return new Rectangle((int)(x * k), (int)(y * k), (int)(w * k), (int)(h * k));
        };
        form.ClientSize = box(0, 0, 400, 150).Size;
        form.FormBorderStyle = FormBorderStyle.FixedDialog;
        form.MinimizeBox = form.MaximizeBox = false;
        form.StartPosition = FormStartPosition.CenterScreen;
        form.TopMost = true;

        Label text = new Label();
        text.Bounds = box(16, 14, 368, 52);
        ProgressBar bar = new ProgressBar();
        bar.Style = ProgressBarStyle.Marquee;
        bar.Bounds = box(16, 72, 368, 16);
        Label passed = new Label();
        passed.Bounds = box(16, 112, 240, 20);
        Button cancel = new Button();
        cancel.Text = "Отменить";
        cancel.Bounds = box(284, 106, 100, 28);
        cancel.Click += delegate { form.Close(); };
        form.CancelButton = cancel;
        form.Controls.AddRange(new Control[] { text, bar, passed, cancel });

        Stopwatch time = Stopwatch.StartNew();
        EventHandler show = delegate
        {
            text.Text = status;
            passed.Text = "Прошло " + (int)time.Elapsed.TotalMinutes + ":" + time.Elapsed.Seconds.ToString("00");
            if (!work.IsAlive) form.Close();
        };
        System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
        timer.Interval = 200;
        timer.Tick += show;
        form.Load += show;
        form.Shown += delegate { form.Activate(); timer.Start(); };
        form.FormClosed += delegate { timer.Dispose(); };
        return form;
    }
}
