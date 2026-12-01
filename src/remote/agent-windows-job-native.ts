// Win32 layouts use pointer-width fields for both 32-bit and 64-bit PowerShell.
// The owner uses a unique local job name and a noninheritable handle.
export const windowsJobNativeSource = String.raw`
using System;
using System.ComponentModel;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Diagnostics;
using System.Security.Principal;
using System.Runtime.InteropServices;

public static class SshMcpNativeJob {
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits {
        public BasicLimits BasicLimitInformation;
        public IoCounters IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits value, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr value, uint size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder path, ref uint length);

    private static IntPtr ownedJob;
    private const uint KillOnClose = 0x2000;
    private const int ExtendedLimitClass = 9;
    private const int ProcessListClass = 3;

    // Assign this dedicated host BEFORE any runtime is created. Its noninheritable
    // handle remains open until host exit, including abnormal termination.
    public static void EnterHost(string name) {
        if (ownedJob != IntPtr.Zero) throw new InvalidOperationException("Job already owned");
        IntPtr job = CreateJobObject(IntPtr.Zero, name);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            if (Marshal.GetLastWin32Error() == 183) throw new InvalidOperationException("Job already exists");
            ExtendedLimits limits = new ExtendedLimits();
            limits.BasicLimitInformation.LimitFlags = KillOnClose;
            if (!SetInformationJobObject(job, ExtendedLimitClass, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits))))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            if (!AssignProcessToJobObject(job, GetCurrentProcess()))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            ownedJob = job;
        } finally {
            if (ownedJob == IntPtr.Zero) CloseHandle(job);
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Luid {
        public uint LowPart;
        public int HighPart;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct TokenStatistics {
        public Luid TokenId, AuthenticationId;
        public long ExpirationTime;
        public int TokenType, ImpersonationLevel;
        public uint DynamicCharged, DynamicAvailable, GroupCount, PrivilegeCount;
        public Luid ModifiedId;
    }
    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr buffer, uint size, out uint returned);
    public sealed class SessionIdentity {
        public int sessionId { get; set; }
        public string authenticationId { get; set; }
        public string userSid { get; set; }
    }
    private static SessionIdentity CurrentSession() {
        using (WindowsIdentity identity = WindowsIdentity.GetCurrent()) {
            int size = Marshal.SizeOf(typeof(TokenStatistics));
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try {
                uint returned;
                if (!GetTokenInformation(identity.Token, 10, buffer, (uint)size, out returned))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                if (returned != (uint)size) throw new InvalidOperationException("Incomplete token statistics");
                TokenStatistics stats = (TokenStatistics)Marshal.PtrToStructure(buffer, typeof(TokenStatistics));
                return new SessionIdentity {
                    sessionId = Process.GetCurrentProcess().SessionId,
                    authenticationId = unchecked((uint)stats.AuthenticationId.HighPart).ToString("x8") + stats.AuthenticationId.LowPart.ToString("x8"),
                    userSid = identity.User.Value
                };
            } finally { Marshal.FreeHGlobal(buffer); }
        }
    }
    public sealed class PreviousJob {
        public SessionIdentity session { get; set; }
        public int errorCode { get; set; }
    }
    public static PreviousJob ProbePrevious(string name) {
        SessionIdentity session = CurrentSession();
        IntPtr job = OpenJobObject(4, false, name);
        if (job == IntPtr.Zero) return new PreviousJob { session = session, errorCode = Marshal.GetLastWin32Error() };
        CloseHandle(job);
        return new PreviousJob { session = session, errorCode = 0 };
    }

    public sealed class Snapshot {
        public SessionIdentity session { get; set; }
        public uint flags { get; set; }
        public int assigned { get; set; }
        public long[] pids { get; set; }
        public int probePid { get; set; }
        public long[] consolePids { get; set; }
    }
    public static Snapshot Inspect(string name) {
        IntPtr job = OpenJobObject(4, false, name);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        try { return ReadSnapshot(job); } finally { CloseHandle(job); }
    }
    // Console infrastructure can be attached by Windows even to hidden
    // processes. Classify only the actual OS image through a process handle,
    // not a process name or caller-provided path. Unknown images remain busy.
    private static bool IsSystemConsole(long pid) {
        if (pid < 1 || pid > UInt32.MaxValue) return false;
        IntPtr process = OpenProcess(0x1000, false, (uint)pid);
        if (process == IntPtr.Zero) return false;
        try {
            StringBuilder path = new StringBuilder(32768);
            uint length = (uint)path.Capacity;
            if (!QueryFullProcessImageName(process, 0, path, ref length)) return false;
            return String.Equals(path.ToString(), Path.Combine(Environment.SystemDirectory, "conhost.exe"), StringComparison.OrdinalIgnoreCase);
        } finally { CloseHandle(process); }
    }

    private static Snapshot ReadSnapshot(IntPtr job) {
        // Query the named outer job: Node/libuv may create nested jobs.
        // The noninheritable query handle is closed before returning.
        int size = Marshal.SizeOf(typeof(ExtendedLimits));
        IntPtr buffer = Marshal.AllocHGlobal(size);
        uint flags;
        try {
            if (!QueryInformationJobObject(job, ExtendedLimitClass, buffer, (uint)size, IntPtr.Zero))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            flags = ((ExtendedLimits)Marshal.PtrToStructure(buffer, typeof(ExtendedLimits))).BasicLimitInformation.LimitFlags;
        } finally { Marshal.FreeHGlobal(buffer); }

        size = 8 + 256 * IntPtr.Size;
        buffer = Marshal.AllocHGlobal(size);
        try {
            if (!QueryInformationJobObject(job, ProcessListClass, buffer, (uint)size, IntPtr.Zero))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            int assigned = Marshal.ReadInt32(buffer, 0);
            int count = Marshal.ReadInt32(buffer, 4);
            if (count < 1 || count > 256 || assigned != count)
                throw new InvalidOperationException("Incomplete native job membership");
            long[] pids = new long[count];
            for (int i = 0; i < count; i++)
                pids[i] = Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt64();
            List<long> consoles = new List<long>();
            foreach (long pid in pids) if (IsSystemConsole(pid)) consoles.Add(pid);
            return new Snapshot { session = CurrentSession(), flags = flags, assigned = assigned, pids = pids, probePid = Process.GetCurrentProcess().Id, consolePids = consoles.ToArray() };
        } finally { Marshal.FreeHGlobal(buffer); }
    }
}
`;

export const windowsJobCompile =
  "$ErrorActionPreference='Stop'; Add-Type -TypeDefinition @'\n" +
  windowsJobNativeSource +
  "\n'@\n";
