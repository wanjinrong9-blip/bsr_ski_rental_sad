# Ubuntu 24.04 单系统盘准备脚本

`bootstrap-system-disk.sh` 用于现有轻量实例的首次安装准备。只支持 Ubuntu 24.04、x64/arm64、`bsrski.cn` 及其子域名；不会创建业务账号或数据库、启用 BSR 服务/站点、申请证书、更改 DNS/防火墙，也不覆盖已有 BSR 路径。已有同域 Nginx 配置或 `bsr` 系统账号时会停止，供操作员检查；其他站点保留。

将脚本放到服务器私有管理员目录，先审阅，再执行：

```sh
bash bootstrap-system-disk.sh preflight --domain bsrski.cn
sudo bash bootstrap-system-disk.sh prepare --domain bsrski.cn --commit FULL_40_CHARACTER_COMMIT
```

将占位符换成已审阅的公开仓库完整提交 SHA，禁止用 `main` 代替。脚本固定从 `wanjinrong9-blip/bsr_ski_rental_sad` 获取该提交，代码放在 `/opt/bsr/releases/<SHA>`；`/opt/bsr/app` 指向该版本。代码为 root 所有，业务以无登录权限的 `bsr` 用户运行。项目没有第三方 npm 安装步骤。

Node 从 `nodejs.org` 的 `latest-v24.x` 官方发布清单选取并校验 SHA-256，安装在 `/opt/bsr/node`，不替换系统 Node。需要固定 Node 时加 `--node-version v24.x.y`。Ubuntu apt 安装 Nginx、Certbot 等包，使用 `--no-upgrade`；首次安装 Nginx 时临时 mask 阻止包脚本启动默认站点，安装后保持 Nginx 禁止开机启动再解除临时 mask；已有 Nginx 服务与管理员启动策略保留。准备后应人工检查服务状态；失败可能留下部分安装目录，应核对后处理，勿直接删除重跑。

渲染器生成的配置在 `/etc/bsr/generated`，目录 0700、文件 0600；复制的运行环境和代理密钥同为 0600。密钥由服务端密码学随机源生成，不输出。数据库位置为 `/var/lib/bsr/data/showcase.sqlite`，暂存备份为 `/var/lib/bsr/backups`。系统盘备份目录不替代异机备份。

准备成功后的操作顺序：

1. 在私有交互会话以 `bsr` 身份装载私有环境，运行 `/opt/bsr/node/bin/node tools/showcase-setup.mjs preflight`、`init`。原初始化工具要求 TTY 和不回显密码；本脚本不绕过它，也不使用本机 DEMO 数据。环境文件由 root 管理，须通过受控管理员环境传给 `bsr`，不能在聊天或日志中输出。为各角色建立独立演示账号，凭据私下交接。
2. 按 `system-disk-backup-runbook.md` 完成目标机备份、异机副本/独立恢复及容量验证。需使用本脚本的 `/opt/bsr/node/bin/node` 路径。
3. 核对备案、A/AAAA 解析与域名实际指向；仅在所需条件具备后开放 HTTP/HTTPS。不要发布不存在 IPv6 服务的 AAAA 记录。管理端 22 的变更须避免锁定访问。
4. 启用**本次的 HTTP 配置**后 `nginx -t`，再启动/重载 Nginx。脚本生成的是 `sites-available/bsr-http-bsrski.cn`；使用其他子域时文件名相应变化，先核对主配置确实包含 `sites-enabled/*`。不修改其他站点。
5. DNS 与 80 可达后取得证书（邮箱换成维护者真实邮箱，不在公开记录里保存）：

   ```sh
   sudo certbot certonly --webroot -w /var/lib/bsr-acme -d bsrski.cn -d www.bsrski.cn --email MAINTAINER_EMAIL --agree-tos --no-eff-email
   ```

   根域部署时 HTTP 同时覆盖根域与 `www`，证书必须包含二者 SAN；HTTPS 的独立 `www` 站点重定向到根域，根域严格代理逻辑保持不变。使用其他子域时只申请该子域证书。`/etc/bsr/tls/` 已有指向该域 `letsencrypt/live/` 的证书链接。证书成功前不能启用 HTTPS 配置；失败则检查 DNS、80 与 ACME 路径。续签 deploy hook 会先 `nginx -t` 再 reload；上线后核对 `certbot.timer`、`certbot renew --dry-run` 与证书到期监控。
6. 数据与恢复验证通过后，启用 `bsr-showcase-system-disk.service` 和自己的 `sites-available/bsr-https-bsrski.cn`，执行 `nginx -t` 并 reload。应用端口 4175 保持回环；不开放 SQLite 或 Node 内部端口。检查 `systemctl status`、HTTPS 健康检查、登录/退出、六角色和跨端订单、重启持久化。现有 HTTP 站点仅放行 ACME，其余请求重定向 HTTPS。
7. 网页通过后再改小程序 API 地址、配置合法 request/downloadFile 域名、上传和真机验收。真实微信身份所需 AppSecret、正式码与审核发布仍单独处理。

本脚本没有执行远程部署，不是升级/覆盖工具。升级应审阅新提交、先备份并生成新 release，确认迁移和回退再切换；不要用首次安装脚本覆盖运行实例。

## 命令助手中的一次性合成课程初始化

自有合成课程部署经授权后，可使用 `tools/initialize-aliyun-showcase.mjs --confirm-synthetic --recipient-key <RSA公钥绝对路径> --handoff-file <全新私有文件>`，由命令助手以既有私有环境启动；不在命令参数、输出或历史中填入口令。公钥要求 RSA ≥3072 位；私钥只留在操作员本机。此工具仅接受 `showcase`、`trusted-local-proxy`、`https://bsrski.cn` 和回环4175，拒绝已有库或已有交接文件，不能用于 candidate 或真实人员账号。

加密交接文件在数据库创建前独占写入0600并落盘，包含六个虚构角色的最终密码及仅供中断恢复的初始密码。使用随机 AES-256-GCM，AES密钥用 RSA-OAEP/SHA-256 包裹。解密时各二进制字段按base64读取，AAD为 `Buffer.from(JSON.stringify(envelope.metadata))`；不得改动metadata。工具输出只有成功状态、数量及SPKI公钥SHA-256指纹。失败保留交接文件/数据库供私下检查，退出非零，不自动覆盖、重置或继续启动服务。必须确认工具完整成功后才开放服务；以数据目录所有者运行，若使用root则需在启动前核验并调整生成数据的所有权。解密后的账号资料只保存至受控、Git忽略的本机私有目录。
