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
//   groundctl scan                        a plain-text report about the sim (see the scan section below), read only
// Every command also takes --process NAME (default FlightSimulator2024): the name of another program, which is how the tests
// use a stand-in program instead of the sim. Every answer is one line of JSON (scan prints plain text).
// Exit codes: 0 fine, 1 usage, 2 sim not running, 3 cannot open, 4 check failed.
// The answers of status and serve (and the refusals once the sim is open) also say which sim this is, read-only:
// "supported" (true: the ground can be written in this sim; false: it cannot be found; null: its code has been found but
// the ground's record is not in memory yet, or two places fit and the helper will not guess), "found" (true when the ground
// was found by searching this sim's own code, not by the bytes of the one build the helper knows: experimental), "note"
// (what is missing, in words, while "supported" is not true) and "build" (where its program is, its version, its file size,
// its size in memory, its time stamp, and the bytes at the one spot the known build's ground is found by).
//
// A sim that is not the known build (version 1.9.24.0 from Steam) is searched, not guessed: the helper finds the code that
// updates the ground (the one that reads WetSpeed and DrySpeed), looks for the table of virtual functions of the class that
// makes the ground's records (code within 128 KB of the update code points at the table, and at least two of its functions
// are within 64 KB of it), and takes the ground's records as the places that start with that table's address and hold two
// plausible numbers. It writes only when exactly one class fits, and it checks the update code's own bytes before every
// write, so a sim update that moves things makes it stop writing.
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
using System.Text.RegularExpressions;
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

    // Which of the pages from addr on are in the process's RAM now. Pages that are not are left alone: reading them would pull them
    // in, which is the one thing a look at a running sim should not do. Wine and Proton (Linux) cannot answer this question
    // (QueryWorkingSetEx fails there, GitHub issue 10), and then nothing was read at all, so the ground was never found. So: while
    // the question has never worked in this run, every page counts as in RAM. Once it has worked (on Windows it does), a failed
    // question gives null and those pages are left alone, as before.
    static bool ramQuestionWorked;
    public static bool[] InRam(IntPtr h, long addr, int pages)
    {
        if (pages <= 0) return new bool[0];
        WSEX[] info = new WSEX[pages];
        for (int i = 0; i < pages; i++) info[i].VirtualAddress = new IntPtr(addr + (long)i * 4096);
        bool[] r = new bool[pages];
        if (QueryWorkingSetEx(h, info, pages * 16))
        {
            ramQuestionWorked = true;
            for (int i = 0; i < pages; i++) r[i] = (info[i].Attributes & 1UL) != 0;
            return r;
        }
        if (ramQuestionWorked) return null;
        for (int i = 0; i < pages; i++) r[i] = true;
        return r;
    }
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
    internal const int BlockLow = OffValue, BlockHigh = OffStep + 4;   // the part of a setting's record that holds its six numbers (value, copy, default, lowest, highest, step)
    internal const string WetName = "GAME/Weather/WetSpeed", DryName = "GAME/Weather/DrySpeed";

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
        catch (Exception e) { Native.CloseHandle(handle); error = "cannot read the sim's program list: " + e.Message; code = 3; return null; }   // (the handle is given back: 1.2.2)
    }

    internal bool Read(long addr, byte[] buf, int len)
    {
        IntPtr got;
        return Native.ReadProcessMemory(h, new IntPtr(addr), buf, new IntPtr(len), out got) && got.ToInt64() == len;
    }

    // As much of the len bytes from addr as can be read (all of them, or up to the first part that cannot be): how many.
    internal int ReadUpTo(long addr, byte[] buf, int len)
    {
        IntPtr got;
        Native.ReadProcessMemory(h, new IntPtr(addr), buf, new IntPtr(len), out got);
        return (int)got.ToInt64();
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

    // The name the compiler keeps for the ground's class (its type information, ".?AV...@@"), once it has been read in the Steam
    // sim; null until then. A table with another name is not taken for the ground's.
    internal static readonly string GroundClass = null;

    List<long> ground;
    DateTime nextSearch = DateTime.MinValue;

    // ---------- a sim Evaporate was not made for ----------
    // The ground's table and update code are known by address for one build only (Steam 1.9.24.0). For any other copy (the
    // Microsoft Store and Xbox app copies are built differently) the ground is looked for in the sim's own code, as the scan
    // does (see Scanner.Discover): the update code is the code that reads both speed settings, the class's table is the one
    // the code that makes its records takes the address of, and the ground's records are the places in the sim's memory that
    // begin with that table's address and have two sensible numbers where the update code keeps them. It is only trusted
    // when exactly one table fits, the numbers are where Evaporate writes them (+0x1F8 and +0x1FC), and the update code is
    // unchanged; and it is said aloud ("found": true), so that a report can say the ground was found by searching.
    long activeTable = GroundTable;            // what the records begin with (offset into the program): the known table, or the one found
    bool found;                                // activeTable was found by searching, not known
    bool mappedToo;                            // the records were seen in shared (mapped) memory, so that is searched too
    long foundGuardAt;                         // the update code the table was found by, and its bytes now (checked every time)
    byte[] foundGuard;
    Scanner finder;                            // the static look at the program, kept while the records are waited for
    int looks;                                 // static looks tried so far
    DateTime nextLook = DateTime.MinValue;
    bool candidates;                           // tables of the ground's class were found near the update code
    string whyNot;                             // what is missing, in plain words
    const int MaxLooks = 12;                   // a failed static look is tried again (a minute apart), this many times at most

    public bool Found { get { return found; } }
    public string WhyNot { get { return whyNot; } }

    static bool Same(byte[] a, byte[] b)
    {
        if (a.Length != b.Length) return false;
        for (int i = 0; i < a.Length; i++) if (a[i] != b[i]) return false;
        return true;
    }

    // The bytes Evaporate knows are at the one spot in the program.
    bool KnownCode()
    {
        byte[] b = new byte[GroundCode.Length];
        return Read(Base + GroundCodeAt, b, b.Length) && Same(b, GroundCode);
    }

    public bool GroundSupported()
    {
        if (found)
        {
            byte[] g = new byte[foundGuard.Length];
            return Read(Base + foundGuardAt, g, g.Length) && Same(g, foundGuard);
        }
        return KnownCode();
    }

    // true: the ground can be written; null: it is being looked for (the code was found, the records are not in memory yet);
    // false: it cannot be found in this sim.
    public bool? GroundState()
    {
        if (GroundSupported()) return true;
        return candidates && !found ? (bool?)null : false;
    }

    // One step of the search for the ground in a sim Evaporate does not know: the static look at the program (once; tried again
    // a minute later if it found nothing, a few times), then a look through the sim's memory for the records of what it found.
    // Gives true when the ground was found (activeTable and the guard are then set).
    bool LookForGround()
    {
        // at low priority, so that looking through the sim's program and memory does not slow the sim
        ProcessPriorityClass before = ProcessPriorityClass.Normal;
        bool lowered = false;
        try { before = Process.GetCurrentProcess().PriorityClass; Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.BelowNormal; lowered = true; } catch (Exception) { }
        try { return LookOnce(); }
        catch (Exception e) { whyNot = "the search stopped early: " + e.Message; return false; }
        finally { if (lowered) { try { Process.GetCurrentProcess().PriorityClass = before; } catch (Exception) { } } }
    }

    bool LookOnce()
    {
        if (finder == null)
        {
            if (looks >= MaxLooks || DateTime.UtcNow < nextLook) return false;
            looks++;
            nextLook = DateTime.UtcNow.AddSeconds(60);
            Scanner s = new Scanner(this);
            string note;
            candidates = s.Discover(out note);
            if (!candidates) { whyNot = note; return false; }
            finder = s;
        }
        Vt v;
        string why;
        if (!finder.Confirm(out v, out why)) { whyNot = why; return false; }
        byte[] g = new byte[Scanner.GuardLength];
        if (!Read(Base + v.From.Start, g, g.Length)) { whyNot = "the update code could not be read"; return false; }
        activeTable = v.Rva;
        mappedToo = v.Mapped;
        foundGuardAt = v.From.Start;
        foundGuard = g;
        found = true;
        whyNot = null;
        if (ground != null && v.Plain <= v.Records.Count)
        {
            float rt, rc;
            foreach (long rec in v.Records) if (ReadGround(rec, out rt, out rc)) ground.Add(rec);
        }
        return true;
    }

    // ---------- which sim this is ----------
    // Said with every answer, so that a sim whose ground cannot be found can be told from a flight that is not loaded yet,
    // and so that a bug report can say which program it was. It only reads: the program's file, its header, and the bytes
    // at the one spot the ground is found by.
    string facts;

    static string OrNull(string s) { return s == null ? "null" : Program.Quote(s); }

    // A version as four numbers with dots ("1,9,24,0" is written that way by some programs); null for none, or for 0.0.0.0, which
    // a program without a version has.
    internal static string CleanVersion(string v)
    {
        if (v == null) return null;
        string s = v.Replace(',', '.').Replace(" ", "").Trim();
        return s.Length == 0 || s == "0.0.0.0" ? null : s;
    }

    // The sim's version when the file properties have none: the Microsoft Store and Xbox copy often has none there, so the tablet
    // could not say which version it was. Looked for, in this order, and only read: the product version in the file properties,
    // the version block in the program itself (in memory), the AppxManifest.xml or MicrosoftGame.Config beside it or one folder
    // up, and the version in the name of its package folder (Microsoft.Limitless_1.2.3.0_x64__...). Null when none says.
    // (This came from a player's contribution, December 2026.)
    internal string VersionFallback(string path)
    {
        if (path != null)
        {
            try
            {
                string product = CleanVersion(FileVersionInfo.GetVersionInfo(path).ProductVersion);
                if (product != null) return product;
            }
            catch (Exception) { }
        }
        byte[] head = new byte[0x1000];
        if (Read(Base, head, head.Length))
        {
            int pe = BitConverter.ToInt32(head, 0x3C);
            // a 64-bit program's header (0x20B): where its resources are is the third entry of the list that follows the first
            // 112 bytes of the optional header; the version block in them starts with the number 0xFEEF04BD
            if (pe > 0 && pe + 0x108 <= head.Length && head[pe] == (byte)'P' && head[pe + 1] == (byte)'E' && BitConverter.ToUInt16(head, pe + 24) == 0x20B)
            {
                uint rva = BitConverter.ToUInt32(head, pe + 24 + 112 + 16);
                uint len = BitConverter.ToUInt32(head, pe + 24 + 112 + 16 + 4);
                if (rva > 0 && len >= 64 && len <= (16u << 20))
                {
                    byte[] res = new byte[len];
                    int got = ReadUpTo(Base + rva, res, res.Length);
                    for (int i = 0; i + 16 <= got; i += 4)
                    {
                        if (BitConverter.ToUInt32(res, i) != 0xFEEF04BDu) continue;
                        uint ms = BitConverter.ToUInt32(res, i + 8), ls = BitConverter.ToUInt32(res, i + 12);
                        string block = CleanVersion(string.Format(CultureInfo.InvariantCulture, "{0}.{1}.{2}.{3}", ms >> 16, ms & 0xFFFF, ls >> 16, ls & 0xFFFF));
                        if (block != null) return block;
                        break;
                    }
                }
            }
        }
        if (path == null) return null;
        try
        {
            string dir = Path.GetDirectoryName(path);
            DirectoryInfo up = dir == null ? null : Directory.GetParent(dir);
            string[] dirs = dir == null ? new string[0] : up == null ? new[] { dir } : new[] { dir, up.FullName };
            foreach (string d in dirs)
            {
                foreach (string name in new[] { "AppxManifest.xml", "MicrosoftGame.Config" })
                {
                    string file = Path.Combine(d, name);
                    if (!File.Exists(file)) continue;
                    Match m = Regex.Match(File.ReadAllText(file), "<Identity\\b[^>]*\\bVersion\\s*=\\s*\"([0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+)\"", RegexOptions.IgnoreCase);
                    if (m.Success && CleanVersion(m.Groups[1].Value) != null) return m.Groups[1].Value;
                }
            }
        }
        catch (Exception) { }   // the Store's program folder may not let this be read
        Match folder = Regex.Match(path, "Microsoft\\.Limitless_([0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+)_", RegexOptions.IgnoreCase);
        return folder.Success ? CleanVersion(folder.Groups[1].Value) : null;
    }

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
        if (CleanVersion(version) == null) version = VersionFallback(path);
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
    public string Describe(out bool? supported)
    {
        if (facts == null) facts = Facts();
        supported = GroundState();
        byte[] b = new byte[GroundCode.Length];
        string spot = Read(Base + GroundCodeAt, b, b.Length) ? Program.Quote(BitConverter.ToString(b)) : "null";
        // and, for bug files, where the ground's update code and table are in this program (as offsets): the ones the search found,
        // or the known ones in the known build; null while there are none (1.2.2)
        bool known = !found && KnownCode();
        string codeAt = found ? Offset(foundGuardAt) : known ? Offset(GroundCodeAt) : null;
        string tableAt = found || known ? Offset(activeTable) : null;
        return "{" + facts + ",\"codeAtKnownSpot\":" + spot + ",\"codeOffset\":" + OrNull(codeAt) + ",\"tableOffset\":" + OrNull(tableAt) + "}";
    }

    static string Offset(long v) { return "0x" + v.ToString("X", CultureInfo.InvariantCulture); }

    internal static bool Plausible(float f) { return Finite(f) && f >= 0f && f <= 200f; }

    // A record that begins with the given table address (a real address in the sim) and has two plausible numbers where the ground's are.
    internal bool ReadRecord(long at, long table, out float target, out float current)
    {
        target = 0f; current = 0f;
        byte[] b = new byte[8];
        if (!Read(at, b, 8) || BitConverter.ToInt64(b, 0) != table) return false;
        if (!Read(at + OffTarget, b, 8)) return false;
        target = BitConverter.ToSingle(b, 0);
        current = BitConverter.ToSingle(b, 4);
        return Plausible(target) && Plausible(current);
    }

    public bool ReadGround(long at, out float target, out float current)
    {
        return ReadRecord(at, Base + activeTable, out target, out current);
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
        if (!found && !KnownCode()) LookForGround();          // a sim Evaporate was not made for: look for the ground in its own code
        if (!GroundSupported()) return ground;
        if (ground.Count > 0) return ground;                  // LookForGround just swept memory and verified the records
        long want = Base + activeTable;
        byte[] buf = new byte[4 << 20];
        long addr = 0;
        int msz = Marshal.SizeOf(typeof(Native.MBI));
        while (addr >= 0 && addr < 0x7FFFFFFF0000L)
        {
            if (Proc.HasExited) break;
            Native.MBI m;
            if (Native.VirtualQueryEx(h, new IntPtr(addr), out m, new IntPtr(msz)) == IntPtr.Zero) break;
            long b = m.BaseAddress.ToInt64(), s = m.RegionSize.ToInt64();
            if (s <= 0) break;
            if (m.State == 0x1000 && (m.Type == 0x20000 || (mappedToo && m.Type == 0x40000)) && (m.Protect & 0xCC) != 0 && (m.Protect & 0x701) == 0)
            {
                for (long off = 0; off < s; off += buf.Length)
                {
                    int len = (int)Math.Min((long)buf.Length, s - off);
                    int pages = (len + 4095) / 4096;
                    bool[] res = Native.InRam(h, b + off, pages);
                    if (res == null) continue;
                    int p = 0;
                    while (p < pages)
                    {
                        if (!res[p]) { p++; continue; }
                        int q = p;
                        while (q < pages && res[q]) q++;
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
        // only while the sim's update code still looks as it did when the ground was found (every write checks)
        if (!GroundSupported()) { error = "this sim version is not the one the ground was found in"; return false; }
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
// for reading only and prints a plain-text report: which program this is, where the code is that moves the ground, which
// table that code belongs to, and the ground records themselves. The code is found two ways: from the two speed settings it
// reads (the second search, below: it needs no address of Evaporate's), and by the bytes Evaporate looks for (and looser
// look-alikes). One such report is enough to add that version. It changes nothing, writes no file, and leaves out where the
// program is kept and who the user is. It looks only at memory that is already in RAM, at low priority, so that it does not
// slow the sim much.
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

// The second search of the scan (see Scanner): the ground found from the two speed settings, with no address of Evaporate's.
// The sim's own code says where the ground is. The code that moves the ground's wetness reads the two settings
// GAME/Weather/WetSpeed and GAME/Weather/DrySpeed (found by name, as always), so:
//   1. the places in the program's code that read both settings within a few bytes of each other are the update code;
//   2. the two loads before them are the ground's two numbers (their offsets), and the store after them is the current one;
//   3. the program's own list of its functions says where that function starts;
//   4. a table (a run of code addresses) that holds the function's first byte, or the first byte of a function that calls it
//      (a few steps up at most), is the table of the class the ground record is of; the records begin with their table's address;
//   5. the ground records are the places in the sim's memory that begin with that address and have two sensible numbers at those offsets.
// All of it only reads.
internal sealed class Ref
{
    public long Rva;                           // where the 4-byte distance of the read sits, as an offset into the program
    public bool Wet;                           // it reads WetSpeed (else DrySpeed)
    public int Field;                          // which of the setting's six numbers: 0 the value, 1 the copy, 2 the default, 3 the lowest, 4 the highest, 5 the step
}

internal sealed class Site
{
    public long Wet, Dry;                      // where the reads of the two settings sit (offsets into the program)
    public long First;                         // the earlier of the two
    public long Start = -1;                    // the first of the two loads of the ground's numbers, just before the reads (-1: none found)
    public int OffA, OffB;                     // the two numbers' offsets, in the order they are loaded
    public bool Compare, Jump;                 // a compare and a conditional jump follow the loads
    public int OffCurrent;                     // the one of the two that the function stores back (0: none, or both)
    public long Store = -1;                    // where that store is
    public long Part = -1, PartEnd = -1;       // the piece of code (from the function list) that holds the reads
    public long Func = -1;                     // the first byte of the function that piece belongs to
    public int Hops;                           // pieces between them (a function the compiler cut in pieces)
    public bool HasOffsets { get { return Start >= 0; } }
}

// A table (a run of code addresses) and what is known about the records that begin with its address.
internal class Counted
{
    public long Rva;                           // where the run of code addresses starts: what the records of the class begin with
    public int Length;                         // how many code addresses it has (counted up to a limit)
    public Site From;                          // the update code it was reached from (it says where the ground's numbers are)
    public int Total, Plain;                   // places in the sim's memory that begin with the table's address; of those, with two plausible numbers
    public readonly long[] Sample = new long[3];
    public readonly List<long> Records = new List<long>();
    public int Samples;
    public float NumA, NumB;                   // the two numbers of the first plausible record
    public bool Mapped;                        // that record is in shared (mapped) memory, not in the sim's own private memory
}

internal sealed class Table : Counted
{
    public int Entry;                          // which entry holds the function
    public int Level;                          // 0: holds the update function; 1: a function that calls it; 2: one that calls that one ...
    public long Func;                          // the function whose first byte the entry holds (offset into the program)
}

// The third search of the scan (see Scanner.FindClassTables): a table of the update function's own class, found from the code that
// makes the class's records, which sits near the update function.
internal sealed class Vt : Counted
{
    public int Near;                           // entries within Scanner.NearEntry bytes of the update function
    public long Closest;                       // how far the closest entry is from the update function
    public long Lea;                           // where the code takes the table's address (offset into the program): the place nearest the update function
    public bool Stores;                        // some such code puts the address at the start of an object
    public string Class;                       // the class name the compiler keeps with the table (null: none)
}

internal sealed class Lea
{
    public long At;                            // the nearest place to the update function that takes the address (address in the sim)
    public bool Stores;
}

// One "lea reg,[rip+distance]" looked at near the update function (offsets into the program), and what became of its address.
internal sealed class LeaSeen
{
    public long At, Target, Dist;              // Dist: how far the place is from the update function
    public byte Kind;                          // the page the address points at: 0 cannot be read, 1 data, 2 runs (255: outside the program)
    public int Verdict;                        // see Scanner.VerdictText
}

// The program's own list of its functions (the exception directory, ".pdata"): sorted entries of 12 bytes, each the first byte and
// the end of a piece of code and where its unwind data is, all as offsets into the program. It says which function a place in the
// code is in. A function the compiler cut in pieces has entries for the other pieces, whose unwind data chain them to the main one.
internal sealed class Functions
{
    readonly Sim sim;
    readonly long baseAddr;
    readonly long table;                       // where the list is (offset into the program)
    public readonly long Count;

    public Functions(Sim s)
    {
        sim = s; baseAddr = s.Base;
        byte[] h = new byte[0x400];
        if (!s.Read(baseAddr, h, h.Length)) return;
        int pe = BitConverter.ToInt32(h, 0x3C);
        if (pe <= 0 || pe + 24 + 112 + 32 > h.Length || h[pe] != (byte)'P' || h[pe + 1] != (byte)'E' || BitConverter.ToUInt16(h, pe + 24) != 0x20B) return;
        long at = BitConverter.ToUInt32(h, pe + 24 + 112 + 24), bytes = BitConverter.ToUInt32(h, pe + 24 + 112 + 28);
        if (at <= 0 || bytes < 12 || at + bytes > s.size) return;
        table = at;
        Count = bytes / 12;
    }

    public bool Ready { get { return Count > 0; } }

    // One entry as it stands at an offset into the program (the list, or the entry that chain info holds).
    bool Raw(long rva, out long begin, out long end, out long unwind)
    {
        byte[] e = new byte[12];
        begin = end = unwind = 0;
        if (rva <= 0 || !sim.Read(baseAddr + rva, e, 12)) return false;
        begin = BitConverter.ToUInt32(e, 0); end = BitConverter.ToUInt32(e, 4); unwind = BitConverter.ToUInt32(e, 8);
        return true;
    }

    // Where the entry of the main part is, when this piece is chained to it (-1: it is not).
    long Chained(long unwind)
    {
        if ((unwind & 1) != 0) return unwind & ~1L;                          // the "unwind data" is another entry
        byte[] u = new byte[4];
        if (unwind <= 0 || !sim.Read(baseAddr + unwind, u, 4)) return -1;
        if (((u[0] >> 3) & 4) == 0) return -1;                               // the chain flag is not set
        return unwind + 4 + ((u[2] + 1) & ~1) * 2;                           // chain info follows the unwind codes
    }

    // The function that holds the place at rva: the piece's first byte and end, and the first byte of the whole function.
    public bool Find(long rva, out long begin, out long end, out long primary, out int hops)
    {
        begin = end = primary = -1; hops = 0;
        if (Count == 0) return false;
        long lo = 0, hi = Count - 1, at = -1, b, e, u;
        while (lo <= hi)
        {
            long mid = lo + (hi - lo) / 2;
            if (!Raw(table + mid * 12, out b, out e, out u)) return false;
            if (b <= rva) { at = mid; lo = mid + 1; } else hi = mid - 1;
        }
        if (at < 0 || !Raw(table + at * 12, out b, out e, out u) || rva >= e) return false;
        begin = b; end = e; primary = b;
        while (hops < 8)
        {
            long parent = Chained(u);
            long pb, pe, pu;
            if (parent < 0 || !Raw(parent, out pb, out pe, out pu)) break;
            primary = pb; u = pu; hops++;
        }
        return true;
    }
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

    // the second search: the ground found from the two speed settings
    const int MaxRefs = 400;                   // reads of the two settings that are kept
    const int MaxSites = 8;                    // update codes that are followed
    const int PairGap = 64;                    // the two settings are read within this many bytes of each other
    const int MaxRun = 1024;                   // entries of a table that are counted
    const int MaxLevel = 3;                    // steps up from the update function (to a function that calls it) that are tried
    const int MaxFrontier = 24;                // functions followed at each step
    const int MaxTables = 48;
    const int MaxCalls = 2000;                 // places that call the functions followed at one step
    Setting wetSet, drySet;
    string settingsNote;                       // why a setting was not found
    long wetLo, wetHi, dryLo, dryHi;           // where the six numbers of each setting are (addresses)
    readonly List<Ref> refs = new List<Ref>();
    bool refsCut;
    readonly List<Site> sites = new List<Site>();
    readonly List<Table> tables = new List<Table>();
    readonly Dictionary<long, Site> origin = new Dictionary<long, Site>();      // function -> the update code it was reached from
    readonly Dictionary<long, long> callee = new Dictionary<long, long>();      // function -> the function it calls, one step down
    Functions funcs;
    string followNote;                         // why the second search could not go on
    long instScanned, instAreas;               // what the sweeps for records looked at
    int sweeps;
    long sweepBytes, sweepAreas;

    // the third search: the class's own table, from the code that makes its records
    const int Reach = 0x20000;                 // that code is looked for this far each side of the update function
    internal const int NearEntry = 0x10000;    // a table entry this close to the update function is one of the class's own functions
    const int MinEntries = 3;                  // a table of a class's functions has at least this many entries
    const int MinNear = 2;                     // and at least this many of them close to the update function
    const int MaxVts = 24;
    const int MaxSamples = 40000;              // "lea" places kept to show the nearest ones in the report
    const int MaxRecords = 8;                 // the ground has a few records, not hundreds: a class with more is not it
    internal const int GuardLength = 22;       // bytes of the update code that are kept, to see that it does not change
    readonly List<Vt> vts = new List<Vt>();
    string vtNote;                             // why no class table was found
    string pickNote;                           // why the table that Pick chose is the ground's
    bool vtIncomplete;                        // part of the code around the update function was not in RAM, so it was not looked at
    long vtLeas, vtRuns, vtScanned, vtSkipped; // places that take the address of some data; of those, tables; the code looked at and left alone
    long vtSeen, vtOutside, vtUnreadable, vtOdd, vtOnData, vtOnCode;   // the "lea" places looked at, and where their addresses point (ClassReport)
    long vtBeforeCode, vtShort, vtFar;         // of the different addresses left: a code address just before, too few entries, too few close to the update function
    readonly List<LeaSeen> vtSamples = new List<LeaSeen>();            // every such place, to show the ones nearest the update function
    sealed class Part { public string Name; public long Start, End; public uint Flags; }
    List<Part> parts;                          // the parts of the program, from its header (null: the header could not be read)
    bool partsRun;                             // the header names at least one part that runs
    long lastSkipped;                          // bytes the last pass over the program left alone (not in RAM)
    long areaType;                             // what kind of memory the area the sweep is in is (0x20000 private, 0x40000 mapped)
    internal static bool Quiet;                // no progress lines (the mod's own helper runs this too)

    public Scanner(Sim s) { sim = s; baseAddr = s.Base; size = s.size; }

    static void Add(StringBuilder s, string text) { s.Append(text).Append("\r\n"); }
    static void Note(string text) { if (!Quiet) Console.Error.WriteLine(text); }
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
        // the Microsoft Store and Xbox copy often has no version in its file properties: then it is read as the mod reads it (1.2.2)
        string elsewhere = Sim.CleanVersion(version) == null ? sim.VersionFallback(path) : null;
        if (elsewhere != null) Add(s, "  Program version: " + elsewhere + "  (not in the file properties: from the program's version block, its manifest or its package folder)");
        else Add(s, "  Program version: " + (version ?? "unknown") + (product != null && product != version ? "  (product version " + product + ")" : ""));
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
        try { ReadParts(); } catch (Exception) { parts = null; partsRun = false; }
    }

    // The parts of the program (name, where, what they are for), as its header says. A sim whose data pages run now would otherwise
    // have every pointer to its data counted as a code address: CodeAddress also asks the header.
    void ReadParts()
    {
        parts = null; partsRun = false;
        byte[] h = new byte[0x1000];
        if (!sim.Read(baseAddr, h, h.Length)) return;
        int pe = BitConverter.ToInt32(h, 0x3C);
        if (pe <= 0 || pe + 0x108 >= h.Length || h[pe] != (byte)'P' || h[pe + 1] != (byte)'E') return;
        int sections = BitConverter.ToUInt16(h, pe + 6), optional = BitConverter.ToUInt16(h, pe + 20);
        int table = pe + 24 + optional;
        List<Part> found = new List<Part>();
        for (int i = 0; i < sections && i < 96 && table + (i + 1) * 40 <= h.Length; i++)
        {
            int at = table + i * 40;
            StringBuilder name = new StringBuilder();
            for (int k = 0; k < 8 && h[at + k] != 0; k++) name.Append(h[at + k] >= 32 && h[at + k] < 127 ? (char)h[at + k] : '?');
            Part p = new Part();
            p.Name = name.ToString();
            p.Start = BitConverter.ToUInt32(h, at + 12);
            p.End = p.Start + Math.Max((long)BitConverter.ToUInt32(h, at + 8), (long)BitConverter.ToUInt32(h, at + 16));
            p.Flags = BitConverter.ToUInt32(h, at + 36);
            if ((p.Flags & 0x20000000u) != 0) partsRun = true;
            found.Add(p);
        }
        parts = found;
    }

    Part PartAt(long rva)
    {
        if (parts == null) return null;
        foreach (Part p in parts) if (rva >= p.Start && rva < p.End) return p;
        return null;
    }

    // Which of the pages from addr on are in the sim's RAM now (null when that cannot be asked): see Native.InRam.
    bool[] Resident(long addr, int pages)
    {
        return Native.InRam(sim.h, addr, pages);
    }

    // "movss xmm, [register + number]" (op 0x10, a load) or "movss [register + number], xmm" (op 0x11, a store) starting at b[i]:
    // F3, maybe a REX byte, 0F and op, a ModRM byte of the plain "register + 32-bit number" kind, then the number.
    // Gives its length, or 0 when it is something else.
    static int Movss(byte[] b, int i, int n, byte op, out int number)
    {
        number = 0;
        if (i < 0 || i + 8 > n || b[i] != 0xF3) return 0;
        int p = i + 1;
        if ((b[p] & 0xF0) == 0x40) p++;
        if (p + 7 > n || b[p] != 0x0F || b[p + 1] != op) return 0;
        int m = b[p + 2];
        if ((m & 0xC0) != 0x80 || (m & 7) == 4) return 0;
        number = BitConverter.ToInt32(b, p + 3);
        return p + 7 - i;
    }

    static int Load(byte[] b, int i, int n, out int number) { return Movss(b, i, n, 0x10, out number); }

    // After two loads (the next byte is b[after]): a compare (comiss or ucomiss) within a few bytes, and then a conditional jump.
    static void CompareAfter(byte[] b, int after, int n, out bool compare, out bool jump)
    {
        compare = false; jump = false;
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
        CompareAfter(b, second + l2, n, out compare, out jump);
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

    delegate void ProgramVisitor(byte[] buf, int len, int avail, long at, byte k);

    // Gives the visitor the pages of the program that can be read and are in RAM now, in runs of up to 1 MB of one kind
    // (1 data, 2 code; kinds says which are wanted): buf holds avail good bytes from address at, the first len of them are the
    // run's, and the rest (up to 64 bytes) is what follows it, for something that runs over the end. Pages that are not in RAM
    // are left alone. With count set, what was looked at and what was left alone is added up for the report.
    void ProgramPass(int kinds, bool count, ProgramVisitor visit) { ProgramPass(kinds, count, visit, 0, kind.Length); }

    void Skip(long bytes, bool count)
    {
        lastSkipped += bytes;
        if (count) codeSkipped += bytes;
    }

    // The same for the pages firstPage up to (not including) endPage only. What was left alone is added up in lastSkipped.
    void ProgramPass(int kinds, bool count, ProgramVisitor visit, long firstPage, long endPage)
    {
        const int Per = 256;                                  // pages (1 MB) at a time
        byte[] buf = new byte[Per * 4096 + 64];
        long total = Math.Min(endPage, kind.Length);
        long p = Math.Max(0, firstPage);
        lastSkipped = 0;
        while (p < total)
        {
            if (kind[p] == 0 || (kind[p] & kinds) == 0) { p++; continue; }
            byte k = kind[p];
            int run = 1;
            while (run < Per && p + run < total && kind[p + run] == k) run++;
            bool more = p + run < kind.Length && kind[p + run] != 0;
            bool[] res = Resident(baseAddr + (p << 12), more ? run + 1 : run);
            if (res == null) { Skip((long)run * 4096, count); p += run; continue; }
            int q = 0;
            while (q < run)
            {
                if (!res[q]) { Skip(4096, count); q++; continue; }
                int r = q;
                while (r < run && res[r]) r++;
                int len = (r - q) * 4096;
                int read = len + (r == run && more && res[run] ? 64 : 0);
                long at = baseAddr + ((p + q) << 12);
                if (sim.Read(at, buf, read)) { visit(buf, len, read, at, k); if (count) codeScanned += len; }
                else Skip(len, count);
                q = r;
            }
            p += run;
        }
    }

    void FindCode()
    {
        ProgramPass(3, true, delegate(byte[] b, int len, int avail, long at, byte k)
        {
            Look(b, len, avail, at, k);
            if (k == 2) LookRefs(b, len, avail, at);
        });
    }

    // ---------- the second search: the ground found from the two speed settings ----------
    bool IsCode(long v) { return v >= baseAddr && v < baseAddr + size && kind[(int)((v - baseAddr) >> 12)] == 2; }

    // A code address for the third search: in a page that runs now and, when the header names parts that run, in one of those parts.
    bool CodeAddress(long v)
    {
        if (!IsCode(v)) return false;
        if (!partsRun) return true;
        Part p = PartAt(v - baseAddr);
        return p != null && (p.Flags & 0x20000000u) != 0;
    }

    // The two speed settings, found by name as Evaporate finds them. Where their six numbers are is what the code is looked for by.
    void FindSettings()
    {
        string e1, e2;
        wetSet = sim.FindOne(Sim.WetName, out e1);
        drySet = sim.FindOne(Sim.DryName, out e2);
        if (wetSet != null) { wetLo = wetSet.At + Sim.BlockLow; wetHi = wetSet.At + Sim.BlockHigh; }
        if (drySet != null) { dryLo = drySet.At + Sim.BlockLow; dryHi = drySet.At + Sim.BlockHigh; }
        settingsNote = null;
        if (wetSet == null) settingsNote = e1;
        if (drySet == null) settingsNote = settingsNote == null ? e2 : settingsNote + "; " + e2;
    }

    // The second byte of an SSE instruction (0F xx) that reads a number from memory and has nothing after the memory operand: a
    // move, a compare, a sum, a product and so on. An instruction with a number after its distance (the sim's start-up code writes
    // constants into the settings like that) would have the distance end 1 or 4 bytes before the instruction does.
    static bool ReadsMemory(byte op)
    {
        return op == 0x10 || op == 0x14 || op == 0x15 || op == 0x28 || op == 0x2A || op == 0x2E || op == 0x2F || (op >= 0x51 && op <= 0x5F) || op == 0x6E;
    }

    // Reads of the two settings in b[0..len): a "[rip + distance]" operand of such an instruction (its ModRM byte, just before the
    // distance, says "rip + distance") whose distance leads to one of the six numbers of a setting. Only called for the program's code.
    void LookRefs(byte[] b, int len, int avail, long at)
    {
        if (wetSet == null || drySet == null) return;
        for (int i = 0; i < len && i + 4 <= avail; i++)
        {
            long t = at + i + 4 + (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24));
            bool wet = t >= wetLo && t < wetHi;
            if (!wet && !(t >= dryLo && t < dryHi)) continue;
            long field = t - (wet ? wetLo : dryLo);
            if ((field & 3) != 0 || (i > 0 && (b[i - 1] & 0xC7) != 0x05) || (i >= 3 && !(b[i - 3] == 0x0F && ReadsMemory(b[i - 2])))) continue;
            if (refs.Count >= MaxRefs) { refsCut = true; return; }
            Ref r = new Ref();
            r.Rva = at + i - baseAddr; r.Wet = wet; r.Field = (int)(field >> 2);
            refs.Add(r);
        }
    }

    // The update code: a read of WetSpeed and a read of DrySpeed within PairGap bytes of each other.
    void MakeSites()
    {
        refs.Sort(delegate(Ref a, Ref b) { return a.Rva.CompareTo(b.Rva); });
        foreach (Ref w in refs)
        {
            if (!w.Wet || w.Field > 1) continue;
            foreach (Ref d in refs)
            {
                if (d.Wet || d.Field > 1 || Math.Abs(d.Rva - w.Rva) > PairGap || sites.Count >= MaxSites) continue;
                long first = Math.Min(w.Rva, d.Rva);
                bool have = false;
                foreach (Site t in sites) if (t.First == first) have = true;
                if (have) continue;
                Site s = new Site();
                s.Wet = w.Rva; s.Dry = d.Rva; s.First = first;
                sites.Add(s);
            }
        }
        sites.Sort(delegate(Site a, Site b) { return a.First.CompareTo(b.First); });
    }

    // For one update code: the function that holds it (from the program's own list), the two loads of the ground's numbers just
    // before it, a compare and a jump after them if there are any, and which of the two numbers the function stores back.
    void Around(Site s)
    {
        long fb, fe, fp; int hops;
        if (funcs != null && funcs.Ready && funcs.Find(s.First, out fb, out fe, out fp, out hops)) { s.Part = fb; s.PartEnd = fe; s.Func = fp; s.Hops = hops; }
        const int Back = 0x80;
        byte[] before = new byte[Back];
        long from = baseAddr + s.First - Back;
        if (from < baseAddr || !sim.Read(from, before, Back)) return;
        List<int> at = new List<int>(), len = new List<int>(), num = new List<int>();
        for (int i = 0; i < Back - 4; i++)
        {
            int n;
            int l = Movss(before, i, Back, 0x10, out n);
            if (l == 0 || i + l > Back - 4 || n < 0x20 || n > 0x4000) continue;
            at.Add(i); len.Add(l); num.Add(n);
        }
        int x0 = -1, y0 = -1;
        for (int x = 0; x < at.Count; x++)
            for (int y = x + 1; y < at.Count; y++)
            {
                int gap = at[y] - (at[x] + len[x]);
                if (gap < 0 || gap > 16 || Math.Abs(num[x] - num[y]) != 4) continue;
                if (y0 < 0 || at[y] > at[y0]) { x0 = x; y0 = y; }
            }
        if (x0 < 0) return;
        s.Start = from - baseAddr + at[x0];
        s.OffA = num[x0]; s.OffB = num[y0];
        CompareAfter(before, at[y0] + len[y0], Back, out s.Compare, out s.Jump);
        long end = s.PartEnd > s.First ? s.PartEnd : s.First + 0x240;
        int after = (int)Math.Min(0x400L, end - s.First);
        byte[] a = new byte[Math.Max(after, 0)];
        if (after < 8 || !sim.Read(baseAddr + s.First, a, after)) return;
        for (int i = 0; i + 8 <= after; i++)
        {
            int n;
            if (Movss(a, i, after, 0x11, out n) == 0 || (n != s.OffA && n != s.OffB)) continue;
            if (s.OffCurrent == 0) { s.OffCurrent = n; s.Store = s.First + i; }
            else if (s.OffCurrent != n) s.OffCurrent = -1;
        }
        if (s.OffCurrent < 0) s.OffCurrent = 0;                    // both are stored: which one is current is not known
    }

    // The 8-byte places in the program's data that hold the first byte of one of the given functions (addresses).
    List<long> SlotsHolding(HashSet<long> wanted)
    {
        List<long> found = new List<long>();
        long low = long.MaxValue, high = long.MinValue;
        foreach (long w in wanted) { if (w < low) low = w; if (w > high) high = w; }
        ProgramPass(1, false, delegate(byte[] b, int len, int avail, long at, byte k)
        {
            for (int i = 0; i < len && i + 8 <= avail; i += 8)
            {
                long v = BitConverter.ToInt64(b, i);
                if (v >= low && v <= high && found.Count < 64 && wanted.Contains(v)) found.Add(at + i);
            }
        });
        return found;
    }

    // The run of code addresses (the table of a class's functions) that the 8-byte place at slot is in.
    Table TableAround(long slot)
    {
        byte[] q = new byte[8];
        long start = slot;
        int back = 0;
        while (back < MaxRun && start - 8 >= baseAddr && sim.Read(start - 8, q, 8) && IsCode(BitConverter.ToInt64(q, 0))) { start -= 8; back++; }
        int length = back + 1;
        long next = slot + 8;
        while (length < MaxRun && sim.Read(next, q, 8) && IsCode(BitConverter.ToInt64(q, 0))) { next += 8; length++; }
        Table t = new Table();
        t.Rva = start - baseAddr; t.Entry = back; t.Length = length;
        return t;
    }

    // The tables that hold the first byte of one of the functions (offsets into the program), new ones only.
    List<Table> TablesHolding(List<long> functions, int level)
    {
        HashSet<long> wanted = new HashSet<long>();
        foreach (long f in functions) wanted.Add(baseAddr + f);
        List<Table> fresh = new List<Table>();
        byte[] q = new byte[8];
        foreach (long slot in SlotsHolding(wanted))
        {
            if (tables.Count >= MaxTables || !sim.Read(slot, q, 8)) continue;
            long func = BitConverter.ToInt64(q, 0) - baseAddr;
            Site from;
            if (!origin.TryGetValue(func, out from)) continue;
            Table t = TableAround(slot);
            bool have = false;
            foreach (Table u in tables) if (u.Rva == t.Rva) have = true;
            if (have) continue;
            t.Level = level; t.Func = func; t.From = from;
            tables.Add(t);
            fresh.Add(t);
        }
        return fresh;
    }

    // Places in the program's code that call, jump to, or take the address of one of the given functions (addresses): pairs of
    // (the function, offset into the program; the place, offset into the program).
    List<KeyValuePair<long, long>> ReferencesTo(HashSet<long> targets)
    {
        List<KeyValuePair<long, long>> found = new List<KeyValuePair<long, long>>();
        ProgramPass(2, false, delegate(byte[] b, int len, int avail, long at, byte k)
        {
            for (int i = 0; i < len; i++)
            {
                long t;
                if ((b[i] == 0xE8 || b[i] == 0xE9) && i + 5 <= avail) t = at + i + 5 + BitConverter.ToInt32(b, i + 1);                                       // call, jmp
                else if ((b[i] == 0x48 || b[i] == 0x4C) && i + 7 <= avail && b[i + 1] == 0x8D && (b[i + 2] & 0xC7) == 0x05) t = at + i + 7 + BitConverter.ToInt32(b, i + 3);   // lea reg,[rip+distance]
                else continue;
                if (found.Count < MaxCalls && targets.Contains(t)) found.Add(new KeyValuePair<long, long>(t - baseAddr, at + i - baseAddr));
            }
        });
        return found;
    }

    // One step up: the functions that call (or jump to, or take the address of) one of the given functions, new ones only.
    List<long> CallersOf(List<long> functions, HashSet<long> seen)
    {
        HashSet<long> targets = new HashSet<long>();
        foreach (long f in functions) targets.Add(baseAddr + f);
        List<long> next = new List<long>();
        foreach (KeyValuePair<long, long> c in ReferencesTo(targets))
        {
            long fb, fe, fp; int hops;
            if (next.Count >= MaxFrontier || !funcs.Find(c.Value, out fb, out fe, out fp, out hops) || seen.Contains(fp)) continue;
            seen.Add(fp);
            origin[fp] = origin[c.Key];
            callee[fp] = c.Key;
            next.Add(fp);
        }
        return next;
    }

    // How many places in the sim's memory begin with the address of each of these tables, and how many of those have two sensible
    // numbers where the update code keeps the ground's (zero is sensible: a dry ground has both at zero).
    void CountRecords(IEnumerable<Counted> these)
    {
        Dictionary<long, Counted> by = new Dictionary<long, Counted>();
        int window = Window;
        long lowest = long.MaxValue, highest = long.MinValue;
        foreach (Counted t in these)
        {
            long key = baseAddr + t.Rva;
            by[key] = t;
            if (key < lowest) lowest = key;
            if (key > highest) highest = key;
            window = Math.Max(window, Math.Max(t.From.OffA, t.From.OffB) + 8);
        }
        window = (window + 7) & ~7;
        Sweep(window, delegate(byte[] buf, int n, int limit, long at)
        {
            for (int i = 0; i < limit && i + 8 <= n; i += 8)
            {
                long v = BitConverter.ToInt64(buf, i);
                if (v < lowest || v > highest) continue;
                Counted t;
                if (!by.TryGetValue(v, out t)) continue;
                t.Total++;
                int ia = i + t.From.OffA, ib = i + t.From.OffB;
                if (ia + 4 > n || ib + 4 > n) continue;
                float fa = BitConverter.ToSingle(buf, ia), fb = BitConverter.ToSingle(buf, ib);
                if (!Sim.Plausible(fa) || !Sim.Plausible(fb)) continue;
                if (t.Samples == 0) { t.NumA = fa; t.NumB = fb; t.Mapped = areaType == 0x40000; }
                if (t.Samples < t.Sample.Length) t.Sample[t.Samples++] = at + i;
                if (t.Records.Count < 16) t.Records.Add(at + i);
                t.Plain++;
            }
        });
        instScanned += sweepBytes; instAreas += sweepAreas; sweeps++;
    }

    // From the update functions up: the tables that hold one; if none of them has ground records, the tables that hold a function
    // that calls one, and so on, up to MaxLevel steps.
    void Climb()
    {
        List<long> frontier = new List<long>();
        foreach (Site s in sites)
        {
            if (s.Func < 0 || !s.HasOffsets || origin.ContainsKey(s.Func)) continue;
            origin[s.Func] = s;
            frontier.Add(s.Func);
        }
        HashSet<long> seen = new HashSet<long>(frontier);
        for (int level = 0; level <= MaxLevel && frontier.Count > 0; level++)
        {
            Note("  step " + level + ": " + frontier.Count + " function(s)...");
            List<Table> fresh = TablesHolding(frontier, level);
            if (fresh.Count > 0)
            {
                CountRecords(fresh);
                foreach (Table t in fresh) if (t.Plain > 0) return;
            }
            if (level == MaxLevel) break;
            frontier = CallersOf(frontier, seen);
        }
    }

    // The update code, from the two speed settings, up to its function and the two loads of the ground's numbers before it.
    // False (with followNote saying why) when that does not lead anywhere.
    bool PrepareSites()
    {
        if (wetSet == null || drySet == null) { followNote = "the two speed settings were not both found"; return false; }
        MakeSites();
        if (sites.Count == 0) { followNote = "no place in the program's code reads both speed settings close together"; return false; }
        funcs = new Functions(sim);
        // two reads that sit in two different functions are not one update code (neighbouring functions can be a few bytes apart)
        if (funcs.Ready) sites.RemoveAll(delegate(Site t)
        {
            long b1, e1, p1, b2, e2, p2; int h1, h2;
            return funcs.Find(t.Wet, out b1, out e1, out p1, out h1) && funcs.Find(t.Dry, out b2, out e2, out p2, out h2) && p1 != p2;
        });
        if (sites.Count == 0) { followNote = "the reads of the two speed settings that were close together were in different functions"; return false; }
        foreach (Site s in sites) Around(s);
        if (!funcs.Ready) { followNote = "the program's list of its functions could not be read"; return false; }
        bool any = false;
        foreach (Site s in sites) if (s.HasOffsets && s.Func >= 0) any = true;
        if (!any) { followNote = "the update code was found, but not the two loads of the ground's numbers before it, or not its function"; return false; }
        return true;
    }

    // The whole second search.
    void Follow()
    {
        if (PrepareSites()) Climb();
    }

    Table Best()
    {
        Table best = null;
        foreach (Table t in tables)
            if (t.Plain > 0 && (best == null || t.Level < best.Level || (t.Level == best.Level && t.Plain > best.Plain))) best = t;
        return best;
    }

    // ---------- the third search: the class's own table, from the code that makes its records ----------
    // The second search looks for a table that holds the update function. In the Steam sim none does: the update function is not
    // one of the class's virtual functions. But the ground's records begin with the address of the class's table of virtual
    // functions, and the code that makes a record takes that address ("lea reg,[rip+distance]") and stores it at the start of the
    // object. That code, and the class's own functions, sit near the update function, which is a member of the same class. So:
    //   1. every place within Reach of the update function that takes the address of some data is looked at;
    //   2. a candidate is a run of at least MinEntries code addresses starting there, with the word before it not a code address
    //      (the compiler keeps a pointer to the class's type information there), and at least MinNear of its entries close to the
    //      update function;
    //   3. the ground's records are the places in the sim's memory that begin with a candidate's address and have two plausible
    //      numbers where the update code keeps the ground's (a dry ground has both at zero);
    //   4. the ground's table is the one candidate that is clearly the closest to the update function (see Lead; it must have a few
    //      such records: a class with hundreds is not the ground), and when none is clearly the closest, the only candidate that has
    //      such records. In the Steam sim four classes near the update function have one plausible record each, so the records alone
    //      cannot tell them apart: the closeness can.
    // All of it only reads.

    // "lea reg,[rip+x]" at b[i], and then, within a few instructions, "mov [base],reg": the address is put at the start of an object.
    static bool PutsAtStart(byte[] b, int i, int avail)
    {
        int reg = ((b[i] & 4) << 1) | ((b[i + 2] >> 3) & 7);
        for (int k = i + 7; k < i + 7 + 32 && k + 3 <= avail; k++)
        {
            if ((b[k] & 0xF8) != 0x48 || b[k + 1] != 0x89) continue;                                    // REX.W, mov r/m64,r64
            int m = b[k + 2];
            int src = ((b[k] & 4) << 1) | ((m >> 3) & 7);
            if ((m & 0xC0) == 0 && (m & 7) != 4 && (m & 7) != 5 && src == reg) return true;             // [base] with no distance
        }
        return false;
    }

    // A run of code addresses that starts at t: how many entries it has, how many are near f (the update function) and how near the
    // nearest is. False when t is not the start of such a run (the word before it is a code address too, or the run is short).
    // why: 0 it is, 1 the word before cannot be read, 2 the word before is a code address, 3 the run is short.
    bool RunAt(long t, long f, out int length, out int near, out long closest, out int why)
    {
        length = 0; near = 0; closest = long.MaxValue; why = 0;
        byte[] q = new byte[8];
        if (t - 8 < baseAddr || !sim.Read(t - 8, q, 8)) { why = 1; return false; }
        if (CodeAddress(BitConverter.ToInt64(q, 0))) { why = 2; return false; }
        byte[] b = new byte[MaxRun * 8];
        byte[] tmp = new byte[4096];
        int have = 0;
        while (have < b.Length)
        {
            int piece = Math.Min(b.Length - have, 4096 - (int)((t + have) & 4095));                     // up to the end of the page
            if (!sim.Read(t + have, tmp, piece)) break;
            Array.Copy(tmp, 0, b, have, piece);
            have += piece;
        }
        for (int k = 0; k + 8 <= have && length < MaxRun; k += 8)
        {
            long e = BitConverter.ToInt64(b, k);
            if (!CodeAddress(e)) break;
            length++;
            long d = Math.Abs(e - f);
            if (d <= NearEntry) near++;
            if (d < closest) closest = d;
        }
        if (length < MinEntries) { why = 3; return false; }
        return true;
    }

    // The class name the compiler keeps with a table of virtual functions, when it keeps one: the word before the table points at the
    // class's "complete object locator" (a signature of 1, three distances, and its own place), which says where the type
    // descriptor is, and that holds the name (".?AVName@@"). Null when there is none, or it does not look like that.
    string TypeName(long table)
    {
        byte[] q = new byte[8];
        if (table - 8 < baseAddr || !sim.Read(table - 8, q, 8)) return null;
        long col = BitConverter.ToInt64(q, 0);
        if (col < baseAddr || col + 24 > baseAddr + size || (col & 3) != 0) return null;
        byte[] c = new byte[24];
        if (!sim.Read(col, c, c.Length)) return null;
        long descriptor = BitConverter.ToUInt32(c, 12), self = BitConverter.ToUInt32(c, 20);
        if (BitConverter.ToUInt32(c, 0) != 1 || self != col - baseAddr || descriptor <= 0 || descriptor + 24 > size) return null;
        byte[] n = new byte[96];
        if (!sim.Read(baseAddr + descriptor + 16, n, n.Length)) return null;
        StringBuilder name = new StringBuilder();
        for (int i = 0; i < n.Length && n[i] != 0; i++)
        {
            if (n[i] < 33 || n[i] > 126) return null;
            name.Append((char)n[i]);
        }
        string text = name.ToString();
        return text.StartsWith(".?A", StringComparison.Ordinal) && text.Length >= 6 ? text : null;
    }

    void FindClassTables()
    {
        vts.Clear(); vtNote = null; vtIncomplete = false; vtLeas = 0; vtRuns = 0; vtScanned = 0; vtSkipped = 0;
        vtSeen = 0; vtOutside = 0; vtUnreadable = 0; vtOdd = 0; vtOnData = 0; vtOnCode = 0; vtBeforeCode = 0; vtShort = 0; vtFar = 0;
        vtSamples.Clear();
        if (kind == null) { vtNote = "the program could not be mapped"; return; }
        int usable = 0;
        foreach (Site s in sites)
        {
            if (s.Func < 0 || !s.HasOffsets) continue;
            usable++;
            long f = baseAddr + s.Func;
            Dictionary<long, Lea> leas = new Dictionary<long, Lea>();
            long first = Math.Max(0, (s.Func - Reach) >> 12), end = Math.Min(kind.Length, ((s.Func + Reach) >> 12) + 1);
            ProgramPass(2, false, delegate(byte[] b, int len, int avail, long at, byte k)
            {
                vtScanned += len;
                for (int i = 0; i < len && i + 7 <= avail; i++)
                {
                    if ((b[i] != 0x48 && b[i] != 0x4C) || b[i + 1] != 0x8D || (b[i + 2] & 0xC7) != 0x05) continue;      // lea reg,[rip+distance]
                    long t = at + i + 7 + BitConverter.ToInt32(b, i + 3);
                    vtSeen++;
                    LeaSeen seen = new LeaSeen();
                    seen.At = at + i - baseAddr; seen.Target = t - baseAddr; seen.Dist = Math.Abs(at + i - f); seen.Kind = 255;
                    if (vtSamples.Count < MaxSamples) vtSamples.Add(seen);
                    if (t < baseAddr + 0x1000 || t + 8 > baseAddr + size) { vtOutside++; seen.Verdict = 1; continue; }
                    byte tk = kind[(int)((t - baseAddr) >> 12)];
                    seen.Kind = tk;
                    if (tk == 0) { vtUnreadable++; seen.Verdict = 2; continue; }       // (a page that runs is fine: the pages of a sim's data may run too)
                    if ((t & 7) != 0) { vtOdd++; seen.Verdict = 3; continue; }
                    if (tk == 1) vtOnData++; else vtOnCode++;
                    seen.Verdict = 4;                                                   // kept for now: RunAt and the count of close entries decide
                    Lea l;
                    if (!leas.TryGetValue(t, out l)) { l = new Lea(); l.At = at + i; leas[t] = l; }
                    else if (Math.Abs(at + i - f) < Math.Abs(l.At - f)) l.At = at + i;
                    if (PutsAtStart(b, i, avail)) l.Stores = true;
                }
            }, first, end);
            vtSkipped += lastSkipped;
            if (lastSkipped > 0) vtIncomplete = true;
            vtLeas += leas.Count;
            Dictionary<long, int> verdicts = new Dictionary<long, int>();
            foreach (KeyValuePair<long, Lea> kv in leas)
            {
                long t = kv.Key;
                bool have = false;
                foreach (Vt u in vts) if (baseAddr + u.Rva == t) have = true;
                if (have) { verdicts[t] = 9; continue; }
                int length, near, why; long closest;
                if (!RunAt(t, f, out length, out near, out closest, out why))
                {
                    if (why == 2) { vtBeforeCode++; verdicts[t] = 5; }
                    else if (why == 3) { vtShort++; verdicts[t] = 6; }
                    else verdicts[t] = 8;
                    continue;
                }
                vtRuns++;
                if (near < MinNear) { vtFar++; verdicts[t] = 7; continue; }
                Vt v = new Vt();
                v.Rva = t - baseAddr; v.Length = length; v.Near = near; v.Closest = closest;
                v.Lea = kv.Value.At - baseAddr; v.Stores = kv.Value.Stores; v.From = s;
                v.Class = TypeName(t);
                vts.Add(v);
                verdicts[t] = 9;
            }
            foreach (LeaSeen x in vtSamples)
            {
                int vd;
                if (x.Verdict == 4 && verdicts.TryGetValue(baseAddr + x.Target, out vd)) x.Verdict = vd;
            }
        }
        // the most entries near the update function first, then the code that takes the address nearest to it
        vts.Sort(delegate(Vt a, Vt b)
        {
            int c = b.Near.CompareTo(a.Near);
            if (c == 0) c = Math.Abs(a.Lea - a.From.Func).CompareTo(Math.Abs(b.Lea - b.From.Func));
            return c != 0 ? c : a.Rva.CompareTo(b.Rva);
        });
        if (vts.Count > MaxVts) vts.RemoveRange(MaxVts, vts.Count - MaxVts);
        if (usable == 0) vtNote = "no update code with the ground's two loads and its function was found";
        else if (vts.Count == 0) vtNote = vtIncomplete
            ? "no table of the ground's class was found near the update code, and part of the code there was not in memory"
            : "no table of the ground's class was found near the update code";
    }

    // The class tables that can be the ground's: all of those near the update function, except any that has another class's name
    // (when the ground's class name is known).
    List<Vt> Pool()
    {
        List<Vt> pool = new List<Vt>();
        foreach (Vt v in vts)
            if (!(Sim.GroundClass != null && v.Class != null && v.Class != Sim.GroundClass)) pool.Add(v);
        return pool;
    }

    const int LeadCode = 3;                    // the code that makes the lead's records is at least this many times nearer to the update function than any other's
    const int LeadEntry = 2;                   // and its nearest table entry is at least this many times nearer than any other table's nearest entry

    // How far from the update function the code that makes a table's records is (offsets into the program).
    static long CodeDistance(Vt v) { return Math.Abs(v.Lea - v.From.Func); }

    // The one table that is clearly ahead of all the others, whether they have records now or not. A class's own functions and the code
    // that makes its objects are written next to each other, so the class the update function belongs to is the one with both of them
    // closest to it. To be the lead, a table must be one whose address that code puts at the start of an object, the code must be at
    // least LeadCode times nearer to the update function than the code that makes any other table's records, and the table's nearest
    // entry at least LeadEntry times nearer than any other table's nearest entry. Null when there are fewer than two tables or none
    // is that clearly ahead (nothing is then said to be the closest, and the records have to decide).
    Vt Lead(List<Vt> pool)
    {
        if (pool.Count < 2) return null;
        foreach (Vt d in pool)
        {
            if (!d.Stores) continue;
            bool ahead = true;
            foreach (Vt o in pool)
            {
                if (o == d) continue;
                if (o.From != d.From || CodeDistance(d) > CodeDistance(o) / LeadCode || d.Closest > o.Closest / LeadEntry) { ahead = false; break; }
            }
            if (ahead) return d;
        }
        return null;
    }

    // What makes the lead the lead, in numbers: its own, and the nearest of any other table's.
    static string LeadFacts(Vt d, List<Vt> pool)
    {
        long otherCode = long.MaxValue, otherEntry = long.MaxValue;
        foreach (Vt o in pool)
        {
            if (o == d) continue;
            if (CodeDistance(o) < otherCode) otherCode = CodeDistance(o);
            if (o.Closest < otherEntry) otherEntry = o.Closest;
        }
        return "the code that makes its records is 0x" + CodeDistance(d).ToString("X") + " bytes from the update function, and no other table's is nearer than 0x" + otherCode.ToString("X") +
               "; its nearest entry is 0x" + d.Closest.ToString("X") + " bytes away, and no other table's is nearer than 0x" + otherEntry.ToString("X");
    }

    // The table the ground's records belong to. Null, with the reason, when there is none, or it is not clear which.
    //  1. A table that is clearly the closest to the update function of all of them (see Lead) is the ground's, whether it has records
    //     now or not: no other table is ever taken in its place (before a flight is loaded a look-alike may have a record and it not).
    //     It needs 1 to MaxRecords records (a class with more is not the ground).
    //  2. When none is clearly the closest: the only table that has ground records now.
    Vt Pick(out string why)
    {
        why = null; pickNote = null;
        List<Vt> pool = Pool();
        Vt lead = Lead(pool);
        if (lead != null)
        {
            if (lead.Plain >= 1 && lead.Plain <= MaxRecords)
            {
                pickNote = "it is clearly the closest table to the update code";
                return lead;
            }
            why = lead.Plain == 0
                ? "the table clearly closest to the update code (" + At(lead.Rva) + ") has no ground records in the sim's memory now (is a flight loaded?)"
                : "the table clearly closest to the update code (" + At(lead.Rva) + ") has " + lead.Plain + " records, too many to be the ground's";
            return null;
        }
        List<Vt> have = new List<Vt>();
        foreach (Vt v in pool) if (v.Plain >= 1 && v.Plain <= MaxRecords) have.Add(v);
        if (have.Count == 1) { pickNote = "it is the only table near the update code that has ground records"; return have[0]; }
        if (have.Count == 0)
        {
            why = vts.Count == 0 ? (vtNote ?? "no table of the ground's class was found near the update code") : "no ground records are in the sim's memory now (is a flight loaded?)";
            return null;
        }
        Vt named = null;
        int n = 0;
        foreach (Vt v in have) if (Sim.GroundClass != null && v.Class == Sim.GroundClass) { named = v; n++; }
        if (n == 1) { pickNote = "it is the only table of the class " + Sim.GroundClass + " that has ground records"; return named; }
        why = "more than one table near the update code has ground records, so it is not clear which one is the ground's";
        return null;
    }

    // The update code has to be where Evaporate writes: the ground's two numbers at +0x1F8 and +0x1FC, the current one at +0x1FC,
    // and the compare and jump after the loads.
    static bool LayoutOk(Site s)
    {
        bool numbers = (s.OffA == Sim.OffTarget && s.OffB == Sim.OffCurrent) || (s.OffA == Sim.OffCurrent && s.OffB == Sim.OffTarget);
        return s.HasOffsets && numbers && s.OffCurrent == Sim.OffCurrent && s.Compare && s.Jump;
    }

    // For the mod, in a sim it was not made for: the part of the search that needs only the program's own code. True when tables of the
    // ground's class were found near an update code that has the layout Evaporate writes to; the sim's memory is not looked through.
    public bool Discover(out string note)
    {
        note = null;
        MapProgram();
        FindSettings();
        if (wetSet == null || drySet == null) { note = settingsNote ?? "the two speed settings were not both found"; return false; }
        ProgramPass(2, false, delegate(byte[] b, int len, int avail, long at, byte k) { LookRefs(b, len, avail, at); });
        if (!PrepareSites()) { note = followNote; return false; }
        sites.RemoveAll(delegate(Site t) { return !LayoutOk(t); });
        if (sites.Count == 0) { note = "the update code was found, but its numbers are not where Evaporate writes them"; return false; }
        FindClassTables();
        note = vtNote;
        return vts.Count > 0;
    }

    // For the mod: look through the sim's memory for the records of the tables Discover found, and pick the ground's table.
    // False, with the reason, when there are no records yet or it is not clear which table is the ground's.
    public bool Confirm(out Vt pick, out string why)
    {
        foreach (Vt v in vts) { v.Total = 0; v.Plain = 0; v.Samples = 0; v.Records.Clear(); v.Mapped = false; }
        CountRecords(vts);
        pick = Pick(out why);
        return pick != null;
    }

    // Every place in the sim's own working memory that holds an address of the program and has two sensible numbers where
    // a ground record has them, grouped by that address. A record begins with the address of its table, so the one that
    // belongs to the ground shows up as an address with a few records, all sensible.
    delegate void MemoryVisitor(byte[] buf, int n, int limit, long at);

    // Gives the visitor the sim's own writable memory (private: what the ground is kept in on the Steam copy; or shared, in case
    // another copy keeps it there) that is in RAM now, in pieces of up to 4 MB: buf holds n good bytes from address at, and the
    // visitor answers for the first limit of them. The rest (up to window bytes) is what follows the piece, for numbers that sit
    // behind the start of a record. Pages that are not in RAM are left alone. What was looked at is left in sweepBytes and sweepAreas.
    void Sweep(int window, MemoryVisitor visit)
    {
        sweepBytes = 0; sweepAreas = 0;
        byte[] buf = new byte[Chunk + window + 4096];
        int msz = Marshal.SizeOf(typeof(Native.MBI));
        long addr = 0, nextNote = 1L << 30, nextRest = 64L << 20;
        while (addr >= 0 && addr < 0x7FFFFFFF0000L)
        {
            if (sim.Proc.HasExited) break;
            Native.MBI m;
            if (Native.VirtualQueryEx(sim.h, new IntPtr(addr), out m, new IntPtr(msz)) == IntPtr.Zero) break;
            long b = m.BaseAddress.ToInt64(), s = m.RegionSize.ToInt64();
            if (s <= 0) break;
            if (m.State == 0x1000 && (m.Type == 0x20000 || m.Type == 0x40000) && (m.Protect & 0xCC) != 0 && (m.Protect & 0x701) == 0)
            {
                sweepAreas++;
                areaType = m.Type;
                for (long off = 0; off < s; off += Chunk)
                {
                    int len = (int)Math.Min((long)Chunk, s - off);                       // the part this piece answers for
                    int tail = (int)Math.Min((long)window, s - off - len);               // and a little of what follows it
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
                        sweepBytes += Math.Max(0, Math.Min(len, from + n) - from);
                        visit(buf, n, len - from, b + off + from);
                        q = r;
                    }
                    if (sweepBytes >= nextRest) { Thread.Sleep(1); nextRest = sweepBytes + (64L << 20); }
                    if (sweepBytes >= nextNote) { Note("  ... " + (sweepBytes >> 30) + " GB looked at"); nextNote += 1L << 30; }
                }
            }
            addr = b + s;
        }
    }

    void FindRecords()
    {
        Dictionary<long, int> total = new Dictionary<long, int>();
        Dictionary<long, Cand> plain = new Dictionary<long, Cand>();
        ulong lo = (ulong)baseAddr, hi = (ulong)(baseAddr + size);
        knownKey = baseAddr + Sim.GroundTable;
        Sweep(Window, delegate(byte[] buf, int n, int limit, long at)
        {
            for (int i = 0; i < limit && i + 8 <= n; i += 8)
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
                    if (knownSamples < knownSample.Length) knownSample[knownSamples++] = at + i;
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
                    c.Sample[c.Samples++] = at + i;
                }
                c.Plain++;
                places++;
            }
        });
        memScanned = sweepBytes; memAreas = sweepAreas;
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
    void Dump(StringBuilder s, long table, long[] sample, int samples, int offA, int offB)
    {
        Add(s, "  The numbers around records of " + At(table - baseAddr) + " (the ground's two numbers are at " + Off(Math.Min(offA, offB)) + " and " + Off(Math.Max(offA, offB)) + "):");
        int low = Math.Max(0, Math.Min(offA, offB) - 0x58) & ~0xF;               // 0x1A0 for numbers at +0x1F8 and +0x1FC
        int listFrom = Math.Max(low, Math.Min(offA, offB) - 0x10);               // 0x1E8
        for (int i = 0; i < samples && i < 2; i++)
        {
            byte[] b = new byte[0x100];
            if (!sim.Read(sample[i] + low, b, b.Length)) { Add(s, "    record " + (i + 1) + ": could not be read again"); continue; }
            Add(s, "    record " + (i + 1) + ", hex bytes from " + Off(low) + ", 16 to a line:");
            for (int row = 0; row < 16; row++) Add(s, "      +0x" + (low + row * 16).ToString("X3") + "  " + Hex(b, row * 16, 16));
            Add(s, "    record " + (i + 1) + ", four bytes at a time from " + Off(listFrom) + " (hex, as a fraction, as a whole number):");
            for (int off = listFrom; off <= listFrom + 0x24 && off - low + 4 <= b.Length; off += 4)
            {
                int raw = BitConverter.ToInt32(b, off - low);
                float f = BitConverter.ToSingle(b, off - low);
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
        if (knownTotal > 0) Dump(s, knownKey, knownSample, knownSamples, Sim.OffTarget, Sim.OffCurrent);
        else if (cands.Count > 0) Dump(s, cands[0].Value, cands[0].Sample, cands[0].Samples, Sim.OffTarget, Sim.OffCurrent);
    }

    // ---------- the report of the second search ----------
    static readonly string[] FieldNames = { "its number", "its copy", "its default", "its lowest", "its highest", "its step" };

    static string Off(int n) { return "+0x" + n.ToString("X"); }

    string SettingLine(string name, Setting st)
    {
        if (st == null) return "  " + name + ": not found";
        return "  " + name + ": found; its record is at " + At(st.At - baseAddr) + ", its number (now " + Num(st.Value) + ") at " + At(st.At - baseAddr + Sim.BlockLow);
    }

    void SpeedReport(StringBuilder s)
    {
        Add(s, SettingLine(Sim.WetName, wetSet));
        Add(s, SettingLine(Sim.DryName, drySet));
        if (wetSet == null || drySet == null) { Add(s, "  The search from the speed settings could not start: " + settingsNote + "."); return; }
        int w = 0, d = 0;
        foreach (Ref r in refs) { if (r.Wet) w++; else d++; }
        Add(s, "  Places in the program's code that read one of them: " + refs.Count + " (WetSpeed " + w + ", DrySpeed " + d + ")" + (refsCut ? ", and more that were left out" : ""));
        int n = 0;
        foreach (Ref r in refs)
        {
            if (n++ >= 12) { Add(s, "    ..."); break; }
            Add(s, "    " + At(r.Rva).PadRight(20) + " reads " + (r.Wet ? "WetSpeed" : "DrySpeed") + ", " + FieldNames[r.Field]);
        }
    }

    // How a table is tied to the update function: it holds the function itself, or a function that calls it (and so on).
    string Via(Table t)
    {
        if (t.Level == 0) return "the update function";
        StringBuilder p = new StringBuilder("the function at " + At(t.Func));
        long f = t.Func, next;
        for (int guard = 0; guard <= MaxLevel && callee.TryGetValue(f, out next); guard++)
        {
            f = next;
            p.Append(", which calls ").Append(callee.ContainsKey(f) ? "the function at " : "the update function at ").Append(At(f));
        }
        return p.ToString();
    }

    static string Numbers(Counted t)
    {
        Site f = t.From;
        if (f.OffCurrent == 0) return Off(f.OffA) + " is " + Num(t.NumA) + ", " + Off(f.OffB) + " is " + Num(t.NumB);
        bool aIsCurrent = f.OffCurrent == f.OffA;
        return "target " + Num(aIsCurrent ? t.NumB : t.NumA) + ", current " + Num(aIsCurrent ? t.NumA : t.NumB);
    }

    // When the second search does not end at the table Evaporate knows: what that table holds, entry by entry, with the function each
    // entry is in, and the places that take its address. It shows how the table is tied to the update code (or that it is not).
    void KnownTableReport(StringBuilder s)
    {
        if (funcs == null) funcs = new Functions(sim);
        long v = baseAddr + Sim.GroundTable;
        Add(s, "  The table Evaporate knows (" + At(Sim.GroundTable) + "), entry by entry, with the function each entry is in:");
        byte[] q = new byte[8];
        int n = 0;
        while (n < MaxRun && sim.Read(v + n * 8L, q, 8) && IsCode(BitConverter.ToInt64(q, 0)))
        {
            long target = BitConverter.ToInt64(q, 0) - baseAddr;
            long fb, fe, fp; int hops;
            string where = funcs.Ready && funcs.Find(target, out fb, out fe, out fp, out hops)
                ? "in the function at " + At(fp) + (fp == target ? " (its first byte)" : "")
                : "in no function the program lists";
            Add(s, "    entry " + n + ": " + At(target).PadRight(20) + " " + where);
            if (++n >= 160) { Add(s, "    ..."); break; }
        }
        if (n == 0) Add(s, "    (no code addresses are there)");
        Add(s, "  That table in memory now: " + PageFacts(v) + ".");
        byte[] wordBefore = new byte[8];
        if (sim.Read(v - 8, wordBefore, 8))
        {
            long pointsTo = BitConverter.ToInt64(wordBefore, 0);
            byte[] there = new byte[48];
            if (pointsTo >= baseAddr && pointsTo + there.Length <= baseAddr + size && sim.Read(pointsTo, there, there.Length))
                Add(s, "  The 48 bytes the word before it points to (" + At(pointsTo - baseAddr) + "): " + Hex(there, 0, there.Length) + ". The class name this program reads from them: " + (TypeName(v) ?? "none") + ".");
        }
        HashSet<long> one = new HashSet<long>();
        one.Add(v);
        List<KeyValuePair<long, long>> takers = ReferencesTo(one);
        Add(s, "  Places in the program's code that take the address of that table (where its records are made): " + takers.Count);
        int k = 0;
        foreach (KeyValuePair<long, long> c in takers)
        {
            if (k++ >= 8) { Add(s, "    ..."); break; }
            long fb, fe, fp; int hops;
            Add(s, "    " + At(c.Value).PadRight(20) + (funcs.Ready && funcs.Find(c.Value, out fb, out fe, out fp, out hops) ? " in the function at " + At(fp) : " in no function the program lists"));
        }
    }

    void FollowReport(StringBuilder s, bool known, Table best, bool same)
    {
        if (wetSet == null || drySet == null) { Add(s, "  Not tried: " + followNote + "."); return; }
        Add(s, "  Update code (a read of each speed setting within " + PairGap + " bytes of the other): " + sites.Count);
        foreach (Site t in sites)
        {
            string head = "    " + At(t.Start >= 0 ? t.Start : t.First).PadRight(20) + " ";
            string pad = "    " + "".PadRight(20) + " ";
            if (t.Start >= 0) Add(s, head + "loads " + Off(t.OffA) + " and " + Off(t.OffB) + ", compare " + (t.Compare ? "yes" : "no") + ", jump " + (t.Jump ? "yes" : "no"));
            else Add(s, head + "the two loads of the ground's numbers before the reads were not found");
            Add(s, pad + "reads WetSpeed at " + At(t.Wet) + " and DrySpeed at " + At(t.Dry));
            if (t.Start >= 0) Add(s, pad + (t.OffCurrent != 0
                ? "stores " + Off(t.OffCurrent) + " back at " + At(t.Store) + ": " + Off(t.OffCurrent) + " is the current number, " + Off(t.OffCurrent == t.OffA ? t.OffB : t.OffA) + " the target"
                : "no single one of the two numbers is stored back after it, so which is current is not known"));
            Add(s, pad + (t.Func >= 0
                ? "in the function at " + At(t.Func) + (t.Hops > 0 ? " (this part is chained to it)" : "") + "; this part of it is " + At(t.Part) + " to " + At(t.PartEnd)
                : "the function it is in was not found in the program's list of functions"));
        }
        if (followNote != null) Add(s, "  Stopped: " + followNote + ".");
        if (funcs != null && funcs.Ready) Add(s, "  The program's list of its functions has " + funcs.Count.ToString("N0", Inv) + " entries.");
        if (tables.Count > 0)
        {
            int withRecords = 0;
            foreach (Table t in tables) if (t.Plain > 0) withRecords++;
            Add(s, "  Tables (runs of code addresses) that hold the first byte of the update function or, when that finds no ground records, of a function that calls it (up to " + MaxLevel + " steps up): " + tables.Count + ", of which " + withRecords + " have ground records");
            List<Table> ordered = new List<Table>(tables);
            ordered.Sort(delegate(Table a, Table b)
            {
                int c = (b.Plain > 0 ? 1 : 0).CompareTo(a.Plain > 0 ? 1 : 0);
                if (c == 0) c = a.Level.CompareTo(b.Level);
                if (c == 0) c = b.Plain.CompareTo(a.Plain);
                return c != 0 ? c : a.Rva.CompareTo(b.Rva);
            });
            int n = 0;
            foreach (Table t in ordered)
            {
                if (n++ >= 12) { Add(s, "    ..."); break; }
                Add(s, "    " + At(t.Rva).PadRight(20) + " entry " + t.Entry + " of " + t.Length + " holds " + Via(t) + "; records " + t.Plain + " of " + t.Total + (t.Plain > 0 ? "; the first has " + Numbers(t) : ""));
            }
            Add(s, "  Looked at " + Size(instScanned) + " of the sim's working memory, in " + instAreas.ToString("N0", Inv) + " areas, for records of those tables.");
        }
        else if (followNote == null) Add(s, "  No table holds the first byte of the update function or of a function that calls it (up to " + MaxLevel + " steps up).");
        if (known)
        {
            Add(s, "  Evaporate's own numbers for this sim: update code at " + At(Sim.GroundCodeAt) + ", table at " + At(Sim.GroundTable) + ".");
            if (best == null) Add(s, "  Found from the speed settings: no table with ground records, so there is nothing to compare.");
            else Add(s, "  Found from the speed settings: update code at " + At(best.From.Start) + " (" + (best.From.Start == Sim.GroundCodeAt ? "the same" : "different") + "), table at " + At(best.Rva) + " (" + (best.Rva == Sim.GroundTable ? "the same" : "different") + ").");
            if (!same) KnownTableReport(s);
        }
        else if (best != null)
        {
            Add(s, "  Found: update code at " + At(best.From.Start) + ", table at " + At(best.Rva) + ", the ground's two numbers at " + Off(best.From.OffA) + " and " + Off(best.From.OffB) +
                   (best.From.OffCurrent != 0 ? " (" + Off(best.From.OffCurrent) + " is the current one)" : "") + ", " + best.Plain + " ground record(s) in memory now.");
            if (best.Plain > 0) Dump(s, baseAddr + best.Rva, best.Sample, best.Samples, best.From.OffA, best.From.OffB);
        }
    }

    // What the instructions near the update function that take an address came to: where they point, and the nearest few one by one.
    void CensusReport(StringBuilder s)
    {
        Add(s, "  The \"lea\" instructions there (they take an address as a distance from the next instruction): " + vtSeen + ". " + vtOutside + " point outside the program, " +
               vtUnreadable + " at memory that cannot be read, " + vtOdd + " at an address that is not a multiple of 8; " + vtOnData + " point at data pages and " + vtOnCode + " at pages that run.");
        Add(s, "  Of the " + vtLeas + " different addresses left: " + vtBeforeCode + " have a code address just before them (so they are not the start of a table), " + vtShort +
               " are followed by fewer than " + MinEntries + " code addresses, " + vtFar + " start a run with fewer than " + MinNear + " entries close to the update function.");
        if (vtSamples.Count == 0) return;
        List<LeaSeen> order = new List<LeaSeen>(vtSamples);
        order.Sort(delegate(LeaSeen a, LeaSeen b) { return a.Dist.CompareTo(b.Dist); });
        Add(s, "  The nearest ones to the update function, one by one:");
        HashSet<long> shown = new HashSet<long>();
        int n = 0;
        foreach (LeaSeen x in order)
        {
            if (n >= 10) break;
            if (!shown.Add(x.Target)) continue;
            n++;
            string where = x.Kind == 255 ? "an address outside the program" : At(x.Target) + ": " + (x.Kind == 0 ? "memory that cannot be read" : x.Kind == 1 ? "a data page" : "a page that runs");
            Add(s, "    " + At(x.At).PadRight(20) + " takes " + where + "; " + VerdictText(x.Verdict));
        }
    }

    string VerdictText(int v)
    {
        switch (v)
        {
            case 1: return "left out: it is outside the program";
            case 2: return "left out: it cannot be read";
            case 3: return "left out: it is not a multiple of 8";
            case 5: return "left out: a code address is just before it, so it is not the start of a table";
            case 6: return "left out: fewer than " + MinEntries + " code addresses follow it";
            case 7: return "left out: it starts a run, but fewer than " + MinNear + " entries are close to the update function";
            case 8: return "left out: it could not be read";
            case 9: return "kept: the start of a table of the update function's class";
            default: return "not decided";
        }
    }

    // Where an address of the program is in memory now: the part the header puts it in, its page's protection and how this program
    // counts the page, and the word before it.
    string PageFacts(long address)
    {
        StringBuilder b = new StringBuilder();
        Part p = PartAt(address - baseAddr);
        b.Append(p == null ? "it is in no part the header names" : "it is in the part named " + p.Name + " (" + Flags(p.Flags) + ")");
        Native.MBI m;
        int msz = Marshal.SizeOf(typeof(Native.MBI));
        byte pk = (address >= baseAddr && address < baseAddr + size) ? kind[(int)((address - baseAddr) >> 12)] : (byte)0;
        if (Native.VirtualQueryEx(sim.h, new IntPtr(address), out m, new IntPtr(msz)) == IntPtr.Zero) b.Append("; its page could not be asked about");
        else b.Append("; its page has the protection 0x" + m.Protect.ToString("X") + ", which this program counts as " + (pk == 2 ? "a page that runs" : pk == 1 ? "a data page" : "a page that cannot be read"));
        byte[] q = new byte[8];
        if (sim.Read(address - 8, q, 8))
        {
            long w = BitConverter.ToInt64(q, 0);
            b.Append("; the word before it is " + (w >= baseAddr && w < baseAddr + size ? At(w - baseAddr) : "0x" + w.ToString("X")) + ", " + (IsCode(w) ? "a code address by its page" : "not a code address by its page") +
                     (partsRun ? (CodeAddress(w) ? " and by the header" : " and not by the header") : ""));
        }
        return b.ToString();
    }

    // The third search: what was found near the update code, and what was picked.
    void ClassReport(StringBuilder s, bool known, Table best, Vt pick, string why)
    {
        if (best != null) { Add(s, "  (not needed: the ground was found from the two speed settings, above)"); return; }
        Add(s, "  Looked at " + Size(vtScanned) + " of the program's code, up to " + Size(Reach) + " each side of the update function" + (vtSkipped > 0 ? " (" + Size(vtSkipped) + " was not in memory and was left alone)" : "") + ".");
        Add(s, "  Places there that take the address of some data: " + vtLeas + "; of those, the start of a table of at least " + MinEntries + " code addresses: " + vtRuns +
               "; of those, with at least " + MinNear + " entries within " + Size(NearEntry) + " of the update function: " + vts.Count + ".");
        CensusReport(s);
        if (vts.Count == 0) { Add(s, "  " + (vtNote ?? "No table was found") + "."); return; }
        Add(s, "  Tables of the update function's class (the most entries close to the update function first):");
        int n = 0;
        foreach (Vt v in vts)
        {
            if (n++ >= 12) { Add(s, "    ..."); break; }
            Add(s, "    " + At(v.Rva).PadRight(20) + " " + v.Length + " entries, " + v.Near + " close to the update function (the closest 0x" + v.Closest.ToString("X") + " bytes away); its address is taken at " + At(v.Lea) +
                   (v.Stores ? " and put at the start of an object" : "") + "; class name " + (v.Class ?? "none") + "; records " + v.Plain + " of " + v.Total + (v.Plain > 0 ? "; the first has " + Numbers(v) : ""));
        }
        Add(s, "  Looked at " + Size(instScanned) + " of the sim's working memory, in " + instAreas.ToString("N0", Inv) + " areas, for records of those tables.");
        bool anyName = false;
        foreach (Vt v in vts) if (v.Class != null) anyName = true;
        Add(s, "  The class name Evaporate expects for the ground: " + (Sim.GroundClass ?? "not known yet") +
               (anyName ? "." : "; none of these tables carries a class name that this program can read, so class names play no part here."));
        List<Vt> pool = Pool();
        Vt lead = Lead(pool);
        if (pool.Count >= 2) Add(s, lead != null
            ? "  One table is clearly the closest to the update code: " + At(lead.Rva) + " (" + LeadFacts(lead, pool) + ")."
            : "  No table is clearly the closest to the update code (for that, the code that makes a table's records has to be at least " + LeadCode + " times nearer to the update function than any other table's, and its nearest entry at least " + LeadEntry + " times nearer).");
        Vt shown = pick ?? vts[0];
        if (pick != null && pickNote != null) Add(s, "  Picked " + At(pick.Rva) + ": " + pickNote + ".");
        if (pick == null) Add(s, "  No table was picked: " + why + ".");
        else if (known)
        {
            Add(s, "  Evaporate's own numbers for this sim: update code at " + At(Sim.GroundCodeAt) + ", table at " + At(Sim.GroundTable) + ".");
            Add(s, "  Found from the class's own table: update code at " + At(pick.From.Start) + " (" + (pick.From.Start == Sim.GroundCodeAt ? "the same" : "different") + "), table at " + At(pick.Rva) + " (" + (pick.Rva == Sim.GroundTable ? "the same" : "different") + ").");
        }
        else
        {
            Add(s, "  Found: update code at " + At(pick.From.Start) + ", table at " + At(pick.Rva) + ", the ground's two numbers at " + Off(pick.From.OffA) + " and " + Off(pick.From.OffB) +
                   (pick.From.OffCurrent != 0 ? " (" + Off(pick.From.OffCurrent) + " is the current one)" : "") + ", " + pick.Plain + " ground record(s) in memory now.");
        }
        byte[] c = new byte[48];
        if (sim.Read(baseAddr + shown.Lea - 16, c, c.Length)) Add(s, "  The code that takes the address of " + At(shown.Rva) + " (16 bytes before " + At(shown.Lea) + " and 32 after): " + Hex(c, 0, c.Length));
        if (pick != null && pick.Plain > 0) Dump(s, baseAddr + pick.Rva, pick.Sample, pick.Samples, pick.From.OffA, pick.From.OffB);
    }

    public string Run()
    {
        DateTime started = DateTime.UtcNow;
        try { Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.BelowNormal; } catch (Exception) { }
        bool known = sim.GroundSupported();
        StringBuilder simPart = new StringBuilder(), speedPart = new StringBuilder(), followPart = new StringBuilder(), classPart = new StringBuilder(), codePart = new StringBuilder(), groundPart = new StringBuilder();
        Note("Looking at the sim's program...");
        try { Facts(simPart, known); MapProgram(); } catch (Exception e) { Add(simPart, "  The scan of the program stopped early: " + e.Message); }
        Note("Looking for the sim's two speed settings...");
        try { FindSettings(); } catch (Exception e) { settingsNote = "the search stopped early: " + e.Message; }
        Note("Looking through the sim's program for its update code...");
        try { FindCode(); } catch (Exception e) { Add(codePart, "  The search stopped early: " + e.Message); }
        CodeReport(codePart);
        Note("Following the update code to the ground records...");
        try { Follow(); } catch (Exception e) { followNote = "the search stopped early: " + e.Message; }
        Table best = Best();
        bool same = best != null && best.Rva == Sim.GroundTable && best.From.Start == Sim.GroundCodeAt;
        SpeedReport(speedPart);
        try { FollowReport(followPart, known, best, same); } catch (Exception e) { Add(followPart, "  The report stopped early: " + e.Message); }

        // the third search, when the second found no ground: the class's own table, from the code that makes its records
        Vt vt = null;
        string vtWhy = null;
        if (best == null)
        {
            Note("Looking near the update code for the table of its class...");
            try { FindClassTables(); } catch (Exception e) { vts.Clear(); vtNote = "the search stopped early: " + e.Message; }
            if (vts.Count > 0)
            {
                Note("Looking through the sim's memory for the records of those tables. This takes the longest, a few minutes...");
                try { CountRecords(vts); } catch (Exception e) { Add(classPart, "  The search for the records stopped early: " + e.Message); }
            }
            vt = Pick(out vtWhy);
        }
        bool sameVt = known && vt != null && vt.Rva == Sim.GroundTable && vt.From.Start == Sim.GroundCodeAt;
        try { ClassReport(classPart, known, best, vt, vtWhy); } catch (Exception e) { Add(classPart, "  The report stopped early: " + e.Message); }

        // the slow search through all the sim's memory is only needed when neither search from the speed settings gave an answer
        // (or, on the sim Evaporate knows, not the answer it knows)
        if ((best == null && vt == null) || (known && !same && !sameVt))
        {
            Note("Looking through the sim's memory for the ground records. This takes the longest, a few minutes...");
            try { FindRecords(); } catch (Exception e) { Add(groundPart, "  The search stopped early: " + e.Message); }
            GroundReport(groundPart);
        }
        else Add(groundPart, best != null ? "  (not needed: the ground records were found from the two speed settings, above)" : "  (not needed: the ground records were found from the table of the update function's class, above)");

        string result;
        if (known && same) result = "This is the sim Evaporate was made for: its update code is exactly where Evaporate expects it, and the search from the two speed settings found the same update code and the same table by itself.";
        else if (known && sameVt) result = "This is the sim Evaporate was made for: its update code is exactly where Evaporate expects it, and the search from the two speed settings and the code that makes the ground's records found the same update code and the same table by itself.";
        else if (known) result = "This is the sim Evaporate was made for: its update code is exactly where Evaporate expects it. But the search from the two speed settings did not end at the table Evaporate knows. Send this whole file to the author.";
        else if (best != null) result = "The ground was found in this sim from its two speed settings: the update code, the table and " + best.Plain + " ground record(s). Send this whole file to the author: it should be enough to add support for this sim.";
        else if (vt != null) result = "The ground was found in this sim from its two speed settings and the code that makes its records: the update code, the table and " + vt.Plain + " ground record(s). Send this whole file to the author: it should be enough to add support for this sim.";
        else if (vts.Count > 0) result = "The table of the update code's class was found near it, but " + vtWhy + ". Send this whole file to the author.";
        else if (hits.Count == 0) result = "The ground was not found in this sim: not from its two speed settings, and Evaporate's update code was not found by its bytes either. Send this whole file to the author.";
        else if (cands.Count > 0 && cands[0].Linked) result = "The update code was found by its bytes, and a ground table was found from it. Send this whole file to the author: it should be enough to add support for this sim.";
        else result = "The update code was found by its bytes, but no ground table could be matched to it. Send this whole file to the author.";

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
        Add(o, "THE TWO SPEED SETTINGS (what the sim's ground code reads)");
        o.Append(speedPart);
        Add(o, "");
        Add(o, "THE GROUND, FOUND FROM THE TWO SPEED SETTINGS");
        o.Append(followPart);
        Add(o, "");
        Add(o, "THE GROUND, FOUND FROM THE TABLE OF THE UPDATE FUNCTION'S CLASS (the code that makes its records)");
        o.Append(classPart);
        Add(o, "");
        Add(o, "THE UPDATE CODE, BY ITS BYTES (what Evaporate looks for)");
        o.Append(codePart);
        Add(o, "");
        Add(o, "THE GROUND RECORDS, FOUND THE SLOW WAY");
        o.Append(groundPart);
        Add(o, "");
        Add(o, "Took " + ((int)(DateTime.UtcNow - started).TotalSeconds) + " seconds.");
        return o.ToString();
    }
}

internal static class Program
{
    const string WetName = Sim.WetName;
    const string DryName = Sim.DryName;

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
            bool? ok;
            string build = sim.Describe(out ok);
            // "supported": true (the ground can be written), null (its code was found by searching and its records are waited for) or false;
            // "found": the ground was found by searching this sim's code, not by the bytes Evaporate knows; "note": what is missing
            return ",\"supported\":" + (ok == null ? "null" : ok.Value ? "true" : "false") + ",\"found\":" + (sim.Found ? "true" : "false") +
                   (ok != true && sim.WhyNot != null ? ",\"note\":" + Quote(sim.WhyNot) : "") + ",\"build\":" + build;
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
        // --process NAME, anywhere on the line, is for trying the program on a stand-in for the sim
        List<string> rest = new List<string>();
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i].ToLowerInvariant() == "--process" && i + 1 < args.Length) { proc = args[i + 1]; i++; continue; }
            rest.Add(args[i]);
        }
        args = rest.ToArray();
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

        Scanner.Quiet = true;                          // the search for the ground (Sim.Ground) says nothing on the error channel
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
