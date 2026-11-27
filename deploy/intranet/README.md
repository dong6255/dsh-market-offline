# 内网插件市场

内网版市场（`dshmarket-intranet`）默认通过 **dsh-admin-service** 的 HTTP 接口读取目录、下载插件包。数据库和对象存储的凭据全部留在服务端，桌面端只需要一个不涉密的服务地址，开箱即用。点击「安装」后，市场从服务下载 `.tgz`，核对 SHA-256、包名和版本，再安装到当前配置。浏览器只接收目录展示信息。

内网版**永远不会回退到公开目录**：即使服务不可达，也只报内网错误，不会访问 awesome-dsh-plugin.com 或 npmjs.org。离线机器上看到外网地址的报错，说明运行的是官方 `dshmarket` 或旧构建，请换装本仓库的内网版。

## 架构

```
桌面市场 ──HTTP──> dsh-admin-service ──JDBC──> MySQL (dsh_market.market_plugins)
                          └────────S3────────> MinIO (dsh-market-plugins 桶)
```

- 目录接口 `GET /api/market/catalog`：返回启用的插件行，含服务端解析出的对象键 `object`；**不下发** MinIO 地址。
- 下载接口 `GET /api/market/package?name=<包名>&version=<版本>`：服务端从 MinIO 流式转发 `.tgz`。
- 两个接口在内网开放，与 `/api/health` 一致，不加鉴权。
- 市场默认服务地址 `http://10.78.52.124:18080`，可用 `DSH_MARKET_ADMIN_URL` 覆盖（环境变量或 `intranet.env`）。地址必须是纯 origin（`http://主机:端口`，不带路径）。

## 管理服务（dsh-admin-service）

服务位于 `deepseek-harness/examples/dsh-admin-service`（Spring Boot 3.4 / Java 17）。市场相关配置在 `application-pro.yml` 的 `dsh.market` 段，均可用环境变量覆盖：

| 配置 | 环境变量 | 默认 |
|---|---|---|
| `dsh.market.catalog-database` | `DSH_MARKET_DB_NAME` | `dsh_market` |
| `dsh.market.minio.endpoint` | `DSH_MARKET_MINIO_ENDPOINT` | `http://29.2.16.132:8000` |
| `dsh.market.minio.bucket` | `DSH_MARKET_MINIO_BUCKET` | `dsh-market-plugins` |
| `dsh.market.minio.access-key` | `DSH_MARKET_MINIO_ACCESS_KEY` | `dsh-market-reader` |
| `dsh.market.minio.secret-key` | `DSH_MARKET_MINIO_SECRET_KEY` | （见配置文件） |
| `dsh.market.minio.region` | `DSH_MARKET_MINIO_REGION` | `us-east-1` |

要点：

- 目录表在独立库 `dsh_market`，服务通过账号数据源**跨库查询**，因此服务使用的数据库账号需要对 `dsh_market.market_plugins` 有 `SELECT` 权限（root 默认有；建议改用只读账号）。
- 在 `dsh_market` 库执行 [schema.sql](schema.sql) 建表。
- MinIO 桶 `dsh-market-plugins` 存放插件包，服务账号需要 `s3:GetObject`（资源 `arn:aws:s3:::dsh-market-plugins/*`）。发布插件用独立写入账号。
- 行的 `package_url` 必须与服务配置的 MinIO endpoint+桶一致，服务端据此解析对象键；不一致的行会被跳过。
- 服务端口默认 `18080`（`DSH_ADMIN_PORT`）。部署后把市场默认地址或 `DSH_MARKET_ADMIN_URL` 指向它。

## 桌面端

默认无需任何配置：装好内网市场包即可，市场会调用默认服务地址。要改地址，把 `DSH_MARKET_ADMIN_URL=http://<服务地址>:18080` 写进 DSH 数据目录下的 `dsh-market/intranet.env`（Windows 默认 `%USERPROFILE%\.dsh\dsh-market\intranet.env`），或设为环境变量；启动环境中的同名设置优先。

同一个 `intranet.env` 文件也可以设置市场名称和页头说明：

```dotenv
DSH_MARKET_TITLE="辽宁公安插件市场"
DSH_MARKET_SUBTITLE="浏览和安装单位内部插件。"
```

名称用于页头、侧栏、插件页标签和市场设置入口。说明只在页头显示。两项都可省略，空值使用界面默认文案。保存后重新打开桌面应用，Web 端刷新整页即可读取新配置。

安装本仓库打出的离线包 `dshmarket-intranet-1.82.1-offline.tgz`（内嵌运行时依赖，离线机器上 pnpm 只解压不联网）。如果桌面端装过官方 `dshmarket`，先移除旧市场再装内网市场。

排查工具：把 [check-intranet-config.mjs](check-intranet-config.mjs) 拷到目标机器运行 `node check-intranet-config.mjs`，它按市场同样的顺序检查所选模式，指出卡在哪一步，不输出任何密钥。

## 直连 MySQL 模式（开发 / 遗留）

显式设置 `DSH_MARKET_MYSQL_URL` 时，市场绕过服务、直连 MySQL 和 MinIO（旧行为）。用于本机开发或尚未部署管理服务的场景。此时桌面端需要完整的 MySQL 与 MinIO 配置：

- 将 [.env.intranet.example](../../.env.intranet.example) 复制为 `intranet.env`，填入只读账号密钥。MySQL 密码中的 `@`、`#` 等字符需 URL 编码（`#` → `%23`）。
- MySQL `dmxyy_mysql` 宿主机端口 `32306`，库 `dsh_market`；MinIO `dmxyy_minio` API `http://127.0.0.1:9000`。
- 给账号授予 `market_plugins` 的 `SELECT` 和桶的 `s3:GetObject`。

公开目录、自定义目录、匿名统计、外部图片和评论在两种模式下都关闭；策略文件的白名单和版本锁定仍生效；市场暂停从外部查询插件更新。

## 启动 DSH（本机 Web 开发）

在 Windows 上用 npm 全局安装的 DSH，可在仓库根目录执行以下命令，使用独立的本地配置。

```powershell
$env:DSH_HOME = Join-Path (Get-Location) '.dsh-intranet-home'
$dshBin = Join-Path (Split-Path (Get-Command dsh.cmd).Source) 'node_modules\@deepseek-ai\dsh\lib\bin.js'
$envFile = Join-Path (Get-Location) '.env.intranet'
node --env-file=$envFile $dshBin --profile web --host 127.0.0.1 --port 17872 --no-open
```

首次运行前，在同一个 `DSH_HOME` 安装本仓库打出的市场包。

```powershell
npm ci
npm run pack:offline
dsh plugin --profile web add (Join-Path (Get-Location) 'dshmarket-intranet-1.82.1-offline.tgz')
```

Web 地址为 `http://127.0.0.1:17872/`。要给其他内网设备使用，把 DSH 的监听地址改成机器的内网 IP，并使用 DSH 的 Web 登录。

## 发布插件

推荐用脚本一步完成上传 + 写库（Node.js，复用仓库的 `minio`/`mysql2` 依赖，在仓库根目录运行）：

```powershell
# 先预览（默认不写任何东西）
node deploy/intranet/publish-plugin.mjs .\dsh-notify-1.0.0.tgz --display-name 内部通知 --zh 发送团队通知。 --en "Send team notifications."
# 确认无误后真正上传并 upsert 目录行
node deploy/intranet/publish-plugin.mjs .\dsh-notify-1.0.0.tgz --display-name 内部通知 --zh 发送团队通知。 --en "Send team notifications." --commit
```

脚本从 tgz 内的 `package.json` 读包名和版本，算 SHA-256，按服务的 MinIO 地址+桶生成 `package_url`，上传后 `INSERT ... ON DUPLICATE KEY UPDATE`（同一包名发新版会更新该行）。**发布需要写权限账号**：MySQL 有 `market_plugins` 的 INSERT/UPDATE，MinIO 有 `s3:PutObject`——市场用的只读账号不够。配置取自 `--minio-*`/`--mysql-url` 参数 > 环境变量 > `.env.intranet`。`node deploy/intranet/publish-plugin.mjs --help` 看全部选项。

手工步骤（等价于脚本做的事）：

1. 在插件目录运行 `npm pack`，获得包含构建产物的 `.tgz`。例如 `dsh-notify-1.0.0.tgz`。
2. 将包上传到 MinIO 的 `dsh-market-plugins` 桶，例如对象 `dsh-notify/1.0.0/dsh-notify-1.0.0.tgz`。
3. 用 `Get-FileHash .\dsh-notify-1.0.0.tgz -Algorithm SHA256` 得到校验值，填写以下 SQL。包名和版本使用包内 `package.json` 的值。`package_url` 用**服务配置的** MinIO 地址和桶。

```sql
INSERT INTO market_plugins
  (package_name, version, display_name, author, category, description_zh, description_en, package_url, sha256)
VALUES
  ('dsh-notify', '1.0.0', '内部通知', '团队工具', 'tools', '发送团队通知。', 'Send team notifications.',
   'http://29.2.16.132:8000/dsh-market-plugins/dsh-notify/1.0.0/dsh-notify-1.0.0.tgz',
   '<填入 64 位 SHA-256>');
```

刷新市场即可看到变化。上下架可修改 `enabled`。每个包名展示一个版本。发布新版时先上传新文件，再一起修改该行的版本、地址和 SHA-256。已安装的插件可卸载后再安装新版。

对象名支持英文字母、数字、`_`、`-`、`.`、`+`。市场 1.82.1 支持下载超过 64 MiB 的压缩包，解压后上限为 256 MiB。DSH 配置里的 `.dsh-market-packages` 存放校验过的包，迁移配置目录时一并复制。插件依赖仍由 pnpm 解析，有依赖的插件需要预备依赖缓存或配置内网 npm 镜像。
