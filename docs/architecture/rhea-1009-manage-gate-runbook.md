# RHEA-1009 远程管理闸门操作手册

远程管理默认关闭。打开它属于部署动作，须先获得批准。本手册写给操作服务器的人。

## 状态放在哪里

| 目录 | 谁能写 | 内容 | 整机重启后 |
|---|---|---|---|
| `/srv/botark-rust-hub-lab/manage` | Hub | 授权表、副本、操作记录、审计 | 保留 |
| `/var/lib/botark-rust-hub`（锚点） | Hub | 授权表的最新版本号与摘要 | 保留 |
| `/run/botark-rust-hub`（水位） | Hub 只能更新，由操作员建立 | 本次开机以来的最新版本与操作索引 | 清空 |
| `/run/botark-rust-hub-permit`（许可） | 只有 root | 绑定本次开机 `boot_id` 的许可 | 清空 |

原有数据目录只多了 `security-state.json` 里的一个计数 `manageFence`。`backup.sh`、会话导出和存储迁移都不包含上面四个目录，这是有意的：旧授权不应随备份回来。

## 命令

以 root 在终端里运行 `scripts/rust-hub-lab/manage-gate.sh <动作>`，按提示输入整句确认。**不要放进开机脚本、定时器或 unit**：它的作用就是让人回答“有没有恢复过旧数据”，自动执行等于没有闸门。

| 动作 | 什么时候用 | Hub |
|---|---|---|
| `confirm` | 正常重启机器之后，且确定没有恢复过任何磁盘、目录或虚拟机快照 | 运行中即可 |
| `reset` | 首次启用；任何恢复之后；拿不准时 | 先停止 |
| `release-damaged` | `reset` 之后仍有认不出目标的损坏操作 | 先停止 |
| `purge` | 退回不认识远程管理的旧版本之前 | 先停止 |

只重启 Hub 进程不需要任何操作。

## 首次启用

1. 建立专用用户并移交目录。Hub 不能以 root 运行，否则它能自己写许可，管理功能会拒绝打开。

   ```bash
   systemctl stop botark-rust-hub-lab
   useradd --system --no-create-home --shell /usr/sbin/nologin botark-hub
   install -d -m 0700 -o botark-hub -g botark-hub /srv/botark-rust-hub-lab/manage
   chown -R botark-hub:botark-hub /srv/botark-rust-hub-lab/data /srv/botark-rust-hub-lab/logs
   ```

2. 安装新的服务模板，执行 `systemctl daemon-reload`。
3. 在 `/srv/botark-rust-hub-lab/env` 中加入 `BOTARK_HUB_MANAGE_ENABLED=true`。它优先于模板里的 `false`。
4. 启动再停止一次 Hub，让 systemd 建好 `/var/lib` 与 `/run` 下的目录。
5. `manage-gate.sh reset`，启动 Hub，`manage-gate.sh confirm`。
6. 在 Mac 上**先退出再登录**，然后逐个允许 Bot。重置之前的登录不能授权；不先退出，旧登录会继续占用这台 Mac 的节点，新登录上报节点会得到 403。

## 正常重启机器之后

聊天立即可用，远程管理停在 `manage_awaiting_confirmation`。确认没有恢复过旧数据后运行 `manage-gate.sh confirm`。原授权继续有效；重启前没有结果的操作显示为“结果未知”，并继续锁住对应目标。

## 恢复备份之后

用 `restore.sh <备份> <数据目录> --env-file <env>`。它在写入第一个文件之前放下锁定标记，恢复后强制重置；中途失败则一直锁定，直到 `reset` 成功。随后启动 Hub、`confirm`、Mac 退出后重新登录、重新允许、重建副本。

不经 `restore.sh` 直接拷回文件或回滚整台虚拟机时，必须运行 `reset`，不能运行 `confirm`。**这是唯一依赖人如实回答的地方**：三个目录一起回滚并且重启过机器时，磁盘内容前后一致，程序无法自己发现。

## 状态码

| `status` 返回的 `code` | 含义 | 处理 |
|---|---|---|
| （无） | 已打开 | |
| `manage_not_initialized` | 从未建立 | 首次启用 |
| `manage_awaiting_confirmation` | 等待本次开机的确认 | `confirm`，恢复过则 `reset` |
| `manage_locked` | 发现回滚、缺失、损坏或未完成的恢复 | 停止 Hub，`reset` |
| `manage_relogin_required` | 重置后 Mac 还没有重新登录 | 在 Mac 上退出后重新登录 |

## 已知限制

- 重置清除授权和副本，但不清除未完成操作的目标锁：平台可能已经执行。先在平台上核对，再在 Mac 上核实或释放。
- 只支持 `encrypted-files` 存储。SQLite 后端下管理功能保持关闭。
- 只有以 Mac 身份登录的设备能接管节点和授权，浏览器、手机及其他平台自称 Mac 会被拒绝。平台是设备登录时自己申报的，Hub 无法证明硬件：知道账号密码的人仍可以自称 Mac 重新登录，但旧登录还有效时抢不走节点，接管后也得不到任何旧授权或旧副本。
- 能取得 root 的人可以绕过闸门；它防的是旧数据回来和 Hub 进程自行开门。

## 如何验证

- `cargo test --test rhea_1009_manage_revocation --test rhea_1009_manage_recovery --test rhea_1009_manage_load --test rhea_1009_manage_privacy`
- `cargo test --test rhea_1009_manage_load load_report -- --exact --ignored`：写盘量与内存报告
- `tests/rust-hub-compat/manage-sandbox-check.sh`：在 GitHub 临时机器上按模板原样安装服务，用真实 systemd 验证受限身份不能新建、修改、删除或替换许可。它拒绝在其他机器上运行。
