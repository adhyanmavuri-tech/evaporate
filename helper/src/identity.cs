// What Windows shows under Properties, Details for Evaporate's helper program (groundctl.exe), so that it says what it is.
// It is built together with groundctl.cs: csc ... groundctl.cs identity.cs
using System.Reflection;

[assembly: AssemblyTitle("Evaporate ground helper")]
[assembly: AssemblyDescription("Evaporate's helper: reads and sets how wet the airport ground is in Microsoft Flight Simulator 2024. Its whole source is groundctl.cs, in the same folder.")]
[assembly: AssemblyProduct("Evaporate")]
[assembly: AssemblyCompany("Evaporate (open source)")]
[assembly: AssemblyCopyright("Open source: see the licence in the Evaporate folder")]
[assembly: AssemblyVersion("1.2.2.0")]
[assembly: AssemblyFileVersion("1.2.2.0")]
