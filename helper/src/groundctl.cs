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
//   groundctl scan [--process NAME]       a plain-text report about the sim (see the scan section below), read only
// Every answer is one line of JSON (scan prints plain text). Exit codes: 0 fine, 1 usage, 2 sim not running, 3 cannot open, 4 check failed.
// The answers of status and serve (and the refusals once the sim is open) also say which sim this is, read-only:
// "supported" (the sim's code is the one the ground was found in) and "build" (where its program is, its version, its
// file size, its size in memory, its time stamp, and the bytes at the one spot the ground is found by).
//
// How a setting looks in memory (sim 1.9.24.0, found 2026-11-26): a fixed record in the program's data,
// -0x10 pointer to the record type, +0x000 name, +0x108 group ("GAME"), +0x328 value, +0x32C copy,
// +0x330 default, +0x334 lowest, +0x338 highest, +0x33C step.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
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
    internal readonly long size;
    internal readonly IntPtr h;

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

    internal bool Read(long addr, byte[] buf, int len)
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
    internal const long GroundTable = 0x837EDF8;
    internal const long GroundCodeAt = 0x3A03617;
    internal static readonly byte[] GroundCode = { 0xF3, 0x0F, 0x10, 0x8E, 0xF8, 0x01, 0x00, 0x00, 0xF3, 0x41, 0x0F, 0x10, 0x96, 0xFC, 0x01, 0x00, 0x00, 0x0F, 0x2F, 0xCA, 0x76, 0x0A };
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

    // ---------- which sim this is ----------
    // Said with every answer, so that a sim whose ground cannot be found can be told from a flight that is not loaded yet,
    // and so that a bug report can say which program it was. It only reads: the program's file, its header, and the bytes
    // at the one spot the ground is found by.
    string facts;

    static string OrNull(string s) { return s == null ? "null" : Program.Quote(s); }

    // Where the program is, its version, its sizes and its time stamp. They do not change while the sim runs: looked up once.
    string Facts()
    {
        string path = null, version = null, stamp = null;
        long fileBytes = -1;
        try { path = Proc.MainModule.FileName; } catch (Exception) { }
        if (path != null)
        {
            try { version = FileVersionInfo.GetVersionInfo(path).FileVersion; } catch (Exception) { }
            try { fileBytes = new FileInfo(path).Length; } catch (Exception) { }
        }
        byte[] d = new byte[4];
        if (Read(Base + 0x3C, d, 4))
        {
            int pe = BitConverter.ToInt32(d, 0);
            byte[] head = new byte[12];
            if (pe > 0 && pe < 0x1000 && Read(Base + pe, head, 12) && head[0] == (byte)'P' && head[1] == (byte)'E') stamp = "0x" + BitConverter.ToUInt32(head, 8).ToString("X8");
        }
        return "\"path\":" + OrNull(path) + ",\"version\":" + OrNull(version) +
               ",\"fileBytes\":" + (fileBytes < 0 ? "null" : fileBytes.ToString(CultureInfo.InvariantCulture)) +
               ",\"imageBytes\":" + size.ToString(CultureInfo.InvariantCulture) + ",\"stamp\":" + OrNull(stamp);
    }

    // The program as a JSON object, with whether its code is the one the ground was found in (the same check as
    // GroundSupported) and the bytes now at the checked spot: they tell a near miss from a program that is quite different.
    public string Describe(out bool supported)
    {
        if (facts == null) facts = Facts();
        supported = GroundSupported();
        byte[] b = new byte[GroundCode.Length];
        string spot = Read(Base + GroundCodeAt, b, b.Length) ? Program.Quote(BitConverter.ToString(b)) : "null";
        return "{" + facts + ",\"codeAtKnownSpot\":" + spot + "}";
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

// ---------- scan: a read-only look at a sim ----------
// "groundctl scan" is for a sim version Evaporate does not know yet (another store's copy, or an update). It opens the sim
// for reading only and prints a plain-text report: which program this is, where the code is that moves the ground (the
// same bytes Evaporate looks for, and looser look-alikes), and which tables the ground records could belong to. One such
// report is enough to add that version. It changes nothing, writes no file, and leaves out where the program is kept and
// who the user is. It looks only at memory that is already in RAM, at low priority, so that it does not slow the sim much.
internal sealed class Hit
{
    public long Rva;                           // where the update code starts, as an offset into the program
    public bool Exact, Compare, Jump, InCode;
    public string Bytes;
}

internal sealed class Cand
{
    public long Value;                         // what such records start with: an address in the program (a table)
    public int Total;                          // how many places in the sim's memory hold that address
    public int Plain;                          // of those, how many have two sensible ground numbers where Evaporate looks
    public readonly long[] Sample = new long[3];
    public int Samples;
    public float Target, Current;              // the two numbers in the first sample
    public int Slot = -1;                      // the entry of the table that points nearest before an update code (-1: none)
    public long Before;                        // by how many bytes
    public long LinkedTo;                      // before which update code (offset into the program)
    public bool Linked { get { return Slot >= 0 && Before <= 0x4000; } }   // near enough to be the start of the function that holds it
}

internal sealed class Scanner
{
    const int Chunk = 4 << 20;                 // bytes of the sim's memory looked at in one go
    const int Window = 0x200;                  // the ground numbers sit this close behind the start of a record
    const int Slots = 128;                     // entries of a table that are checked against the update code
    const int MaxHits = 50;
    const int MaxCandidates = 200000;
    static readonly CultureInfo Inv = CultureInfo.InvariantCulture;

    readonly Sim sim;
    readonly long baseAddr, size;
    byte[] kind;                               // for each 4 KB page of the program: 0 cannot be read, 1 data, 2 code
    readonly List<Hit> hits = new List<Hit>();
    readonly List<Cand> cands = new List<Cand>();
    long codeScanned, codeSkipped;             // bytes of the program looked at, and left alone because they are not in memory
    long memScanned, memAreas, pointers, places;
    bool cut;
    long knownKey;                             // the table Evaporate knows, as an address in this sim
    int knownTotal, knownSamples;              // how many places hold it (whatever numbers they have), and where the first few are
    readonly long[] knownSample = new long[3];

    public Scanner(Sim s) { sim = s; baseAddr = s.Base; size = s.size; }

    static void Add(StringBuilder s, string text) { s.Append(text).Append("\r\n"); }
    static void Note(string text) { Console.Error.WriteLine(text); }
    static string At(long rva) { return "program+0x" + rva.ToString("X"); }
    static string Num(float f) { return f.ToString("0.###", Inv); }
    static string Hex(byte[] b, int at, int n) { return BitConverter.ToString(b, at, n).Replace('-', ' '); }
    static string Size(long bytes) { return bytes >= (4L << 20) ? (bytes >> 20).ToString("N0", Inv) + " MB" : (bytes >> 10).ToString("N0", Inv) + " KB"; }
    static bool Sensible(float f) { return !float.IsNaN(f) && !float.IsInfinity(f) && f >= 0f && (f == 0f || (f >= 0.001f && f <= 100f)); }

    static string Edition(string path)
    {
        if (path == null) return "unknown";
        string p = path.ToLowerInvariant();
        if (p.Contains("\\steamapps\\")) return "Steam";
        if (p.Contains("\\windowsapps\\") || p.Contains("microsoft.limitless") || p.Contains("\\xboxgames\\")) return "Microsoft Store or Xbox app";
        return "other (not Steam, not the Microsoft Store)";
    }

    static string Flags(uint f)
    {
        List<string> l = new List<string>();
        if ((f & 0x20000000u) != 0) l.Add("runs");
        if ((f & 0x40000000u) != 0) l.Add("read");
        if ((f & 0x80000000u) != 0) l.Add("write");
        return string.Join(", ", l.ToArray());
    }

    // The program: version, edition, sizes, time stamp, the parts it is made of, and the bytes at the one spot Evaporate checks.
    void Facts(StringBuilder s, bool known)
    {
        string path = null, version = null, product = null;
        long fileBytes = -1;
        try { path = sim.Proc.MainModule.FileName; } catch (Exception) { }
        if (path != null)
        {
            try { FileVersionInfo v = FileVersionInfo.GetVersionInfo(path); version = v.FileVersion; product = v.ProductVersion; } catch (Exception) { }
            try { fileBytes = new FileInfo(path).Length; } catch (Exception) { }
        }
        Add(s, "  Program version: " + (version ?? "unknown") + (product != null && product != version ? "  (product version " + product + ")" : ""));
        Add(s, "  Edition: " + Edition(path));
        Add(s, "  Program file size: " + (fileBytes < 0 ? "unknown" : fileBytes.ToString("N0", Inv) + " bytes"));
        Add(s, "  Size in memory: " + size.ToString("N0", Inv) + " bytes");
        byte[] h = new byte[0x1000];
        if (sim.Read(baseAddr, h, h.Length))
        {
            int pe = BitConverter.ToInt32(h, 0x3C);
            if (pe > 0 && pe + 0x108 < h.Length && h[pe] == (byte)'P' && h[pe + 1] == (byte)'E')
            {
                int sections = BitConverter.ToUInt16(h, pe + 6);
                uint stamp = BitConverter.ToUInt32(h, pe + 8);
                int optional = BitConverter.ToUInt16(h, pe + 20);
                uint entry = BitConverter.ToUInt32(h, pe + 24 + 16);
                Add(s, "  Built (the time stamp in the program): 0x" + stamp.ToString("X8") + " = " + new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddSeconds(stamp).ToString("yyyy-MM-dd HH:mm:ss", Inv) + " UTC");
                Add(s, "  Starts at: " + At(entry));
                int table = pe + 24 + optional;
                Add(s, "  Parts of the program: " + sections);
                for (int i = 0; i < sections && i < 24 && table + (i + 1) * 40 <= h.Length; i++)
                {
                    int at = table + i * 40;
                    StringBuilder name = new StringBuilder();
                    for (int k = 0; k < 8 && h[at + k] != 0; k++) name.Append(h[at + k] >= 32 && h[at + k] < 127 ? (char)h[at + k] : '?');
                    Add(s, "    " + name.ToString().PadRight(8) + " " + At(BitConverter.ToUInt32(h, at + 12)).PadRight(20) + " 0x" + BitConverter.ToUInt32(h, at + 8).ToString("X") + " bytes  " + Flags(BitConverter.ToUInt32(h, at + 36)));
                }
            }
        }
        byte[] k2 = new byte[Sim.GroundCode.Length];
        string there = sim.Read(baseAddr + Sim.GroundCodeAt, k2, k2.Length) ? Hex(k2, 0, k2.Length) : "could not be read";
        Add(s, "  Bytes at the spot Evaporate knows (" + At(Sim.GroundCodeAt) + "): " + there);
        Add(s, known ? "  Known program: YES, those are the bytes Evaporate expects." : "  Known program: NO, those are not the bytes Evaporate expects.");
    }

    // For each page of the program: can it be read, and does it hold code or data.
    void MapProgram()
    {
        kind = new byte[(int)((size + 4095) >> 12)];
        long addr = baseAddr, end = baseAddr + size;
        int msz = Marshal.SizeOf(typeof(Native.MBI));
        while (addr < end)
        {
            Native.MBI m;
            if (Native.VirtualQueryEx(sim.h, new IntPtr(addr), out m, new IntPtr(msz)) == IntPtr.Zero) break;
            long b = m.BaseAddress.ToInt64(), s = m.RegionSize.ToInt64();
            if (s <= 0) break;
            byte k = 0;
            if (m.State == 0x1000 && m.Protect != 0 && (m.Protect & 0x101) == 0) k = (m.Protect & 0xF0) != 0 ? (byte)2 : (byte)1;
            for (long p = Math.Max(b, baseAddr); p < Math.Min(b + s, end); p += 4096) kind[(int)((p - baseAddr) >> 12)] = k;
            addr = b + s;
        }
    }

    // Which of the pages from addr on are in the sim's RAM now (null when that cannot be asked). Pages that are not are left alone:
    // reading them would pull them in, which is the one thing a look at a running sim should not do.
    bool[] Resident(long addr, int pages)
    {
        if (pages <= 0) return new bool[0];
        Native.WSEX[] info = new Native.WSEX[pages];
        for (int i = 0; i < pages; i++) info[i].VirtualAddress = new IntPtr(addr + (long)i * 4096);
        if (!Native.QueryWorkingSetEx(sim.h, info, pages * 16)) return null;
        bool[] r = new bool[pages];
        for (int i = 0; i < pages; i++) r[i] = (info[i].Attributes & 1UL) != 0;
        return r;
    }

    // "movss xmm, [register + number]" starting at b[i]: F3, maybe a REX byte, 0F 10, a ModRM byte of the plain
    // "register + 32-bit number" kind, then the number. Gives its length, or 0 when it is something else.
    static int Load(byte[] b, int i, int n, out int number)
    {
        number = 0;
        if (i < 0 || i + 8 > n || b[i] != 0xF3) return 0;
        int p = i + 1;
        if ((b[p] & 0xF0) == 0x40) p++;
        if (p + 7 > n || b[p] != 0x0F || b[p + 1] != 0x10) return 0;
        int m = b[p + 2];
        if ((m & 0xC0) != 0x80 || (m & 7) == 4) return 0;
        number = BitConverter.ToInt32(b, p + 3);
        return p + 7 - i;
    }

    // Close to Evaporate's bytes: the two loads of the ground's two numbers (+0x1F8 and +0x1FC, in either order and with any
    // registers) a few bytes apart, and then, if it is there, a compare and a conditional jump.
    static bool LooseAt(byte[] b, int i, int n, out bool compare, out bool jump)
    {
        compare = false; jump = false;
        int d1, d2;
        int l1 = Load(b, i, n, out d1);
        if (l1 == 0 || (d1 != Sim.OffTarget && d1 != Sim.OffCurrent)) return false;
        int other = d1 == Sim.OffTarget ? Sim.OffCurrent : Sim.OffTarget;
        int second = -1, l2 = 0;
        for (int k = 0; k <= 6; k++)
        {
            l2 = Load(b, i + l1 + k, n, out d2);
            if (l2 != 0 && d2 == other) { second = i + l1 + k; break; }
        }
        if (second < 0) return false;
        int after = second + l2;
        for (int k = 0; k <= 4 && after + k + 3 <= n; k++)
        {
            if (b[after + k] == 0x0F && (b[after + k + 1] == 0x2F || b[after + k + 1] == 0x2E))
            {
                compare = true;
                int q = after + k + 3;
                if (q + 1 < n) jump = (b[q] >= 0x70 && b[q] <= 0x7F) || (b[q] == 0x0F && (b[q + 1] & 0xF0) == 0x80);
                break;
            }
        }
        return true;
    }

    // Looks for the update code in b[0..len) (b has avail good bytes, a few more than len, for a match that runs over the end).
    void Look(byte[] b, int len, int avail, long at, byte k)
    {
        byte[] sig = Sim.GroundCode;
        for (int i = 0; i < len; i++)
        {
            if (b[i] != 0xF3) continue;
            bool exact = i + sig.Length <= avail;
            for (int j = 0; exact && j < sig.Length; j++) if (b[i + j] != sig[j]) exact = false;
            bool compare, jump;
            bool loose = LooseAt(b, i, avail, out compare, out jump);
            if (!exact && !loose) continue;
            if (hits.Count >= MaxHits) return;
            Hit h = new Hit();
            h.Rva = at + i - baseAddr; h.Exact = exact; h.Compare = compare; h.Jump = jump; h.InCode = k == 2;
            h.Bytes = Hex(b, i, Math.Min(32, avail - i));
            hits.Add(h);
        }
    }

    void FindCode()
    {
        const int Per = 256;                                  // pages (1 MB) at a time
        byte[] buf = new byte[Per * 4096 + 64];
        long total = kind.Length;
        long p = 0;
        while (p < total)
        {
            if (kind[p] == 0) { p++; continue; }
            byte k = kind[p];
            int run = 1;
            while (run < Per && p + run < total && kind[p + run] == k) run++;
            bool more = p + run < total && kind[p + run] != 0;
            bool[] res = Resident(baseAddr + (p << 12), more ? run + 1 : run);
            if (res == null) { codeSkipped += (long)run * 4096; p += run; continue; }
            int q = 0;
            while (q < run)
            {
                if (!res[q]) { codeSkipped += 4096; q++; continue; }
                int r = q;
                while (r < run && res[r]) r++;
                int len = (r - q) * 4096;
                int read = len + (r == run && more && res[run] ? 64 : 0);
                long at = baseAddr + ((p + q) << 12);
                if (sim.Read(at, buf, read)) { Look(buf, len, read, at, k); codeScanned += len; }
                else codeSkipped += len;
                q = r;
            }
            p += run;
        }
    }

    // Every place in the sim's own working memory that holds an address of the program and has two sensible numbers where
    // a ground record has them, grouped by that address. A record begins with the address of its table, so the one that
    // belongs to the ground shows up as an address with a few records, all sensible.
    void FindRecords()
    {
        Dictionary<long, int> total = new Dictionary<long, int>();
        Dictionary<long, Cand> plain = new Dictionary<long, Cand>();
        byte[] buf = new byte[Chunk + Window + 4096];
        ulong lo = (ulong)baseAddr, hi = (ulong)(baseAddr + size);
        knownKey = baseAddr + Sim.GroundTable;
        int msz = Marshal.SizeOf(typeof(Native.MBI));
        long addr = 0, nextNote = 1L << 30;
        while (addr >= 0 && addr < 0x7FFFFFFF0000L)
        {
            Native.MBI m;
            if (Native.VirtualQueryEx(sim.h, new IntPtr(addr), out m, new IntPtr(msz)) == IntPtr.Zero) break;
            long b = m.BaseAddress.ToInt64(), s = m.RegionSize.ToInt64();
            if (s <= 0) break;
            // the sim's own writable memory: private (what the ground is kept in on the Steam copy) or shared (in case another copy keeps it there)
            if (m.State == 0x1000 && (m.Type == 0x20000 || m.Type == 0x40000) && (m.Protect & 0xCC) != 0 && (m.Protect & 0x701) == 0)
            {
                memAreas++;
                for (long off = 0; off < s; off += Chunk)
                {
                    int len = (int)Math.Min((long)Chunk, s - off);                       // the part this piece answers for
                    int tail = (int)Math.Min((long)Window, s - off - len);               // and a little of what follows it
                    int pages = (len + tail + 4095) / 4096;
                    bool[] res = Resident(b + off, pages);
                    if (res == null) continue;
                    int q = 0;
                    while (q < pages)
                    {
                        if (!res[q]) { q++; continue; }
                        int r = q;
                        while (r < pages && res[r]) r++;
                        int from = q * 4096, to = Math.Min(r * 4096, len + tail);
                        IntPtr got;
                        if (to > from) Native.ReadProcessMemory(sim.h, new IntPtr(b + off + from), buf, new IntPtr(to - from), out got); else got = IntPtr.Zero;
                        int n = (int)got.ToInt64();
                        memScanned += Math.Max(0, Math.Min(len, from + n) - from);
                        for (int i = 0; from + i < len && i + 8 <= n; i += 8)
                        {
                            ulong v = BitConverter.ToUInt64(buf, i);
                            if (v < lo || v >= hi || (v & 7) != 0) continue;
                            if (kind[(int)((long)(v - lo) >> 12)] == 0) continue;
                            pointers++;
                            long key = (long)v;
                            int t;
                            total.TryGetValue(key, out t);
                            total[key] = t + 1;
                            if (key == knownKey)
                            {
                                knownTotal = t + 1;
                                if (knownSamples < knownSample.Length) knownSample[knownSamples++] = b + off + from + i;
                            }
                            if (i + Sim.OffTarget + 8 > n) continue;
                            float target = BitConverter.ToSingle(buf, i + Sim.OffTarget), current = BitConverter.ToSingle(buf, i + Sim.OffCurrent);
                            if (!Sensible(target) || !Sensible(current) || (target == 0f && current == 0f)) continue;
                            Cand c;
                            if (!plain.TryGetValue(key, out c))
                            {
                                if (plain.Count >= MaxCandidates) { cut = true; continue; }
                                c = new Cand();
                                c.Value = key;
                                plain[key] = c;
                            }
                            if (c.Samples < c.Sample.Length)
                            {
                                if (c.Samples == 0) { c.Target = target; c.Current = current; }
                                c.Sample[c.Samples++] = b + off + from + i;
                            }
                            c.Plain++;
                            places++;
                        }
                        q = r;
                    }
                    Thread.Sleep(1);                                                     // a short rest after every piece
                    if (memScanned >= nextNote) { Note("  ... " + (memScanned >> 30) + " GB looked at"); nextNote += 1L << 30; }
                }
            }
            addr = b + s;
        }
        foreach (Cand c in plain.Values)
        {
            int t;
            total.TryGetValue(c.Value, out t);
            c.Total = t;
            cands.Add(c);
        }
        foreach (Cand c in cands) Link(c);
        cands.Sort(CompareCands);
    }

    // Finds the entry of the table (read as a list of entries) that points nearest before an update code, as the start of the
    // function holding it would. When that is close (Linked), the table can be found from the code, in any build.
    void Link(Cand c)
    {
        if (hits.Count == 0) return;
        byte[] b = new byte[Slots * 8];
        if (!sim.Read(c.Value, b, b.Length)) return;
        for (int s = 0; s < Slots; s++)
        {
            long target = BitConverter.ToInt64(b, s * 8);
            foreach (Hit h in hits)
            {
                long before = baseAddr + h.Rva - target;
                if (before < 0) continue;
                if (c.Slot < 0 || before < c.Before) { c.Slot = s; c.Before = before; c.LinkedTo = h.Rva; }
            }
        }
    }

    // Linked to the update code first (the nearest first), then by how clean the records are: all sensible, and few.
    static int CompareCands(Cand a, Cand b)
    {
        bool la = a.Linked, lb = b.Linked;
        if (la != lb) return la ? -1 : 1;
        int d;
        if (la) d = a.Before.CompareTo(b.Before);
        else
        {
            d = (b.Plain / (double)Math.Max(1, b.Total)).CompareTo(a.Plain / (double)Math.Max(1, a.Total));
            if (d == 0) d = a.Plain.CompareTo(b.Plain);
        }
        return d != 0 ? d : a.Value.CompareTo(b.Value);
    }

    string Row(Cand c)
    {
        string link = c.Linked ? "entry " + c.Slot + " of the table points " + c.Before + " bytes before the update code at " + At(c.LinkedTo) : "no entry points near the update code";
        return "    " + At(c.Value - baseAddr).PadRight(20) + " records " + c.Plain + " of " + c.Total + "; the first has target " + Num(c.Target) + ", current " + Num(c.Current) + "; " + link;
    }

    // The bytes around the first two records of a table, again from the sim: they show what else sits beside the two ground numbers.
    void Dump(StringBuilder s, long table, long[] sample, int samples)
    {
        Add(s, "  The numbers around records of " + At(table - baseAddr) + " (the ground's two numbers are at +0x1F8 and +0x1FC):");
        for (int i = 0; i < samples && i < 2; i++)
        {
            byte[] b = new byte[0x100];
            if (!sim.Read(sample[i] + 0x1A0, b, b.Length)) { Add(s, "    record " + (i + 1) + ": could not be read again"); continue; }
            Add(s, "    record " + (i + 1) + ", hex bytes from +0x1A0, 16 to a line:");
            for (int row = 0; row < 16; row++) Add(s, "      +0x" + (0x1A0 + row * 16).ToString("X3") + "  " + Hex(b, row * 16, 16));
            Add(s, "    record " + (i + 1) + ", four bytes at a time from +0x1E8 (hex, as a fraction, as a whole number):");
            for (int off = 0x1E8; off <= 0x20C; off += 4)
            {
                int raw = BitConverter.ToInt32(b, off - 0x1A0);
                float f = BitConverter.ToSingle(b, off - 0x1A0);
                bool odd = float.IsNaN(f) || float.IsInfinity(f) || (f != 0f && (Math.Abs(f) < 1e-6f || Math.Abs(f) > 1e9f));
                Add(s, "      +0x" + off.ToString("X3") + "  " + ((uint)raw).ToString("X8") + "  " + (odd ? "-" : f.ToString("0.######", Inv)).PadLeft(12) + "  " + raw.ToString(Inv).PadLeft(11));
            }
        }
    }

    void CodeReport(StringBuilder s)
    {
        Add(s, "  Looked at " + Size(codeScanned) + " of the program in memory" + (codeSkipped > 0 ? " (" + Size(codeSkipped) + " was not in memory and was left alone)" : "") + ".");
        int exact = 0, close = 0;
        foreach (Hit h in hits) { if (h.Exact) exact++; else close++; }
        Add(s, "  Exact matches (the 22 bytes Evaporate knows): " + exact);
        foreach (Hit h in hits) if (h.Exact) Add(s, "    " + At(h.Rva).PadRight(20) + (h.InCode ? " in code  " : " in data  ") + h.Bytes);
        Add(s, "  Close matches (the same two loads, with other registers or in the other order): " + close);
        foreach (Hit h in hits) if (!h.Exact) Add(s, "    " + At(h.Rva).PadRight(20) + (h.InCode ? " in code  " : " in data  ") + "compare " + (h.Compare ? "yes" : "no") + ", jump " + (h.Jump ? "yes" : "no") + "  " + h.Bytes);
        if (hits.Count >= MaxHits) Add(s, "  (only the first " + MaxHits + " are kept)");
    }

    void GroundReport(StringBuilder s)
    {
        Add(s, "  Looked at " + Size(memScanned) + " of the sim's working memory, in " + memAreas.ToString("N0", Inv) + " areas. " + pointers.ToString("N0", Inv) + " places in it hold an address of the program; " + places.ToString("N0", Inv) + " of them have two sensible numbers at +0x1F8 and +0x1FC.");
        int linked = 0;
        foreach (Cand c in cands) if (c.Linked) linked++;
        Add(s, "  Tables those records could belong to: " + cands.Count.ToString("N0", Inv) + (cut ? " or more" : "") + ", of which " + linked + " have an entry pointing just before the update code (within 16 KB).");
        int n = 0;
        foreach (Cand c in cands) { if (!c.Linked || n >= 12) continue; if (n++ == 0) Add(s, "  Linked to the update code (the nearest first):"); Add(s, Row(c)); }
        n = 0;
        foreach (Cand c in cands) { if (c.Linked || n >= 12) continue; if (n++ == 0) Add(s, "  Not linked (the cleanest first):"); Add(s, Row(c)); }
        if (cands.Count == 0) Add(s, "    (none: no ground record was in memory, or this sim keeps it differently)");
        Cand known = null;
        foreach (Cand c in cands) if (c.Value == knownKey) known = c;
        string line = "  The table Evaporate knows (" + At(Sim.GroundTable) + "): ";
        if (knownTotal == 0) line += "no place in the sim's memory holds its address.";
        else
        {
            line += knownTotal + " places hold its address; " + (known == null ? "none" : known.Plain.ToString(Inv)) + " of them have two sensible numbers (not both zero) where the ground's are";
            if (known == null) line += ".";
            else if (known.Linked) line += ", and the table is linked to the update code.";
            else line += ", and the table is not linked to the update code" + (known.Slot >= 0 ? " (its nearest entry before the update code is entry " + known.Slot + ", " + known.Before + " bytes before " + At(known.LinkedTo) + ")." : ".");
        }
        Add(s, line);
        // the records of the known table when there are any (even with both numbers zero), else those of the best table
        if (knownTotal > 0) Dump(s, knownKey, knownSample, knownSamples);
        else if (cands.Count > 0) Dump(s, cands[0].Value, cands[0].Sample, cands[0].Samples);
    }

    public string Run()
    {
        DateTime started = DateTime.UtcNow;
        try { Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.BelowNormal; } catch (Exception) { }
        bool known = sim.GroundSupported();
        StringBuilder simPart = new StringBuilder(), codePart = new StringBuilder(), groundPart = new StringBuilder();
        Note("Looking at the sim's program...");
        try { Facts(simPart, known); MapProgram(); } catch (Exception e) { Add(simPart, "  The scan of the program stopped early: " + e.Message); }
        Note("Looking for the sim's update code...");
        try { FindCode(); } catch (Exception e) { Add(codePart, "  The search stopped early: " + e.Message); }
        CodeReport(codePart);
        Note("Looking through the sim's memory for the ground records. This takes the longest, about a minute...");
        try { FindRecords(); } catch (Exception e) { Add(groundPart, "  The search stopped early: " + e.Message); }
        GroundReport(groundPart);

        string result;
        if (known) result = "This is the sim Evaporate was made for: its update code is exactly where Evaporate expects it.";
        else if (hits.Count == 0) result = "Evaporate's update code was not found in this sim. Send this whole file to the author.";
        else if (cands.Count > 0 && cands[0].Linked) result = "The update code was found, and a ground table was found from it. Send this whole file to the author: it should be enough to add support for this sim.";
        else result = "The update code was found, but no ground table could be matched to it. Send this whole file to the author.";

        StringBuilder o = new StringBuilder();
        Add(o, "Evaporate sim scan, " + started.ToString("yyyy-MM-dd HH:mm", Inv) + " UTC");
        Add(o, "It only looks: it opened the sim for reading, so nothing in the sim was changed, and nothing is sent anywhere.");
        Add(o, "It does not contain where the sim is installed, your Windows user name or your e-mail address.");
        Add(o, "");
        Add(o, "RESULT");
        Add(o, "  " + result);
        Add(o, "");
        Add(o, "THE SIM");
        o.Append(simPart);
        Add(o, "");
        Add(o, "THE UPDATE CODE (what Evaporate looks for)");
        o.Append(codePart);
        Add(o, "");
        Add(o, "THE GROUND RECORDS");
        o.Append(groundPart);
        Add(o, "");
        Add(o, "Took " + ((int)(DateTime.UtcNow - started).TotalSeconds) + " seconds.");
        return o.ToString();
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

    internal static string Quote(string s) { return "\"" + s.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\""; }

    static string Json(Setting s)
    {
        return "{\"name\":" + Quote(s.Name) + ",\"offset\":" + Quote("0x" + (s.At - sim.Base).ToString("X")) +
               ",\"type\":" + Quote("0x" + s.TypeOff.ToString("X")) + ",\"value\":" + Num(s.Value) + ",\"copy\":" + Num(s.Copy) +
               ",\"default\":" + Num(s.Default) + ",\"min\":" + Num(s.Min) + ",\"max\":" + Num(s.Max) + ",\"step\":" + Num(s.Step) + "}";
    }

    static void Say(string json) { Console.WriteLine(json); Console.Out.Flush(); }

    // "supported" and "build" for the end of an answer: which sim this is (nothing once the sim has closed, or when it cannot be read).
    static string About()
    {
        if (sim == null) return "";
        try
        {
            if (sim.Proc.HasExited) return "";
            bool ok;
            string build = sim.Describe(out ok);
            return ",\"supported\":" + (ok ? "true" : "false") + ",\"build\":" + build;
        }
        catch (Exception) { return ""; }
    }

    static int Fail(string message, int code) { Say("{\"ok\":false,\"error\":" + Quote(message) + About() + "}"); return code; }

    static string State()
    {
        wet = sim.Parse(wet.At) ?? wet;
        dry = sim.Parse(dry.At) ?? dry;
        string g = "null";
        float t, c;
        System.Collections.Generic.List<long> found = sim.Ground();
        if (found.Count > 0 && sim.ReadGround(found[0], out t, out c)) g = "{\"records\":" + found.Count + ",\"target\":" + Num(t) + ",\"current\":" + Num(c) + "}";
        return "{\"ok\":true,\"wet\":" + Json(wet) + ",\"dry\":" + Json(dry) + ",\"ground\":" + g + About() + "}";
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
        if (args.Length == 0) { Console.WriteLine("groundctl status | list PREFIX | set wet|dry V | pulse wet|dry V SECS | serve | scan"); return 1; }
        string cmd = args[0].ToLowerInvariant();
        bool needsWrite = cmd == "set" || cmd == "pulse" || cmd == "poke" || cmd == "serve" || cmd == "ground";

        if (cmd == "scan")
        {
            // a report for people, not JSON; the sim is opened for reading only; --process is for trying it on a stand-in program
            string target = proc;
            for (int i = 1; i + 1 < args.Length; i++) if (args[i].ToLowerInvariant() == "--process") target = args[i + 1];
            string scanError; int scanCode;
            Sim looked = Sim.Open(target, false, out scanError, out scanCode);
            if (looked == null)
            {
                Console.WriteLine(scanCode == 2
                    ? "The sim is not running. Start it, load a flight, wait until you can look around the cockpit, then run this again."
                    : "This program could not look at the sim: " + scanError + ".");
                return scanCode;
            }
            Console.Write(new Scanner(looked).Run());
            return 0;
        }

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
