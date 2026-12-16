# 진행자가 보낸 마우스/키보드 입력을 Windows에 전달합니다. (참가자가 허락했을 때만 실행됩니다)
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class Inp {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT { public uint type; public KEYBDINPUT ki; public int pad1; public int pad2; }
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
  public static void Unicode(string s) {
    foreach (char c in s) {
      INPUT[] list = new INPUT[2];
      list[0].type = 1; list[0].ki = new KEYBDINPUT { wVk = 0, wScan = c, dwFlags = 0x0004, time = 0, dwExtraInfo = IntPtr.Zero };
      list[1].type = 1; list[1].ki = new KEYBDINPUT { wVk = 0, wScan = c, dwFlags = 0x0004 | 0x0002, time = 0, dwExtraInfo = IntPtr.Zero };
      SendInput(2, list, Marshal.SizeOf(typeof(INPUT)));
    }
  }
}
"@
$down = @{ 0 = 0x0002; 1 = 0x0020; 2 = 0x0008 }
$up   = @{ 0 = 0x0004; 1 = 0x0040; 2 = 0x0010 }
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  try {
    $m = $line | ConvertFrom-Json
    switch ($m.t) {
      'move'  { [Inp]::SetCursorPos([int]$m.x, [int]$m.y) }
      'btn'   { $f = if ($m.down) { $down[[int]$m.b] } else { $up[[int]$m.b] }
                if ($f) { [Inp]::mouse_event([uint32]$f, 0, 0, 0, [UIntPtr]::Zero) } }
      'wheel' { [Inp]::mouse_event(0x0800, 0, 0, [int]$m.d, [UIntPtr]::Zero) }
      'key'   { [Inp]::keybd_event([byte]$m.vk, 0, [uint32]$(if ($m.down) { 0 } else { 2 }), [UIntPtr]::Zero) }
      'text'  { [Inp]::Unicode([string]$m.s) }
    }
  } catch { }
}
