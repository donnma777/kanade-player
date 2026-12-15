"""タスクトレイ（通知領域）のアイコン：✕ で閉じたら終わらずにしまう・押したら開く・右クリックのメニュー。
pywebview が使っている .NET の WinForms（NotifyIcon）で作るので、ほかに入れるものはない。
Kasane と Kanade で同じファイル（直したら両方に）。

使い方（app.py）：
    tray = Tray(win, 'Kasane', ICON, menu, close_to_tray=lambda: 設定)
    win.events.shown += tray.start
    win.events.closing += tray.on_closing   # しまうときは False（閉じない）
    menu() は開くたびに呼ばれ、[(文字, 動き, {'checked':…, 'enabled':…, 'bold':…}) か None（区切り）] を返す。
    動きは別のスレッドで動く（画面を止めない）。"""
import threading


class Tray:
    def __init__(self, win, title, icon, menu, close_to_tray=lambda: True, on_first_hide=None):
        self.win, self.title, self.icon, self.menu = win, title, icon, menu
        self.close_to_tray = close_to_tray
        self.on_first_hide = on_first_hide   # 初めてしまったとき（「トレイにしまいました」と知らせる）
        self.quitting = False
        self.ni = None
        self.tip = title

    # ---------- 作る・消す ----------
    def start(self):
        """窓が出たあと（shown）に呼ぶ。二度呼んでも 1 つだけ"""
        if self.ni is not None or self.win.native is None:
            return
        from System import Action
        try:
            self.win.native.Invoke(Action(self._create))
        except Exception as e:
            print('タスクトレイのアイコンを作れませんでした:', e)

    def _create(self):
        from System.Drawing import Icon
        from System.Windows.Forms import NotifyIcon, ContextMenuStrip, MouseButtons
        ni = NotifyIcon()
        ni.Icon = Icon(self.icon)
        ni.Text = self.tip[:63]
        menu = ContextMenuStrip()
        menu.Opening += lambda s, e: self._fill(menu)
        ni.ContextMenuStrip = menu
        ni.MouseClick += lambda s, e: self.open() if e.Button == MouseButtons.Left else None
        ni.Visible = True
        self.ni = ni
        try:   # Windows のサインアウト・シャットダウンでは、しまわずに終わる（止めてしまわないように）
            from Microsoft.Win32 import SystemEvents
            SystemEvents.SessionEnding += lambda s, e: setattr(self, 'quitting', True)
        except Exception:
            pass

    def _fill(self, menu):
        from System.Drawing import Font, FontStyle
        from System.Windows.Forms import ToolStripMenuItem, ToolStripSeparator
        menu.Items.Clear()
        try:
            items = self.menu() or []
        except Exception as e:
            print('トレイのメニュー:', e)
            items = []
        for it in items + [None, ('終了', self.quit, {})]:
            if it is None:
                if menu.Items.Count and not isinstance(menu.Items[menu.Items.Count - 1], ToolStripSeparator):
                    menu.Items.Add(ToolStripSeparator())
                continue
            text, act, opt = (list(it) + [{}])[:3]
            mi = ToolStripMenuItem(str(text).replace('&', '&&'))   # & は下線の印にされるので
            mi.Checked = bool(opt.get('checked'))
            mi.Enabled = opt.get('enabled', True) is not False and act is not None
            if opt.get('bold'):
                mi.Font = Font(mi.Font, FontStyle.Bold)
            if act is not None:
                mi.Click += (lambda a: lambda s, e: threading.Thread(target=a, daemon=True).start())(act)
            menu.Items.Add(mi)

    def dispose(self):
        ni, self.ni = self.ni, None
        if ni is None:
            return

        def run():
            ni.Visible = False
            ni.Dispose()
        try:
            from System import Action
            if self.win.native is not None and self.win.native.InvokeRequired:
                self.win.native.Invoke(Action(run))
            else:
                run()
        except Exception:
            pass

    # ---------- 動き ----------
    def set_tip(self, text):
        """アイコンに乗せたときの文字（63 文字まで）"""
        self.tip = (text or self.title)[:63]
        ni = self.ni
        if ni is None or self.win.native is None:
            return
        from System import Action

        def run():
            if self.ni is not None:
                self.ni.Text = self.tip
        try:
            self.win.native.BeginInvoke(Action(run))
        except Exception:
            pass

    def notify(self, text, title=None):
        """トレイから知らせる（Windows の通知）"""
        if self.ni is None or self.win.native is None:
            return
        from System import Action
        from System.Windows.Forms import ToolTipIcon

        def run():
            if self.ni is not None:
                self.ni.ShowBalloonTip(5000, title or self.title, text, ToolTipIcon.Info)
        try:
            self.win.native.BeginInvoke(Action(run))
        except Exception:
            pass

    def open(self):
        """しまってある・最小化してある窓を出して前に"""
        if self.win.native is None:
            return
        from System import Action

        def run():
            from System.Windows.Forms import FormWindowState
            f = self.win.native
            if not f.Visible:
                f.Show()
            if f.WindowState == FormWindowState.Minimized:
                f.WindowState = FormWindowState.Normal
            f.Activate()
            f.TopMost = True   # 前に出すための小技
            f.TopMost = False
        try:
            self.win.native.Invoke(Action(run))
        except Exception as e:
            print('開けませんでした:', e)

    def hide(self):
        if self.win.native is None:
            return
        from System import Action
        try:
            self.win.native.Invoke(Action(self.win.native.Hide))
        except Exception as e:
            print('しまえませんでした:', e)

    def hidden(self):
        f = self.win.native
        return f is not None and not f.Visible

    def quit(self):
        self.quitting = True
        self.dispose()
        try:
            self.win.destroy()
        except Exception as e:
            print('終われませんでした:', e)

    def on_closing(self):
        """✕ のとき（画面のスレッドで呼ばれる）。しまうなら False を返して閉じない"""
        if self.quitting or self.ni is None or not self.close_to_tray():
            self.dispose()
            return None
        self.win.native.Hide()
        if self.on_first_hide:
            threading.Thread(target=self.on_first_hide, daemon=True).start()
        return False
