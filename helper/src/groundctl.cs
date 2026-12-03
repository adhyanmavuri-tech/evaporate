// groundctl: Evaporate's hands inside the sim. It finds the simulator's two rain-ground settings
// (GAME/Weather/WetSpeed and GAME/Weather/DrySpeed) in the running sim's own memory and can change them.
// No Developer Mode is needed. It only writes the 4 bytes of a setting it has just checked, and in
// "serve" mode it puts the sim's own values back when it stops. The sim forgets every change on restart.
// C# 5, builds with the Windows .NET Framework compiler:
//   csc /platform:x64 /optimize /out:groundctl.exe groundctl.cs
//
// Usage:
//   groundctl status                      find and check both settings, change nothing
//   groundctl list PREFIX                 list the sim's settings whose name starts with PREFIX, change nothing
//   groundctl set wet|dry VALUE           change one setting and leave it
//   groundctl pulse wet|dry VALUE SECS    change one setting for SECS seconds, then put the old value back
//   groundctl serve                       commands on standard input, one per line:
//                                         get | set wet V | set dry V | reset | quit
// Every answer is one line of JSON. Exit codes: 0 fine, 1 usage, 2 sim not running, 3 cannot open, 4 check failed.
//
// How a setting looks in memory (sim 1.9.24.0, found 2026-11-26): a fixed record in the program's data,
// -0x10 pointer to the record type, +0x000 name, +0x108 group ("GAME"), +0x328 value, +0x32C copy,
// +0x330 default, +0x334 lowest, +0x338 highest, +0x33C step.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class Native
{
    [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr read);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool WriteProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr written);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr VirtualQueryEx(IntPtr h, IntPtr addr, out MBI mbi, IntPtr len);
    [DllImport("psapi.dll", SetLastError = true)] public static extern bool QueryWorkingSetEx(IntPtr h, [In, Out] WSEX[] info, int size);

    [StructLayout(LayoutKind.Sequential)]
    public struct MBI
    {
        public IntPtr BaseAddress; public IntPtr AllocationBase; public uint AllocationProtect; public uint Pad1;
        public IntPtr RegionSize; public uint State; public uint Protect; public uint Type; public uint Pad2;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct WSEX { public IntPtr VirtualAddress; public ulong Attributes; }
}

internal sealed class Setting
{
    public string Name;
    public long At;       // address of the name inside the record
    public long TypeOff;  // record type pointer, as an offset into the sim's program
    public float Value, Copy, Default, Min, Max, Step;
    public byte[] Raw;    // the 24 value bytes, for settings that are not decimal numbers
}

internal sealed class Sim
{
    const int Lead = 0x10;
    const int OffGroup = 0x108;
    const int OffValue = 0x328, OffCopy = 0x32C, OffDefault = 0x330, OffMin = 0x334, OffMax = 0x338, OffStep = 0x33C;
    const int ReadLen = Lead + 0x340;

    public readonly Process Proc;
    public readonly long Base;
    readonly long size;
    readonly IntPtr h;

    Sim(Process p, IntPtr handle, long b, long s) { Proc = p; h = handle; Base = b; size = s; }

    public static Sim Open(string procName, bool write, out string error, out int code)
    {
        error = null; code = 0;
        Process[] ps = Process.GetProcessesByName(procName);
        if (ps.Length == 0) { error = "sim not running"; code = 2; return null; }
        uint rights = 0x0010 | 0x0400;                 // read memory, query information
        if (write) rights |= 0x0020 | 0x0008;          // write memory, memory operations
        IntPtr handle = Native.OpenProcess(rights, false, ps[0].Id);
        if (handle == IntPtr.Zero) { error = "cannot open the sim, Windows error " + Marshal.GetLastWin32Error(); code = 3; return null; }
        try
        {
            ProcessModule m = ps[0].MainModule;
            return new Sim(ps[0], handle, m.BaseAddress.ToInt64(), m.ModuleMemorySize);
        }
        catch (Exception e) { error = "cannot read the sim's program list: " + e.Message; code = 3; return null; }
    }

    bool Read(long addr, byte[] buf, int len)
    {
        IntPtr got;
        return Native.ReadProcessMemory(h, new IntPtr(addr), buf, new IntPtr(len), out got) && got.ToInt64() == len;
    }

    // Every place in the sim program's writable data where the given bytes appear.
    public List<long> Search(byte[] pat)
    {
        List<long> hits = new List<long>();
        const int Chunk = 1 << 20;
        byte[] buf = new byte[Chunk + 1024];
        long addr = Base;
        int mbiSize = Marshal.SizeOf(typeof(Native.MBI));
        while (addr < Base + size)
        {
            Native.MBI m;
            if (Native.VirtualQueryEx(h, new IntPtr(addr), out m, new IntPtr(mbiSize)) == IntPtr.Zero) break;
            long b = m.BaseAddress.ToInt64(), s = m.RegionSize.ToInt64();
            if (s <= 0) break;
            bool writable = (m.Protect & 0xCC) != 0 && (m.Protect & 0x100) == 0;
            if (m.State == 0x1000 && writable)
            {
                for (long off = 0; off < s; off += Chunk)
                {
                    int want = (int)Math.Min((long)Chunk + pat.Length - 1, s - off);
                    IntPtr got;
                    Native.ReadProcessMemory(h, new IntPtr(b + off), buf, new IntPtr(want), out got);
                    int n = (int)got.ToInt64();
                    for (int i = 0; i < Chunk && i + pat.Length <= n; i++)
                    {
                        if (buf[i] != pat[0]) continue;
                        int k = 1;
                        while (k < pat.Length && buf[i + k] == pat[k]) k++;
                        if (k == pat.Length) hits.Add(b + off + i);
                    }
                }
            }
            addr = b + s;
        }
        return hits;
    }

    static string CString(byte[] b, int start, int max)
    {
        int n = 0;
        while (n < max && start + n < b.Length && b[start + n] != 0) n++;
        return Encoding.ASCII.GetString(b, start, n);
    }

    // Reads the record whose name starts at "at"; null when it does not look like a setting record.
    public Setting Parse(long at)
    {
        byte[] b = new byte[ReadLen];
        if (!Read(at - Lead, b, ReadLen)) return null;
        long type = BitConverter.ToInt64(b, 0);
        if (type < Base || type >= Base + size) return null;
        string name = CString(b, Lead, 256);
        string group = CString(b, Lead + OffGroup, 64);
        if (group.Length == 0 || !name.StartsWith(group + "/", StringComparison.Ordinal)) return null;
        Setting s = new Setting();
        s.Name = name; s.At = at; s.TypeOff = type - Base;
        s.Value = BitConverter.ToSingle(b, Lead + OffValue);
        s.Copy = BitConverter.ToSingle(b, Lead + OffCopy);
        s.Default = BitConverter.ToSingle(b, Lead + OffDefault);
        s.Min = BitConverter.ToSingle(b, Lead + OffMin);
        s.Max = BitConverter.ToSingle(b, Lead + OffMax);
        s.Step = BitConverter.ToSingle(b, Lead + OffStep);
        s.Raw = new byte[24];
        Array.Copy(b, Lead + OffValue, s.Raw, 0, 24);
        return s;
    }

    // ---------- the ground itself (found 2026-11-26) ----------
    // The sim keeps the ground's wetness in a weather record: target at +0x1F8, current value at +0x1FC, both in the
    // same units as rain (mm per hour). About 10 looks soaked with puddles; above about 4 the sim calls the ground wet.
    // The sim moves the current value toward the target with WetSpeed (up) or DrySpeed (down), so writing the current
    // value wets or dries the ground at once, with no rain. The record starts with the table at program+0x837EDF8.
    // It is only used while the sim's update code looks exactly as it did when found.
    const long GroundTable = 0x837EDF8;
    const long GroundCodeAt = 0x3A03617;
    static readonly byte[] GroundCode = { 0xF3, 0x0F, 0x10, 0x8E, 0xF8, 0x01, 0x00, 0x00, 0xF3, 0x41, 0x0F, 0x10, 0x96, 0xFC, 0x01, 0x00, 0x00, 0x0F, 0x2F, 0xCA, 0x76, 0x0A };
    public const int OffTarget = 0x1F8, OffCurrent = 0x1FC;

    List<long> ground;
    DateTime nextSearch = DateTime.MinValue;

    public bool GroundSupported()
    {
        byte[] b = new byte[GroundCode.Length];
        if (!Read(Base + GroundCodeAt, b, b.Length)) return false;
        for (int i = 0; i < b.Length; i++) if (b[i] != GroundCode[i]) return false;
        return true;
    }

    static bool Plausible(float f) { return Finite(f) && f >= 0f && f <= 200f; }

    public bool ReadGround(long at, out float target, out float current)
    {
        target = 0f; current = 0f;
        byte[] b = new byte[8];
        if (!Read(at, b, 8) || BitConverter.ToInt64(b, 0) != Base + GroundTable) return false;
        if (!Read(at + OffTarget, b, 8)) return false;
        target = BitConverter.ToSingle(b, 0);
        current = BitConverter.ToSingle(b, 4);
        return Plausible(target) && Plausible(current);
    }

    // The ground records, found again when one has moved (a new flight). Only memory already in RAM is searched.
    public List<long> Ground()
    {
        float t, c;
        if (ground != null && ground.Count > 0 && ground.TrueForAll(delegate(long a) { return ReadGround(a, out t, out c); })) return ground;
        // when it was not there (the menu, a loading screen), wait before searching all of memory again
        if (ground != null && ground.Count == 0 && DateTime.UtcNow < nextSearch) return ground;
        nextSearch = DateTime.UtcNow.AddSeconds(10);
        ground = new List<long>();
        if (!GroundSupported()) return ground;
        long want = Base + GroundTable;
        byte[] buf = new byte[4 << 20];
        long addr = 0;
        int msz = Marshal.SizeOf(typeof(Native.MBI));
        while (addr >= 0 && addr < 0x7FFFFFFF0000L)
        {
            Native.MBI m;
            if (Native.VirtualQueryEx(h, new IntPtr(addr), out m, new IntPtr(msz)) == IntPtr.Zero) break;
            long b = m.BaseAddress.ToInt64(), s = m.RegionSize.ToInt64();
            if (s <= 0) break;
            if (m.State == 0x1000 && m.Type == 0x20000 && (m.Protect & 0xCC) != 0 && (m.Protect & 0x701) == 0)
            {
                for (long off = 0; off < s; off += buf.Length)
                {
                    int len = (int)Math.Min((long)buf.Length, s - off);
                    int pages = (len + 4095) / 4096;
                    Native.WSEX[] info = new Native.WSEX[pages];
                    for (int i = 0; i < pages; i++) info[i].VirtualAddress = new IntPtr(b + off + (long)i * 4096);
                    if (!Native.QueryWorkingSetEx(h, info, pages * 16)) continue;
                    int p = 0;
                    while (p < pages)
                    {
                        if ((info[p].Attributes & 1UL) == 0) { p++; continue; }
                        int q = p;
                        while (q < pages && (info[q].Attributes & 1UL) != 0) q++;
                        int from = p * 4096, n = Math.Min(len, q * 4096) - from;
                        IntPtr got;
                        Native.ReadProcessMemory(h, new IntPtr(b + off + from), buf, new IntPtr(n), out got);
                        for (int i = 0; i + 8 <= got.ToInt64(); i += 8)
                            if (BitConverter.ToInt64(buf, i) == want && ReadGround(b + off + from + i, out t, out c)) ground.Add(b + off + from + i);
                        p = q;
                    }
                }
            }
            addr = b + s;
        }
        return ground;
    }

    public bool WriteGround(float value, out string error)
    {
        List<long> found = Ground();
        if (found.Count == 0) { error = GroundSupported() ? "the ground record was not found" : "this sim version is not the one the ground was found in"; return false; }
        if (found.Count > 8) { error = "too many ground records found, not writing"; return false; }
        foreach (long a in found)
        {
            float t, c;
            IntPtr written;
            if (!ReadGround(a, out t, out c)) { error = "a ground record changed"; return false; }
            if (!Native.WriteProcessMemory(h, new IntPtr(a + OffCurrent), BitConverter.GetBytes(value), new IntPtr(4), out written) || written.ToInt64() != 4) { error = "write failed, Windows error " + Marshal.GetLastWin32Error(); return false; }
        }
        error = null;
        return true;
    }

    public Setting FindOne(string name, out string error)
    {
        List<Setting> found = new List<Setting>();
        foreach (long at in Search(Encoding.ASCII.GetBytes(name + "\0")))
        {
            Setting s = Parse(at);
            if (s != null && s.Name == name) found.Add(s);
        }
        if (found.Count == 1) { error = null; return found[0]; }
        error = name + (found.Count == 0 ? " not found" : " found " + found.Count + " times");
        return null;
    }

    static bool Finite(float f) { return !float.IsNaN(f) && !float.IsInfinity(f); }

    // The two ground settings must look exactly as expected before anything is written to them.
    public static string Check(Setting s)
    {
        if (!(s.Min == 0f && s.Max == 1f && Math.Abs(s.Step - 0.0001f) < 1e-7f)) return s.Name + ": unexpected limits";
        if (!Finite(s.Value) || s.Value < -0.0101f || s.Value > 1.001f) return s.Name + ": unexpected value";
        if (!Finite(s.Copy) || s.Copy < -0.0101f || s.Copy > 1.001f) return s.Name + ": unexpected second value";
        if (!Finite(s.Default) || s.Default < 0f || s.Default > 1f) return s.Name + ": unexpected default";
        return null;
    }

    static int Bits(float f) { return BitConverter.ToInt32(BitConverter.GetBytes(f), 0); }

    // Writes both stored copies of the number (+0x328 and +0x32C). The default (+0x330) is left alone.
    public bool Write(Setting s, float v, out string error)
    {
        Setting now = Parse(s.At);
        if (now == null || now.Name != s.Name || Check(now) != null) { error = "the setting is no longer where it was"; return false; }
        return Store(s, v, out error);
    }

    // Research only: any other decimal-number setting, inside the sim's own limits for it.
    public bool Poke(Setting s, float v, long decimalType, out string error)
    {
        Setting now = Parse(s.At);
        if (now == null || now.Name != s.Name || now.TypeOff != decimalType) { error = "not a decimal-number setting"; return false; }
        if (v < now.Min || v > now.Max) { error = "outside the sim's own limits"; return false; }
        return Store(s, v, out error);
    }

    bool Store(Setting s, float v, out string error)
    {
        byte[] bytes = new byte[8];
        Array.Copy(BitConverter.GetBytes(v), 0, bytes, 0, 4);
        Array.Copy(BitConverter.GetBytes(v), 0, bytes, 4, 4);
        IntPtr written;
        if (!Native.WriteProcessMemory(h, new IntPtr(s.At + OffValue), bytes, new IntPtr(8), out written) || written.ToInt64() != 8)
        {
            error = "write failed, Windows error " + Marshal.GetLastWin32Error();
            return false;
        }
        Setting after = Parse(s.At);
        if (after == null || Bits(after.Value) != Bits(v) || Bits(after.Copy) != Bits(v)) { error = "the value did not stick"; return false; }
        error = null;
        return true;
    }
}

internal static class Program
{
    const string WetName = "GAME/Weather/WetSpeed";
    const string DryName = "GAME/Weather/DrySpeed";

    static Sim sim;
    static Setting wet, dry;
    static bool changed;

    static string Num(float f)
    {
        if (float.IsNaN(f) || float.IsInfinity(f)) return "null";
        return f.ToString("R", CultureInfo.InvariantCulture);
    }

    static string Quote(string s) { return "\"" + s.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\""; }

    static string Json(Setting s)
    {
        return "{\"name\":" + Quote(s.Name) + ",\"offset\":" + Quote("0x" + (s.At - sim.Base).ToString("X")) +
               ",\"type\":" + Quote("0x" + s.TypeOff.ToString("X")) + ",\"value\":" + Num(s.Value) + ",\"copy\":" + Num(s.Copy) +
               ",\"default\":" + Num(s.Default) + ",\"min\":" + Num(s.Min) + ",\"max\":" + Num(s.Max) + ",\"step\":" + Num(s.Step) + "}";
    }

    static void Say(string json) { Console.WriteLine(json); Console.Out.Flush(); }

    static int Fail(string message, int code) { Say("{\"ok\":false,\"error\":" + Quote(message) + "}"); return code; }

    static string State()
    {
        wet = sim.Parse(wet.At) ?? wet;
        dry = sim.Parse(dry.At) ?? dry;
        string g = "null";
        float t, c;
        System.Collections.Generic.List<long> found = sim.Ground();
        if (found.Count > 0 && sim.ReadGround(found[0], out t, out c)) g = "{\"records\":" + found.Count + ",\"target\":" + Num(t) + ",\"current\":" + Num(c) + "}";
        return "{\"ok\":true,\"wet\":" + Json(wet) + ",\"dry\":" + Json(dry) + ",\"ground\":" + g + "}";
    }

    static bool TryGround(string text, out float v)
    {
        return float.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out v) && v >= 0f && v <= 20f;
    }

    static bool Locate(out string error)
    {
        wet = sim.FindOne(WetName, out error);
        if (wet == null) return false;
        dry = sim.FindOne(DryName, out error);
        if (dry == null) return false;
        error = Sim.Check(wet) ?? Sim.Check(dry);
        if (error == null && wet.TypeOff != dry.TypeOff) error = "the two settings are not the same kind of record";
        return error == null;
    }

    static bool TryValue(string which, string text, out float v, out string error)
    {
        v = 0f; error = null;
        if (which != "wet" && which != "dry") { error = "say wet or dry"; return false; }
        if (!float.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out v) || float.IsNaN(v)) { error = "not a number: " + text; return false; }
        float low = which == "dry" ? -0.01f : 0f;
        if (v < low || v > 1f) { error = which + " must be between " + Num(low) + " and 1"; return false; }
        return true;
    }

    static void Restore()
    {
        if (!changed || sim == null || sim.Proc.HasExited) return;
        string e;
        sim.Write(wet, wet.Default, out e);
        sim.Write(dry, dry.Default, out e);
        changed = false;
    }

    static int Main(string[] args)
    {
        string proc = "FlightSimulator2024";
        if (args.Length == 0) { Console.WriteLine("groundctl status | list PREFIX | set wet|dry V | pulse wet|dry V SECS | serve"); return 1; }
        string cmd = args[0].ToLowerInvariant();
        bool needsWrite = cmd == "set" || cmd == "pulse" || cmd == "poke" || cmd == "serve" || cmd == "ground";
        string error; int code;
        sim = Sim.Open(proc, needsWrite, out error, out code);
        if (sim == null) return Fail(error, code);

        if (cmd == "list" && args.Length == 2)
        {
            int count = 0;
            foreach (long at in sim.Search(Encoding.ASCII.GetBytes(args[1])))
            {
                Setting s = sim.Parse(at);
                if (s == null || !s.Name.StartsWith(args[1], StringComparison.Ordinal)) continue;
                string j = Json(s);
                Say(j.Substring(0, j.Length - 1) + ",\"raw\":" + Quote(BitConverter.ToString(s.Raw)) + "}");
                count++;
            }
            Say("{\"ok\":true,\"count\":" + count + "}");
            return 0;
        }

        if (!Locate(out error)) return Fail(error, 4);

        if (cmd == "status") { Say(State()); return 0; }

        if (cmd == "ground" && args.Length == 2)
        {
            float g;
            if (!TryGround(args[1], out g)) return Fail("the ground value must be 0 to 20", 1);
            if (!sim.WriteGround(g, out error)) return Fail(error, 4);
            Say(State());
            return 0;
        }

        float v;
        if (cmd == "set" && args.Length == 3)
        {
            if (!TryValue(args[1], args[2], out v, out error)) return Fail(error, 1);
            Setting s = args[1] == "wet" ? wet : dry;
            if (!sim.Write(s, v, out error)) return Fail(error, 4);
            Say(State());
            return 0;
        }

        if (cmd == "pulse" && args.Length == 4)
        {
            if (!TryValue(args[1], args[2], out v, out error)) return Fail(error, 1);
            double secs;
            if (!double.TryParse(args[3], NumberStyles.Float, CultureInfo.InvariantCulture, out secs) || secs <= 0 || secs > 600) return Fail("seconds must be 0 to 600", 1);
            Setting s = args[1] == "wet" ? wet : dry;
            float before = s.Value;
            bool stop = false;
            Console.CancelKeyPress += delegate(object o, ConsoleCancelEventArgs e) { e.Cancel = true; stop = true; };
            if (!sim.Write(s, v, out error)) return Fail(error, 4);
            Say("{\"ok\":true,\"event\":\"set\",\"to\":" + Num(v) + ",\"was\":" + Num(before) + "}");
            try
            {
                DateTime end = DateTime.UtcNow.AddSeconds(secs);
                while (!stop && DateTime.UtcNow < end && !sim.Proc.HasExited) Thread.Sleep(100);
            }
            finally
            {
                if (!sim.Proc.HasExited && !sim.Write(s, before, out error)) Say("{\"ok\":false,\"error\":" + Quote("could not put it back: " + error) + "}");
            }
            if (sim.Proc.HasExited) return Fail("the sim closed", 2);
            Say(State());
            return 0;
        }

        if (cmd == "poke" && args.Length == 4)
        {
            // research: change any decimal setting of the sim for a few seconds, then put it back
            Setting other = sim.FindOne(args[1], out error);
            if (other == null) return Fail(error, 4);
            float to;
            double secs;
            if (!float.TryParse(args[2], NumberStyles.Float, CultureInfo.InvariantCulture, out to) || float.IsNaN(to)) return Fail("not a number", 1);
            if (!double.TryParse(args[3], NumberStyles.Float, CultureInfo.InvariantCulture, out secs) || secs <= 0 || secs > 600) return Fail("seconds must be 0 to 600", 1);
            float before = other.Value;
            bool stop = false;
            Console.CancelKeyPress += delegate(object o, ConsoleCancelEventArgs e) { e.Cancel = true; stop = true; };
            if (!sim.Poke(other, to, wet.TypeOff, out error)) return Fail(error, 4);
            Say("{\"ok\":true,\"event\":\"set\",\"name\":" + Quote(other.Name) + ",\"to\":" + Num(to) + ",\"was\":" + Num(before) + "}");
            try
            {
                DateTime end = DateTime.UtcNow.AddSeconds(secs);
                while (!stop && DateTime.UtcNow < end && !sim.Proc.HasExited) Thread.Sleep(100);
            }
            finally
            {
                if (!sim.Proc.HasExited && !sim.Poke(other, before, wet.TypeOff, out error)) Say("{\"ok\":false,\"error\":" + Quote("could not put it back: " + error) + "}");
            }
            Setting after = sim.Parse(other.At);
            Say("{\"ok\":true,\"setting\":" + (after == null ? "null" : Json(after)) + "}");
            return 0;
        }

        if (cmd == "serve")
        {
            Console.CancelKeyPress += delegate(object o, ConsoleCancelEventArgs e) { Restore(); Environment.Exit(0); };
            Say(State());
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                // some programs put a byte-order mark in front of the first line they send (it arrives as odd
                // characters in this console's code page), so anything before the first letter is dropped
                int start = 0;
                while (start < line.Length && !(line[start] >= 'a' && line[start] <= 'z')) start++;
                string[] p = line.Substring(start).Trim().Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
                if (p.Length == 0) continue;
                if (sim.Proc.HasExited) return Fail("the sim closed", 2);
                if (p[0] == "quit") break;
                if (p[0] == "get") { Say(State()); continue; }
                if (p[0] == "reset") { changed = true; Restore(); Say(State()); continue; }
                if (p[0] == "ground" && p.Length == 2)
                {
                    float g;
                    if (!TryGround(p[1], out g)) { Fail("the ground value must be 0 to 20", 1); continue; }
                    if (!sim.WriteGround(g, out error)) { Fail(error, 4); continue; }
                    Say(State());
                    continue;
                }
                if (p[0] == "set" && p.Length == 3)
                {
                    if (!TryValue(p[1], p[2], out v, out error)) { Fail(error, 1); continue; }
                    Setting s = p[1] == "wet" ? wet : dry;
                    if (!sim.Write(s, v, out error)) { Fail(error, 4); continue; }
                    changed = true;
                    Say(State());
                    continue;
                }
                Fail("unknown command", 1);
            }
            Restore();
            Say("{\"ok\":true,\"event\":\"bye\"}");
            return 0;
        }

        return Fail("unknown command", 1);
    }
}
