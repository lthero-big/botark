# Stage 4B · Android 真机与隔离 Hub 验收

基线 `lthero-big/botark:main@7b46da9`，仅合成数据。下表均待机测。JVM 使用 Android 客户端代码、OkHttp 和真实 Node Hub，不能覆盖 Compose、系统 Keystore、证书链、安装器或手机断网。Hub 只提供路由回执，没有真实模型回复。禁止公网监听、隧道转发到公网、真实私聊及生产凭据。

## 从仓库根目录准备

使用 Linux/macOS、Node 22.22 或 24、JDK 17/21、Android SDK 35、已有独立测试 debug.keystore 和 USB 授权的空白测试设备。不要在装有正式版的设备上覆盖或卸载。先核对 [基线 CI](https://github.com/lthero-big/botark/actions/runs/51925392114) 的 SHA 和五项 completed/success，未满足就停止构建。首次使用需提前准备依赖和 SDK。JVM `LoopbackHubTest` 通过仓库内置的 `android/BotArk/app/src/test/loopback.mjs` 独立回环协议夹具运行（旧 `BOTARK_HUB_FIXTURE` / TS `hubPrototype` 已于 `RHEA-764` 退役）。

```bash
set -eu
test -s "$HOME/.android/debug.keystore"
(cd android/BotArk && ./gradlew :app:testDebugUnitTest :app:assembleDebug --no-daemon --max-workers=1 -Dorg.gradle.jvmargs="-Xmx1250m -XX:ActiveProcessorCount=2 -XX:+UseSerialGC")
apk=android/BotArk/app/build/outputs/apk/debug/app-debug.apk
"$ANDROID_HOME/build-tools/35.0.0/apksigner" verify --verbose --print-certs "$apk"
adb devices -l
```

核对 v2 为 true，检查 `android/BotArk/app/build/test-results/testDebugUnitTest/TEST-*.xml`，至少 112 例且失败、错误、跳过均为零，LoopbackHubTest 五例均执行。Debug 验签只用于本轮联调。

## 双 Hub 与 USB 回环（Rust Hub 唯一后端）

旧 `docs/verification/android-hubs.mjs`（依赖已退役的 TS `hubPrototype`）已于 `RHEA-764` 移除。真机 USB 回环验证请使用独立编译的 Rust `botark-hub` 二进制在随机临时目录启动隔离回环实例（严禁触碰 `/srv/botark-rust-hub-lab` 或公网端口 `18851/18852`）：

```bash
# 示例：启动隔离 Rust Hub 实例（分别使用独立临时 data-dir 与合成 master key）
BOTARK_HUB_ID=a BOTARK_HUB_MASTER_KEY="$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')" \
  botark-hub serve --host 127.0.0.1 --port 18741 --data-dir "$(mktemp -d)"
```

终端二从仓库根执行。Linux 用 ss，macOS 可用 `lsof -nP -iTCP:18741 -iTCP:18742 -sTCP:LISTEN`。确认仅有当前 Node 在 127.0.0.1 的两个端口监听。若有通配地址、已有同端口 reverse、设备身份不符或已装同包名，停止。只在专用测试机开启 USB 调试。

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

打开「同步 → 独立 Hub · 会话与连接」，依次填表，选隔离账号 → 添加或更新名称 → 测连 → 在终端一输入对应命令 → 填一次性配对码 → 验证并配对。断开后可继续添加。首次只选隔离，之后按第 4 项共享。HTTP 仅用于 Debug 回环，手机 127.0.0.1 通过 USB 指向电脑。

|别名|Hub ID|账号 ID|地址|终端一|
|---|---|---|---|---|
|A 工作|a|work|http://127.0.0.1:18741|a pair work|
|A 个人|a|home|http://127.0.0.1:18741|a pair home|
|B 工作|b|work|http://127.0.0.1:18742|b pair work|

## 可选私有 Overlay TLS 验证

仅限已有受控 WireGuard 实验网。示例要求本机 wg0 为 10.77.0.1，手机 10.77.0.2，防火墙只允许该设备从 wg0 到两个端口，无 NAT 转发、出口映射或公网入口。私有 DNS 的实验域名只解析到 10.77.0.1。预置 Android 系统信任、SAN 匹配的现有服务器证书链及对应密钥，普通用户可读，禁止新建签名密钥、安装不可信根或关闭校验。缺条件标阻塞。使用另一空白测试设备或全新测试快照，避免同一 Hub ID 沿用旧地址。保留终端一，另开 Bash 终端运行独立 nginx，不加载系统站点或重载现有服务。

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

用 ss 复核仅绑定指定私网 IP。手机改用 `https://<证书域名>:19741`、`https://<证书域名>:19742`，重做配对和推送。从获准设备检查 TLS 1.3 及完整证书链，TLS 1.2 握手必须失败。另用不在 SAN 中的私网 IP 测连，必须拒绝，失败时不输入配对码。关闭 VPN 后不可达。无实测时不能据 JVM TLS 配置断言证书链通过。

## 小屏逐项记录

设备/系统/API ____，提交/APK SHA-256 ____，日期/测试者 ____，网络 ____。记录物理 px、density 和逻辑宽度（px × 160 / density），分别覆盖 375、390 逻辑像素，可用 750×1334 和 780×1688、320 dpi 的空白 AVD。真机另记实际宽度。每项在默认和大字体、键盘打开、前后台切换下检查截断、可滚动、焦点和 TalkBack 标签。填通过/失败/阻塞、耗时、脱敏截图 ID。禁止截取配对码、授权头、票据、完整设备 ID 或加密存储。

|项|操作和通过条件|375|390|真机与证据|
|---|---|---|---|---|
|1 配对|先试 http://192.168.1.2、带 ?token=x 或 ?ticket=x 的地址，应在保存前拒绝。错误 Hub ID 测连阻断。按上表配对，另机复用已消费码失败。单列 Overlay 正反测结果。|待测|待测|待测|
|2 收发|A 工作打开 dm、group，各发唯一编号。前台见实时推送后终端一输入 `a send dm` 或 `a send group`。退后台再发两条，返回重连，无遗漏、重复、串房。与 liveResumeAndRevoke 游标回放对照。|待测|待测|待测|
|3 长文|A 工作 group 默认直接读到 a-end，折叠后退出并重开应用、重连同房仍折叠。展开全文再重进保持展开。B 同名房间不受影响。另测阅读设置自动折叠阈值。|待测|待测|待测|
|4 同名|隔离时 home 不见 work 私聊。两端账号分别输入空间 news 并确认共享，查看已授权 Bot。终端一仅一次 `a share`，刷新 shared，核对两个每日新闻推荐按 a/grok/work或home/daily 区分，分别 @、联系、委派，私聊仍隔离。home 前台打开 shared，输入 `a leave home`，应立即移除会话、待发并保留设备。重新确认共享后旧 grantId 仍 403。4403 与旧授权以 workspaceAndMembership 独立观察为准。|待测|待测|待测|
|5 切换|A 工作缓存 group，`a stop` 后发 A1，见待发及切换确认。B 工作同名房收发 B1、`b send group`，不得见 A1。先做第 8 项阻断，再 `a start`，A 重连两次仅一条 A1，待发归零且无 B1。|待测|待测|待测|
|6 节点|A 工作 group 选 Desktop、再单选 Grok、再混选。区分离线提示、云路由成功与已提交勿重发。通过 home 向 work 的离线 Desktop 单独委派验证提示。单目标 dispatch 的 503 EXECUTION_NODE_OFFLINE、routed_cloud 见 localNodeAndCloud，普通群消息可返回混合回执。|待测|待测|待测|
|7 撤销|用 `a devices` 核对 work 测试设备，前台打开房间后 `a revoke <deviceId>`，记录至清空耗时，重启应无该账号凭据、缓存、阅读选择、待发，B 保留。重新配对后断开、撤销、再重连，核对 HTTP 拒绝。4401、401 刷新与清理分别对照回环日志。最后执行下述存储恢复。|待测|待测|待测|
|8 更新|A1 待发时 `a block`，测连并重试，最低 9.0.0 阻断收发，缓存、待发保留。按第 5 项恢复。另按下节记录正式更新门禁。|待测|待测|待测|
|9 AC-7|逐个打开对话（私聊、附件、分享）、协作群（创建、成员、引用）、审批（详情、拒绝/同意确认）、同步（桌面配对、扫描、独立 Hub、阅读、更新）。逐项记录入口→动作→可见反馈→返回。无权限、缺合成桌面或不可用的调度/配额/实例分别记录原因，缺入口、无响应或占位按钮报缺陷，不能记通过。|待测|待测|待测|

### 破坏性恢复与安装门禁

仅在可丢弃测试快照中用已损坏密文或失效 Keystore 的故障样本冷启动。出现「安全存储无法解锁」先解锁重试，取消重置不应清数据；再选重置 → 删除并重新配对，验证全部本机账号清空、无明文回退、能用新码重连。若系统主密钥持续不可用或无故障样本，记录失败或阻塞。禁止破坏日用设备或导出密钥。

更新源固定为 fork 的 Releases 最新 `mobile-release.json`。先用 HubClientTest.releaseRejectsDebugChangedSignerDigestAndPackage 验证拒绝分支。正向需已有正式基线和同一固定发布证书的更高正式包，核对版本、包名、文件长度、sha256sum、apksigner 证书 SHA-256 与已安装包、清单及独立保管指纹一致。应用以已安装证书和清单比对。任何不符或 debug 包不得进入安装器。通过后只检查系统确认页并取消，验证数据保留。缺正式制品标阻塞，本轮不发布、不生成密钥、不以 Debug 代替。

### 收尾

终端一输入 `quit`，Overlay nginx 前台 Ctrl+C。仅移除本次建立的规则，复查监听已消失，断开测试设备，撤回 USB 调试授权。再次运行会产生全新 Hub 数据，使用干净快照重新配对。

```bash
adb reverse --remove tcp:18741
adb reverse --remove tcp:18742
adb reverse --list
```
