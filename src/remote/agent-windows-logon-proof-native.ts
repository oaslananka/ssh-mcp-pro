// Compile only for logon proof queries, not the bounded task host action.
export const windowsLogonProofSource = String.raw`
using System;
using System.ComponentModel;
using System.Security.Cryptography;
using System.Runtime.InteropServices;
public static class SshMcpLogonProof {
    // A random, non-secret challenge protected by the volatile same-logon
    // memory key. Unlike persisted DPAPI data, it cannot survive a reboot.
    [DllImport("crypt32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CryptProtectMemory([In, Out] byte[] data, uint size, uint flags);
    [DllImport("crypt32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CryptUnprotectMemory([In, Out] byte[] data, uint size, uint flags);
    private const uint SameLogon = 2;
    public sealed class LogonProof {
        public string ciphertext { get; set; }
        public string digest { get; set; }
    }
    private static string Hex(byte[] bytes) {
        return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
    }
    private static byte[] FromHex(string text) {
        if (text == null || text.Length != 64) throw new ArgumentException("Invalid logon proof");
        byte[] bytes = new byte[32];
        for (int i = 0; i < bytes.Length; i++) bytes[i] = Convert.ToByte(text.Substring(2*i, 2), 16);
        return bytes;
    }
    public static LogonProof CreateLogonProof() {
        byte[] data = new byte[32];
        try {
            using (RandomNumberGenerator rng = RandomNumberGenerator.Create()) rng.GetBytes(data);
            string digest;
            using (SHA256 sha = SHA256.Create()) digest = Hex(sha.ComputeHash(data));
            if (!CryptProtectMemory(data, (uint)data.Length, SameLogon))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            return new LogonProof { ciphertext = Hex(data), digest = digest };
        } finally { Array.Clear(data, 0, data.Length); }
    }
    public static bool VerifyLogonProof(string ciphertext, string digest) {
        byte[] data = FromHex(ciphertext);
        try {
            if (!CryptUnprotectMemory(data, (uint)data.Length, SameLogon)) return false;
            using (SHA256 sha = SHA256.Create())
                return String.Equals(Hex(sha.ComputeHash(data)), digest, StringComparison.Ordinal);
        } finally { Array.Clear(data, 0, data.Length); }
    }

 }
`;

export const windowsLogonProofCompile =
  "$ErrorActionPreference='Stop'; Add-Type -TypeDefinition @'\n" +
  windowsLogonProofSource +
  "\n'@\n";
