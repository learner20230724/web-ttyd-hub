# 复制粘贴与历史输出 / Clipboard and scrollback

## Files in a Codex conversation

Copy one or more files in the file manager, then paste in the conversation input. On mobile, long-press the input and choose Paste. Review the filenames, write your instructions and send. When the source app copies only a name or link, it pastes as text. The upload button and paste share the same limits of 100 MB per ordinary file and 20 ordinary files per message.

## Desktop

In a Codex session, paste text or a screenshot from the page and press Enter to send. If the image is still uploading, Enter submits once it has been attached. In the Answer input, Shift+Enter inserts a new line. For an ordinary shell, click inside the terminal before pasting. Select text and use the browser Copy action. Common shortcuts: Ctrl+Shift+C / Ctrl+Shift+V (Windows/Linux), Cmd+C / Cmd+V (macOS). Browser and OS shortcuts differ. Ctrl+C without a selection normally interrupts the running program. This fork has no custom copy button or clipboard synchronization service.

## tmux 鼠标抢占

以运行 Hub 的同一系统用户执行：

```bash
tmux source-file /path/to/web-ttyd-hub/deploy/tmux.conf
```

如果提示没有 tmux server，先创建一个 Hub 会话。将示例三条设置合并到该用户的 `~/.tmux.conf` 可在以后启动时加载，不要覆盖已有配置。这是用户级设置，会影响该用户其他 tmux 会话；需要 tmux 鼠标操作时可以不应用。

- `mouse off`：避免 tmux 捕获拖选。应用自身启用鼠标时，可尝试 Shift+拖选，具体取决于浏览器。
- `history-limit 20000`：设置新建窗格的历史上限，不能找回已丢弃输出。
- `set-clipboard on`：启用 tmux 终端剪贴板交互，系统剪贴板写入仍依赖终端支持与浏览器权限。

This optional user-wide profile disables tmux mouse capture, raises history for new panes and enables terminal clipboard integration. It cannot bypass browser permissions.

## 原生终端滚动

桌面在 xterm.js 内直接上下滚动，没有独立历史面板，不切换 tmux copy mode。上翻时保留阅读位置，新输出继续进入缓冲；打字或粘贴回到底部，支持中文输入法。选择文字后 Ctrl+C/Cmd+C 复制纯文字，没有选择时 Ctrl+C 仍是中断。多行粘贴由 tmux 按应用当前的括号粘贴模式处理，不额外提交回车。

浏览器保留最多 20,000 行回滚；重连从 tmux 恢复仍保留的历史与颜色。丢弃、清屏覆盖、进程结束前未保留的内容无法重建，长期日志应写入文件。桌面 Codex 的「全文」开启当前会话的鼠标模式，滚轮可查看较早的执行记录。需要复制时，Windows 和 Linux 按住 Shift 拖选，再按 Ctrl+C。Mac 按住 ⌥ Option 拖选，再按 ⌘ Command+C。普通终端继续使用浏览器的本地滚动和拖选。

## 手机与故障排查

尝试长按菜单或软键盘剪贴板入口；系统/浏览器行为不一致。检查终端焦点、剪贴板权限、HTTPS 和快捷键拦截。没有跨设备剪贴板同步，也不保证所有移动浏览器支持同样的选择操作。

References: [official ttyd](https://github.com/tsl0922/ttyd), [client options](https://github.com/tsl0922/ttyd/wiki/Client-Options).
