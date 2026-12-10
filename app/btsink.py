"""スマホの音をこの PC で鳴らす（Bluetooth の A2DP の受け側。Windows 10 2004 以降の AudioPlaybackConnection）。

Windows の機能（WinRT）は、Windows に入っている PowerShell から呼ぶ（署名のない部品を足さないため。スマートアプリコントロール対策）。
PowerShell を 1 つ裏で動かしたままにして、1 行ずつ命令を送る（つないだままにするには、つないだものを持ち続ける必要がある）。
音は Windows の既定の再生機器から直接出る（Kanade のイコライザー・音量は通らない）。

確かめ用：KANADE_TEST_BTSINK=1 で、PowerShell を使わない偽の機器（どんまのスマホ）にする。
"""
import base64
import json
import os
import subprocess
import threading

PS = r'''
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$ext = [System.WindowsRuntimeSystemExtensions].GetMethods()
$asTaskOp = ($ext | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
$asTaskAct = ($ext | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' })[0]
function Await-Op($op, [Type]$t) { $task = $asTaskOp.MakeGenericMethod($t).Invoke($null, @($op)); $task.Wait(-1) | Out-Null; $task.Result }
function Await-Act($a) { $task = $asTaskAct.Invoke($null, @($a)); $task.Wait(-1) | Out-Null }
[void][Windows.Media.Audio.AudioPlaybackConnection, Windows.Media.Audio, ContentType = WindowsRuntime]
[void][Windows.Devices.Enumeration.DeviceInformation, Windows.Devices.Enumeration, ContentType = WindowsRuntime]
$conns = @{}
function Out-Json($o) { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress -Depth 4)); [Console]::Out.Flush() }
function States() { $s = @{}; foreach ($k in @($conns.Keys)) { $s[$k] = [string]$conns[$k].State }; $s }
Out-Json @{ ok = $true; ready = $true }
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($line -eq $null -or $line -eq 'quit') { break }
  try {
    $cmd, $arg = $line.Split(' ', 2)
    if ($cmd -eq 'list') {
      $sel = [Windows.Media.Audio.AudioPlaybackConnection]::GetDeviceSelector()
      $devs = Await-Op ([Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync($sel)) ([Windows.Devices.Enumeration.DeviceInformationCollection])
      $list = @($devs | ForEach-Object { @{ id = $_.Id; name = $_.Name; enabled = $_.IsEnabled } })
      Out-Json @{ ok = $true; devices = $list; states = (States) }
    } elseif ($cmd -eq 'open') {
      $c = $conns[$arg]
      if ($c -eq $null) {
        $c = [Windows.Media.Audio.AudioPlaybackConnection]::TryCreateFromId($arg)
        if ($c -eq $null) { Out-Json @{ ok = $false; error = 'create' }; continue }
        $conns[$arg] = $c
        Await-Act ($c.StartAsync())
      }
      $r = Await-Op ($c.OpenAsync()) ([Windows.Media.Audio.AudioPlaybackConnectionOpenResult])
      Out-Json @{ ok = ([string]$r.Status -eq 'Success'); status = [string]$r.Status; states = (States) }
    } elseif ($cmd -eq 'close') {
      $c = $conns[$arg]
      if ($c -ne $null) { $c.Dispose(); $conns.Remove($arg) }
      Out-Json @{ ok = $true; states = (States) }
    } elseif ($cmd -eq 'states') {
      Out-Json @{ ok = $true; states = (States) }
    } else { Out-Json @{ ok = $false; error = 'unknown' } }
  } catch { Out-Json @{ ok = $false; error = $_.Exception.Message } }
}
foreach ($c in $conns.Values) { try { $c.Dispose() } catch {} }
'''

OPEN_ERRORS = {
    'RequestTimedOut': 'スマホから返事がありませんでした（スマホの Bluetooth がオンで、近くにあるか確かめてください）',
    'DeniedBySystem': 'Windows に断られました（Bluetooth の設定でこの機器を確かめてください）',
    'UnknownFailure': 'つなげませんでした',
}


class BtSink:
    def __init__(self):
        self.proc = None
        self.lock = threading.Lock()
        self.fake = bool(os.environ.get('KANADE_TEST_BTSINK'))
        self.fake_state = {}
        self.names = {}

    def _start(self):
        if self.proc and self.proc.poll() is None:
            return
        enc = base64.b64encode(PS.encode('utf-16-le')).decode()
        self.proc = subprocess.Popen(
            ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        first = self._read()
        if not first.get('ready'):
            raise RuntimeError(first.get('error') or 'PowerShell を始められませんでした')

    def _read(self):
        line = self.proc.stdout.readline()
        if not line:
            self.proc = None
            raise RuntimeError('PowerShell が止まりました（Windows 10 2004 より前では使えません）')
        return json.loads(line.decode('utf-8-sig'))

    def _cmd(self, line):
        with self.lock:
            self._start()
            self.proc.stdin.write((line + '\n').encode('utf-8'))
            self.proc.stdin.flush()
            return self._read()

    # ---------- 外から使う ----------

    def status(self):
        """{'devices': [{id, name, enabled, state}], 'error'}。state：Closed／Opened／''（つないでいない）"""
        if self.fake:
            devs = [{'id': 'BT#fake-phone', 'name': 'どんまのスマホ', 'enabled': True}]
            return {'devices': [{**d, 'state': self.fake_state.get(d['id'], '')} for d in devs], 'error': ''}
        try:
            r = self._cmd('list')
        except Exception as e:
            return {'devices': [], 'error': str(e)}
        if not r.get('ok'):
            return {'devices': [], 'error': r.get('error') or '機器の一覧を読めませんでした'}
        states = r.get('states') or {}
        devs = r.get('devices') or []
        if isinstance(devs, dict):   # ConvertTo-Json は 1 つだけだと並びにしない
            devs = [devs]
        for d in devs:
            self.names[d['id']] = d['name']
        return {'devices': [{**d, 'state': states.get(d['id'], '')} for d in devs], 'error': ''}

    def open(self, dev_id):
        if self.fake:
            self.fake_state[dev_id] = 'Opened'
            return {'ok': True}
        r = self._cmd('open ' + dev_id)
        if not r.get('ok'):
            msg = OPEN_ERRORS.get(r.get('status')) or r.get('error') or 'つなげませんでした'
            return {'ok': False, 'error': msg}
        return {'ok': True}

    def close(self, dev_id):
        if self.fake:
            self.fake_state.pop(dev_id, None)
            return {'ok': True}
        if not (self.proc and self.proc.poll() is None):
            return {'ok': True}
        self._cmd('close ' + dev_id)
        return {'ok': True}

    def shutdown(self):
        p, self.proc = self.proc, None
        if p and p.poll() is None:
            try:
                p.stdin.write(b'quit\n')
                p.stdin.flush()
                p.wait(3)
            except Exception:
                p.kill()


SINK = BtSink()
