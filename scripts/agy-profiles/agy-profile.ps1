# Run Antigravity with one of several Google accounts.
# agy keeps a single session in Windows Credential Manager (target
# "gemini:antigravity"). Each profile's session is parked under
# "gemini-profile-<name>:antigravity" and swapped in before agy starts,
# then saved back on exit. Only one profile can run at a time on this PC.
param([Parameter(Mandatory = $true)][string]$Profile, [Parameter(ValueFromRemainingArguments = $true)]$AgyArgs)
$ErrorActionPreference = 'Stop'
if (-not ('AgyCred' -as [type])) {
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class AgyCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment;
    public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredReadW(string t, int type, int f, out IntPtr c);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredWriteW(ref CREDENTIAL c, int f);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredDeleteW(string t, int type, int f);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr c);
  public static byte[] Read(string target) {
    IntPtr p; if (!CredReadW(target, 1, 0, out p)) return null;
    try { var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      var b = new byte[c.CredentialBlobSize]; Marshal.Copy(c.CredentialBlob, b, 0, b.Length); return b; }
    finally { CredFree(p); } }
  public static void Write(string target, string user, byte[] blob) {
    var c = new CREDENTIAL { Type = 1, TargetName = target, UserName = user, Persist = 2, CredentialBlobSize = blob.Length };
    c.CredentialBlob = Marshal.AllocHGlobal(blob.Length);
    try { Marshal.Copy(blob, 0, c.CredentialBlob, blob.Length);
      if (!CredWriteW(ref c, 0)) throw new System.ComponentModel.Win32Exception(); }
    finally { Marshal.FreeHGlobal(c.CredentialBlob); } }
  public static void Delete(string target) { CredDeleteW(target, 1, 0); }
}
'@
}
$main = 'gemini:antigravity'; $user = 'antigravity'
$state = Join-Path $env:USERPROFILE '.agy-profiles'; New-Item -ItemType Directory -Force -Path $state | Out-Null
$activeFile = Join-Path $state 'active'
function Park([string]$name) { $b = [AgyCred]::Read($main); if ($b) { [AgyCred]::Write("gemini-profile-$($name):antigravity", $user, $b) } }
$active = if (Test-Path $activeFile) { (Get-Content $activeFile -Raw).Trim() } else { '' }
if ($active -ne $Profile) {
    if (Get-Process -Name agy -ErrorAction SilentlyContinue) {
        Write-Host "Antigravity ($active) is already open. Close it before opening $Profile."; exit 1
    }
    if ($active) { Park $active }
    $saved = [AgyCred]::Read("gemini-profile-$($Profile):antigravity")
    if ($saved) { [AgyCred]::Write($main, $user, $saved) }
    else { [AgyCred]::Delete($main); Write-Host "First time for profile '$Profile': sign in with its Google account." }
    Set-Content -Path $activeFile -Value $Profile -Encoding ascii
}
$agy = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
& $agy @AgyArgs
$code = $LASTEXITCODE
Park $Profile
exit $code
