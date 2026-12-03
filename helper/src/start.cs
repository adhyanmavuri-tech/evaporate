// evaporate-start: what the sim runs from its startup list (EXE.xml). It starts the mod hidden (no window) and
// exits. The mod waits for the sim and the flight, and stops when the sim closes.
// C# 5:  csc /target:winexe /optimize /out:evaporate-start.exe start.cs
using System;
using System.Diagnostics;
using System.IO;

internal static class Program
{
    static int Main()
    {
        string here = AppDomain.CurrentDomain.BaseDirectory;
        string project = Path.GetFullPath(Path.Combine(here, "..", ".."));
        string script = Path.Combine(project, "src", "control", "run.ts");
        string node = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
        if (!File.Exists(node)) node = "node.exe";
        try
        {
            ProcessStartInfo p = new ProcessStartInfo(node, "\"" + script + "\" --service");
            p.WorkingDirectory = project;
            p.UseShellExecute = false;
            p.CreateNoWindow = true;
            Process.Start(p);
            return 0;
        }
        catch (Exception e)
        {
            try { File.AppendAllText(Path.Combine(project, "logs", "evaporate-run.log"), DateTime.Now.ToString("HH:mm:ss") + "  could not start: " + e.Message + Environment.NewLine); }
            catch (Exception) { }
            return 1;
        }
    }
}
