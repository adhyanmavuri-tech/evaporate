// evaporate-start: what the sim runs from its startup list (EXE.xml). It starts the mod hidden (no window) and
// exits. The mod waits for the sim and the flight, and stops when the sim closes. What this program has to say (that it
// started, or why it could not) goes into logs\evaporate-run.log, the mod's own log, so a tablet that says "not running"
// can be looked into.
// The Node.js it uses is the one in the mod's node folder when there is one (the download carries its own), else the one installed on this PC.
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
        // the Node.js that comes with the mod first, then the one installed on this PC
        string node = Path.Combine(project, "node", "node.exe");
        bool ours = File.Exists(node);
        if (!ours)
        {
            node = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
            if (!File.Exists(node)) node = "node.exe";
        }
        if (!File.Exists(script))
        {
            Note(project, "could not start: the mod's program is not at " + script + " (was the folder moved or deleted?)");
            return 1;
        }
        try
        {
            string old = TooOld(node);
            if (old != null) Note(project, "Node.js here is " + old + "; Evaporate needs 24 or newer (nodejs.org), so it may not start");
            ProcessStartInfo p = new ProcessStartInfo(node, "\"" + script + "\" --service");
            p.WorkingDirectory = project;
            p.UseShellExecute = false;
            p.CreateNoWindow = true;
            Process.Start(p);
            Note(project, ours ? "started by the sim's startup list, with the Node.js that came with Evaporate" : "started by the sim's startup list");
            return 0;
        }
        catch (Exception e)
        {
            Note(project, "could not start: " + e.Message + " (looked for Node.js at " + node + ")");
            return 1;
        }
    }

    // The version of Node.js when it is older than 24 (null when it is new enough, or cannot be asked).
    static string TooOld(string node)
    {
        try
        {
            ProcessStartInfo q = new ProcessStartInfo(node, "--version");
            q.UseShellExecute = false;
            q.CreateNoWindow = true;
            q.RedirectStandardOutput = true;
            using (Process ask = Process.Start(q))
            {
                if (!ask.WaitForExit(5000))
                {
                    try { ask.Kill(); }
                    catch (Exception) { }
                    return null;
                }
                string v = ask.StandardOutput.ReadToEnd().Trim();
                int major;
                if (v.StartsWith("v") && int.TryParse(v.Substring(1).Split('.')[0], out major) && major < 24) return v;
            }
        }
        catch (Exception) { }
        return null;
    }

    // One line in the mod's log (the folder is made when it is not there yet); a log that cannot be written is not worth stopping for.
    static void Note(string project, string what)
    {
        try
        {
            string logs = Path.Combine(project, "logs");
            Directory.CreateDirectory(logs);
            File.AppendAllText(Path.Combine(logs, "evaporate-run.log"), DateTime.Now.ToString("HH:mm:ss") + "  " + what + Environment.NewLine);
        }
        catch (Exception) { }
    }
}
