# SillyTavern for fnOS

将 [SillyTavern](https://github.com/SillyTavern/SillyTavern) 打包为 fnOS 应用中心原生应用。
当前上游版本为 **1.19.1**，应用包版本为 **1.19.1-1**。
同一 FPK 面向 x86-64 和 ARM64 设备，要求 fnOS **1.1.3100** 或更高版本，
并依赖应用中心的 **Node.js v22**（`nodejs_v22`）。

## 安装和使用

1. 在应用中心选择「手动安装」，导入 `dist/appstore.sillytavern.1.19.1-1.all.fpk`，
   按提示安装运行时依赖。
2. 启动应用。从 NAS 桌面打开 SillyTavern，
   或在当前 NAS 访问地址后加上 `/app/sillytavern/`。
3. 在 SillyTavern 中配置所需的模型 API。
   应用包包含前端与 Node.js 服务，模型由用户配置的本地或云端服务提供。

登录页显示当前 NAS 账号、UID 和权限。
点击「使用当前 NAS 账号登录」即可进入对应的 SillyTavern 账号，
也可以用已有的 SillyTavern 账号和密码登录。

登录页默认跟随浏览器语言，也可以用「语言」菜单切换，选择会保存在当前浏览器。
应用中心描述和登录页支持简体中文、繁体中文、英语、德语、西班牙语、法语、
意大利语、日语、朝鲜语和俄语。进入应用后的界面语言由 SillyTavern 本身管理。

统一网关通过权限为 `0600` 的 `target/app.sock` 转发请求。
应用默认协商 gzip、Brotli 和 deflate 压缩。
浏览器可直接复用随包发布的静态资源五分钟，过期后按 ETag 或最后修改时间校验。
登录页、API、缩略图和用户文件使用 `no-store`。

内置前端已适配网关子路径。若第三方扩展硬编码了站点根路径，
需要由该扩展适配 `/app/sillytavern/`。

## 配置和数据

文件管理器的「应用文件 → sillytavern」对应安装时选定存储空间的 `/volX/@appshare/sillytavern/`。

| 路径 | 用途 |
| --- | --- |
| `/volX/@appshare/sillytavern/config.yaml` | 上游 YAML 配置 |
| `/volX/@appshare/sillytavern/data/` | 账号及其 NAS UID 绑定、聊天、角色、API 密钥、扩展、备份和缓存 |
| `/volX/@appshare/sillytavern/sillytavern.log` | 服务启动及运行日志 |

统一网关提供入口认证，应用继续校验 CSRF 令牌。
数据按网关提供的 NAS UID 隔离，管理员权限随 NAS 账号权限更新。

后端在 `app/fnos-gateway.mjs` 解析统一网关传入的 NAS 身份，
并通过 `/api/users/fnos-identity` 返回登录页要显示的账号名、UID 和权限。
账号绑定使用网关提供的 `X-Trim-Userid`，后续接入其他 SSO 登录流程时可复用该绑定。

备份时，先停止应用，再备份 `config.yaml` 和 `data/`。
卸载时的数据保留取决于系统的卸载行为，卸载前请备份。

全局扩展和服务器插件分别使用数据目录中的 `_global_extensions/` 和 `_server_plugins/`。
服务器插件默认关闭。

### 迁移现有 SillyTavern 数据

新安装且应用数据目录为空时，NAS 管理员可以在登录页打开「导入已有数据」。
目录选择器需要系统支持应用文件授权接口（fnOS 1.2.0401 起）。
选中旧安装目录、Docker Compose 目录或实际数据目录后，向导会列出匹配的用户数据、全局扩展和服务端插件。
可以另选来源或跳过额外的扩展和插件目录。确认后，向导复制数据并使用当前 NAS 账号登录。
旧实例只有默认账号时，向导在导入时把 `default-user` 直接绑定到执行导入的 NAS UID，
已有的旧 UID 绑定也会替换，聊天和角色继续使用原账号目录。
多用户实例沿用导入数据里的账号及绑定。

已有应用数据时，或旧目录无法通过 NAS 目录选择器授权时，可使用下面的 SSH 迁移工具。

应用包内附交互式迁移脚本。在 NAS 的 SSH 终端中运行以下命令。

```bash
sudo bash /var/apps/sillytavern/target/sillytavern/tools/migrate-data.sh
```

脚本会检查目标实例状态、`data/` 是否为空、访问权限和剩余空间。
通过检查后，输入旧实例的安装目录、Docker Compose 目录或实际数据目录。
脚本会自动匹配数据、全局扩展和服务端插件目录，并列出源、目标路径。
用户扩展随数据一起复制。可按编号修正路径，检查通过后按回车开始复制。
操作说明与脚本放在同一个 `tools/` 目录。[迁移工具帮助](app/tools/MIGRATION.md)

也可以按下面的步骤手动迁移。

1. 找到旧实例的实际数据目录。常规安装默认使用旧安装目录下的 `data/`。
   Docker 安装使用宿主机挂载到容器 `/home/node/app/data` 的目录或卷。
   使用自定义数据路径时，以旧实例实际使用的 `dataRoot` 为准。
   如果数据仍存放于旧版的 `public/` 下，先按上游指南迁移到新版目录布局。
   [上游数据目录](https://docs.sillytavern.app/administration/#data-layout) ·
   [上游 Docker 安装](https://docs.sillytavern.app/installation/docker/) ·
   [上游旧版迁移指南](https://docs.sillytavern.app/installation/st-1.12.0-migration-guide/)
2. 在新 NAS 安装并启动应用，用准备接管旧数据的 NAS 账号打开登录页，记下显示的 UID。
   暂先停留在登录页。接着停止旧实例和 NAS 上的 SillyTavern，分别备份两边的 `data/`
   和 `config.yaml`。备份中可能含有聊天记录和 API 密钥，请妥善保管。
3. 整站迁移会替换目标实例的账号和数据。备份后，移出目标 `data/` 下原有的内容，
   再把旧数据目录的**完整内容**复制到「应用文件 → sillytavern → data」。
   复制完成后，`default-user/`、`_storage/` 及其他原有用户目录应直接位于目标 `data/` 下。
   其中 `_storage/` 保存账号信息。确认应用的 `sillytavern` 包用户能读写复制后的目录和文件。
   [上游数据目录说明](https://docs.sillytavern.app/administration/#data-layout)
4. 以目标应用生成的 `config.yaml` 为基础，按需带入旧配置中的自定义设置。
   原来使用单用户模式、且希望以 NAS 账号接管 `default-user` 时，在配置文件顶层加入下面一行。
   将示例值换成登录页显示的 **NAS 管理员 UID**。

   ```yaml
   fnosLegacyOwnerUid: "1000"
   ```

5. 启动应用。上述管理员首次点击「使用当前 NAS 账号登录」时会绑定原 `default-user`。
   这项绑定需要该 UID 在迁入的数据中尚未创建独立的 NAS 账号，且 `default-user` 尚未绑定。
   旧实例的其他 SillyTavern 密码账号可用原用户名和密码登录。
   登录后检查聊天、角色卡、预设和 API 设置。

若旧数据已绑定过 NAS 账号，迁往另一台 NAS 前应核对新旧 UID 对应的实际用户。
跨设备 UID 不一致时，可在旧实例按账号导出角色卡、聊天等数据，再导入目标账号。

用户独享扩展已随用户目录复制。旧实例另设的全局扩展和服务端插件可按下表复制，
并在新实例检查兼容性。

| 旧实例目录 | 目标目录 |
| --- | --- |
| `public/scripts/extensions/third-party/` 或 Docker 映射的全局扩展目录 | `data/_global_extensions/` |
| `plugins/` 或 Docker 映射的服务端插件目录 | `data/_server_plugins/` |

若需回退，先停止 NAS 上的应用，再恢复迁移前的 `config.yaml` 和 `data/` 备份，最后启动应用。

### 性能默认值

新安装默认开启以下设置，升级继续使用已有配置。
已有安装可修改 `config.yaml` 中的对应键，重启后生效。

| 配置键 | 效果 |
| --- | --- |
| `performance.lazyLoadCharacters` | 角色列表先加载摘要，打开角色时读取完整内容。搜索范围收窄到角色名称，依赖完整列表的第三方扩展可能需要适配。 |
| `performance.requestCompression.enabled` | 为符合大小条件的聊天和设置保存请求启用 gzip。沿用上游的 256 KiB 至 8 MiB 阈值。 |
| `enableKeepAlive` | 复用出站 HTTP/HTTPS 连接，减少访问模型 API 时重复建连的开销。 |

角色卡磁盘缓存、100 MiB 角色卡内存缓存、缩略图和响应压缩已默认开启。
参见 [上游配置参考](https://docs.sillytavern.app/administration/config-yaml/)。

## 构建

### 本地构建

在 Linux 或 WSL 中准备 Node.js 22、npm、Python 3、GNU tar、curl、patch 和常用核心工具，然后执行：

```bash
bash scripts/build.sh
```

`versions.env` 记录上游发行版、包版本和源码压缩包的 SHA-256。
构建脚本会校验源码压缩包、应用适配补丁、从锁文件安装生产依赖并转换前端路径。
前端和服务端 JavaScript 在打包时压缩，前端库也在此时编译。
构建输出包括 FPK、独立的 `*.sourcemaps.tar.gz` 及各自的 SHA-256 文件。
首次构建需要访问 GitHub 和 npm 仓库。

Source map 压缩包包含配套未签名 FPK 的 SHA-256。
前端 map 的路径与浏览器访问的静态脚本对应，可在浏览器开发者工具中手动加载。
服务端 map 在 `server/` 下，路径与 FPK 内 `sillytavern/` 下的运行脚本对应。

### GitHub Actions

手动运行 **Build SillyTavern for fnOS and Fygo OS** 工作流后，
可从 `sillytavern-package-unsigned` 下载未签名 FPK、source map 压缩包及各自的 SHA-256 校验文件。

签名选项默认关闭。两套密钥和证书使用各自的 [GitHub Actions Secrets](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets)，值为 PEM 内容。

| 工作流选项 | Actions Secrets | 签名产物 |
| --- | --- | --- |
| `sign_package` | `FPK_SIGNING_KEY`、`FPK_SIGNING_CERT` | `*.all.fnos.fpk` |
| `sign_fygo` | `FYGO_FPK_SIGNING_KEY`、`FYGO_FPK_SIGNING_CERT` | `*.all.fygo.fpk` |

工作流从同一份未签名 FPK 生成各平台的签名包并验签，每份签名包都有自己的 SHA-256 文件。
Source map 对应三种 FPK 中相同的应用载荷。

勾选 `make_release` 会生成飞牛签名包，并以 `versions.env` 中的包版本创建 GitHub 预发行版。
预发行版附带未签名包、飞牛签名包、source map 压缩包及各自的校验文件。
同时勾选 `sign_fygo` 时，也会附带 Fygo OS 签名包及其校验文件。

发布说明按提交顺序列出从上一次可追溯的已发布 Release 到本次构建的提交标题和正文。
此前发布的预发行版也可作为起点。首次发布使用本次构建可追溯的全部提交。

工作流将校验过的上游 `.tar.gz` 以原文件上传为 GitHub Actions 工件，用于跨次构建复用。
构建按上游版本和 SHA-256 查找尚未过期的工件，下载后核对原文件哈希。
缓存缺失或校验失败时，构建脚本会向上游重新下载。

npm 下载内容单独缓存，构建仍按锁文件安装依赖。
只调整包修订号时可复用两项缓存。

飞牛开发文档见[国内版](https://developer.fnnas.com/llms-full.txt)和[国际版](https://developer.fygonas.com/cn/)。

应用图标从上游发行版的 `public/img/apple-icon-512x512.png` 缩放而来。

## 许可证与源码

本仓库的 SillyTavern 适配按 GNU Affero General Public License v3 发布。
应用包随附上游许可证原文。[LICENSE](LICENSE)

本包基于 SillyTavern 1.19.1，于 2026-12-01 完成 NAS 包装与适配，
包括统一网关、NAS 账号登录、共享数据目录和生命周期脚本。
[对应上游源码](https://github.com/SillyTavern/SillyTavern/tree/1.19.1)

已发布版本的适配源码、补丁和构建脚本可从相应 GitHub Release 的 Source code 压缩包取得。
按该版本的 `versions.env` 和上面的构建步骤即可重建应用包。
[打包项目发布页](https://github.com/fnnas/appstore.sillytavern/releases)
