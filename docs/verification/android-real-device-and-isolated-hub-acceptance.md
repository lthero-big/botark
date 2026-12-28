# Stage 4B · Android 真机与隔离 Rust Hub 验收

> **后端状态（`RHEA-764`）**：旧独立 TS Hub（`18842`）及依赖 `src/main/hubPrototype` 的交互脚本 `docs/verification/android-hubs.mjs` 已正式退役。当前唯一后端为 **Rust Hub（`rust/botark-hub`）**。

仅使用合成数据，禁止公网监听、隧道转发到公网、真实私聊及生产凭据。JVM 单元测试不能替代真机的 Compose 渲染、系统 Keystore、证书链、安装器与真实断网恢复验证。

## 从仓库根目录准备

使用 Linux/macOS、Node 22.22 或 24、JDK 17/21、Android SDK 35、已有独立测试 debug.keystore 和 USB 授权的空白测试设备。不要在装有正式版的设备上覆盖或卸载。首次使用需提前准备依赖和 SDK。

- JVM `LoopbackHubTest` 通过仓库内置的自包含回环协议夹具 `android/BotArk/app/src/test/loopback.mjs` 运行（不再依赖已退役的 `BOTARK_HUB_FIXTURE` / `src/main/hubPrototype`）。
- JVM `OAuthWireRegressionTest` 支持设置 `BOTARK_RUST_HUB_BIN=/path/to/botark-hub` 直连真实编译的 Rust Hub 二进制执行端到端协议验证（CI `Rust Hub Verify` 强制执行）。

```bash
set -eu
test -s "$HOME/.android/debug.keystore"
(cd android/BotArk && ./gradlew :app:testDebugUnitTest :app:assembleDebug --no-daemon --max-workers=1 -Dorg.gradle.jvmargs="-Xmx1250m -XX:ActiveProcessorCount=2 -XX:+UseSerialGC")
apk=android/BotArk/app/build/outputs/apk/debug/app-debug.apk
"$ANDROID_HOME/build-tools/35.0.0/apksigner" verify --verbose --print-certs "$apk"
adb devices -l
```

核对 v2 为 true，检查 `android/BotArk/app/build/test-results/testDebugUnitTest/TEST-*.xml`，确认全部用例通过、失败/错误/跳过均为零，`LoopbackHubTest` 全部用例均已执行。Debug 验签只用于本轮联调。

## 隔离 Rust Hub 与 USB 回环

> **交互式双 Hub CLI 说明**：旧 `docs/verification/android-hubs.mjs` 提供的 stdin REPL（如 `a pair work`、`a share`、`a revoke`、`quit`）已随 TS Hub 退役移除；`botark-hub serve` 为标准无 stdin REPL 的守护进程，全部控制操作通过标准 Rust Hub REST/Admin API（或直接启停进程）执行。如需一键交互式双 Hub 编排脚手架，将在后续基于 Rust Hub API 单独补齐，本手册不虚构任何不存在的 stdin 命令。

在独立临时目录启动两个隔离的 Rust `botark-hub` 实例（分别绑定 `127.0.0.1:18741` 与 `127.0.0.1:18742`，**严禁触碰 `/srv/botark-rust-hub-lab` 或现网端口 `18851/18852`**）：

```bash
# 终端一（实例 A：127.0.0.1:18741，随机临时目录 + 合成密钥）
LAB_A="$(mktemp -d)" && chmod 0700 "$LAB_A"
KEY_A="$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
BOOT_A="synth_boot_a_$(openssl rand -hex 12)"
BOTARK_HUB_ID=a BOTARK_HUB_MASTER_KEY="$KEY_A" BOTARK_HUB_BOOTSTRAP_TOKEN="$BOOT_A" \
  BOTARK_SEED_USERNAME=work_tester BOTARK_SEED_PASSWORD="SynthPassA!$(openssl rand -hex 4)" \
  botark-hub serve --host 127.0.0.1 --port 18741 --data-dir "$LAB_A/data"

# 终端二（实例 B：127.0.0.1:18742，随机临时目录 + 合成密钥）
LAB_B="$(mktemp -d)" && chmod 0700 "$LAB_B"
KEY_B="$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
BOOT_B="synth_boot_b_$(openssl rand -hex 12)"
BOTARK_HUB_ID=b BOTARK_HUB_MASTER_KEY="$KEY_B" BOTARK_HUB_BOOTSTRAP_TOKEN="$BOOT_B" \
  BOTARK_SEED_USERNAME=work_tester BOTARK_SEED_PASSWORD="SynthPassB!$(openssl rand -hex 4)" \
  botark-hub serve --host 127.0.0.1 --port 18742 --data-dir "$LAB_B/data"
```

在控制终端执行核对。Linux 用 `ss`，macOS 可用 `lsof -nP -iTCP:18741 -iTCP:18742 -sTCP:LISTEN`，确认仅有上述两个 `botark-hub` 进程在 `127.0.0.1` 监听且 `/api/hub/v1/health` 返回 `"runtime":"rust"`。若有通配地址、已有同端口 reverse、设备身份不符或已装同包名，立即停止。只在专用测试机开启 USB 调试。

```bash
ss -ltnp '( sport = :18741 or sport = :18742 )'
for p in 18741 18742; do curl --noproxy '*' -fsS "http://127.0.0.1:$p/api/hub/v1/health"; done
export ANDROID_SERIAL='替换为测试机序列号'
adb reverse --list
adb shell pm list packages com.qybaihe.botark
adb shell wm size
adb shell wm density
adb shell settings get system font_scale
```

```bash
set -e
adb install android/BotArk/app/build/outputs/apk/debug/app-debug.apk
adb reverse --no-rebind tcp:18741 tcp:18741
adb reverse --no-rebind tcp:18742 tcp:18742
adb reverse --list
adb shell am start -n com.qybaihe.botark/.MainActivity
```

打开「同步 → 独立 Hub · 会话与连接」，添加隔离实例 `http://127.0.0.1:18741`（Hub ID `a`）与 `http://127.0.0.1:18742`（Hub ID `b`），测连确认 `runtime=rust`，使用上述合成账号登录（`POST /api/hub/v1/auth/login`），或以 `BOTARK_SEED_USERNAME` 登录后获取的管理员设备 Bearer Token 调用 `POST /api/hub/v1/pairing/challenges` 签发一次性配对码后完成配对。HTTP 仅用于 Debug USB 回环，手机 `127.0.0.1` 通过 `adb reverse` 指向电脑。

|别名|Hub ID|地址|接入方式|
|---|---|---|---|
|A 工作|a|http://127.0.0.1:18741|合成账号密码登录或 `POST /api/hub/v1/pairing/challenges` 一次性配对码|
|A 个人|a|http://127.0.0.1:18741|经 `POST /api/hub/v1/auth/register`（Bootstrap/邀请）创建的第二个合成账号|
|B 工作|b|http://127.0.0.1:18742|实例 B 合成账号密码登录或一次性配对码|

## 可选私有 Overlay TLS 验证

仅限已有受控 WireGuard 实验网。示例要求本机 wg0 为 10.77.0.1，手机 10.77.0.2，防火墙只允许该设备从 wg0 到两个端口，无 NAT 转发、出口映射或公网入口。私有 DNS 的实验域名只解析到 10.77.0.1。预置 Android 系统信任、SAN 匹配的现有服务器证书链及对应密钥，普通用户可读，禁止新建签名密钥、安装不可信根或关闭校验。缺条件标阻塞。使用另一空白测试设备或全新测试快照，避免同一 Hub ID 沿用旧地址。保留上述 `botark-hub` 终端，另开 Bash 终端运行独立 nginx，不加载系统站点或重载现有服务。

```bash
set -eu
ip -4 addr show dev wg0 | grep -F '10.77.0.1/'
lab=$(mktemp -d)
mkdir "$lab/logs"
cd "$lab"
cat > nginx.conf <<'NGINX'
pid nginx.pid;
error_log stderr warn;
events {}
http {
  access_log off;
  ssl_protocols TLSv1.3;
  ssl_certificate /etc/botark-lab/fullchain.pem;
  ssl_certificate_key /etc/botark-lab/server.key;
  allow 10.77.0.2;
  deny all;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  server { listen 10.77.0.1:19741 ssl; location /api/hub/ { proxy_pass http://127.0.0.1:18741; } }
  server { listen 10.77.0.1:19742 ssl; location /api/hub/ { proxy_pass http://127.0.0.1:18742; } }
}
NGINX
nginx -p "$lab/" -c nginx.conf -t
nginx -p "$lab/" -c nginx.conf -g 'daemon off;'
```

用 ss 复核仅绑定指定私网 IP。手机改用 `https://<证书域名>:19741`、`https://<证书域名>:19742`，重做配对/登录和推送。从获准设备检查 TLS 1.3 及完整证书链，TLS 1.2 握手必须失败。另用不在 SAN 中的私网 IP 测连，必须拒绝，失败时不输入凭据。关闭 VPN 后不可达。无实测时不能据 JVM TLS 配置断言证书链通过。

## 小屏逐项记录

设备/系统/API ____，提交/APK SHA-256 ____，日期/测试者 ____，网络 ____。记录物理 px、density 和逻辑宽度（px × 160 / density），分别覆盖 375、390 逻辑像素，可用 750×1334 和 780×1688、320 dpi 的空白 AVD。真机另记实际宽度。每项在默认和大字体、键盘打开、前后台切换下检查截断、可滚动、焦点和 TalkBack 标签。填通过/失败/阻塞、耗时、脱敏截图 ID。禁止截取配对码、授权头、票据、完整设备 ID 或加密存储。

|项|操作和通过条件|375|390|真机与证据|
|---|---|---|---|---|
|1 配对/登录|先试 `http://192.168.1.2`、带 `?token=x` 或 `?ticket=x` 的地址，应在保存前拒绝。错误 Hub ID 测连阻断。按上表完成登录或一次性配对，复用已消费配对码失败。单列 Overlay 正反测结果。|待测|待测|待测|
|2 收发|A 工作打开 DM 与群聊各发唯一编号；经另一客户端或 REST API `POST /api/hub/v1/conversations/:id/messages` 推送新消息验证实时接收。退后台再发两条，返回重连，无遗漏、重复、串房。|待测|待测|待测|
|3 长文|A 工作群聊发送超长合成文本，验证默认展开、折叠后冷启动重连仍保持折叠，重新展开后保持展开；实例 B 同名房间不受影响。另测阅读设置自动折叠阈值。|待测|待测|待测|
|4 同名与工作区隔离|隔离模式下 A 个人不可见 A 工作私聊与未共享本地 Bot。两端分别通过 Rust Hub 工作区邀请/成员 API 加入同一工作区后验证同名 Bot 按 4 元组区分与选择性共享；退出工作区（`POST /api/hub/v1/workspace/membership` 切回 `isolated_account`）后立即移除共享会话并使旧授权失效（403/4403）。|待测|待测|待测|
|5 切换与断线恢复|A 工作缓存群聊，在终端一按 `Ctrl+C` 停止实例 A 后发送 A1，见待发队列及切换确认。切至实例 B 收发 B1，不得见 A1。重拉实例 A（复用同一 `$LAB_A/data`），重连后 A1 仅落盘一条、待发归零且无 B1。|待测|待测|待测|
|6 节点与离线提示|A 工作群聊分别测试在线云端 Bot、离线本地执行节点与混合目标，核验 `503 EXECUTION_NODE_OFFLINE` 与云端路由回执清晰区分且不重复发送。|待测|待测|待测|
|7 设备撤销|通过 `GET /api/hub/v1/auth/devices` 查到测试设备 ID，前台打开房间后调用 `POST /api/hub/v1/auth/devices/:deviceId/revoke` 撤权，记录至本地清空耗时；冷启动确认该账号凭据、缓存、阅读选择与待发全部清空且实例 B 保留。断线后撤权再重连确认 HTTP 401 拒绝。|待测|待测|待测|
|8 版本下限阻断|验证客户端版本低于服务端 `minClientVersion` 时的阻断提示与缓存/待发保留（JVM 自动化由 `LoopbackHubTest.dualHubRestartRefreshAndHttpRevocation` 覆盖；真机另按下节核验正式更新门禁）。|待测|待测|待测|
|9 AC-7|逐个打开对话（私聊、附件、分享）、协作群（创建、成员、引用）、审批（详情、拒绝/同意确认）、同步（桌面配对、扫描、独立 Hub、阅读、更新）。逐项记录入口→动作→可见反馈→返回。无权限、缺合成桌面或不可用的调度/配额/实例分别记录原因，缺入口、无响应或占位按钮报缺陷，不能记通过。|待测|待测|待测|

### 破坏性恢复与安装门禁

仅在可丢弃测试快照中用已损坏密文或失效 Keystore 的故障样本冷启动。出现「安全存储无法解锁」先解锁重试，取消重置不应清数据；再选重置 → 删除并重新配对，验证全部本机账号清空、无明文回退、能用新凭据重连。若系统主密钥持续不可用或无故障样本，记录失败或阻塞。禁止破坏日用设备或导出密钥。

更新源固定为 fork 的 Releases 最新 `mobile-release.json`。先用 `HubClientTest.releaseRejectsDebugChangedSignerDigestAndPackage` 验证拒绝分支。正向需已有正式基线和同一固定发布证书的更高正式包，核对版本、包名、文件长度、`sha256sum`、`apksigner` 证书 SHA-256 与已安装包、清单及独立保管指纹一致。应用以已安装证书和清单比对。任何不符或 debug 包不得进入安装器。通过后只检查系统确认页并取消，验证数据保留。缺正式制品标阻塞，本轮不发布、不生成密钥、不以 Debug 代替。

### 收尾

在两个 `botark-hub` 终端与可选 Overlay nginx 终端分别按 `Ctrl+C` 停止进程，删除本次创建的临时目录 `"$LAB_A"` / `"$LAB_B"`（绝不触碰 `/srv/botark-rust-hub-lab`），移除 `adb reverse` 规则，复查监听已消失，断开测试设备并撤回 USB 调试授权。

```bash
rm -rf "$LAB_A" "$LAB_B"
adb reverse --remove tcp:18741
adb reverse --remove tcp:18742
adb reverse --list
```
