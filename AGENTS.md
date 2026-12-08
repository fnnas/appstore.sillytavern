# SillyTavern 应用包维护指南

本仓库将上游 SillyTavern 打包为 NAS 应用中心的原生应用。
安装方式、依赖和数据目录见 [README.md](README.md)。

## 修改入口

- `versions.env` 记录上游版本、源码 SHA-256 和应用包版本。
  同步上游时核对官方稳定版源码及哈希，并更新 README 中的对应版本。
  首次发布前沿用包修订号 `-1`。
- `package/` 包含应用清单、生命周期脚本和资源声明。
  清单中的 `maintainer` 指向上游开发者，`distributor` 指向本包维护者。
- `patches/` 保存对上游的改动，按 `scripts/build.sh` 中的顺序应用。
  `app/` 保存网关、配置初始化和前端适配代码。
  `tmp/` 与 `dist/` 用于下载缓存和构建产物。

## 运行约定

- 桌面入口 `app/ui/config` 通过 `target/app.sock` 访问 `/app/sillytavern/`。
  应用以包用户运行，使用权限为 `0600` 的 Unix socket。
  调整网关路径时同时核对桌面入口、静态资源、API 和登录后的跳转。
- 后端从统一网关请求中解析 NAS 身份，通过身份接口提供登录页需要的信息。
  保留基于 NAS UID 的会话绑定和数据隔离、应用管理员权限检查及 CSRF 校验。
  身份响应和用户数据使用私有且禁止存储的缓存策略。
- `package/config/resource` 声明 `sillytavern` 共享目录。
  `config.yaml`、`data/` 和 `sillytavern.log` 写入安装卷的 `@appshare/sillytavern/`。
  由系统提供目录，保留已有配置和数据。PID 文件及生命周期锁使用 `TRIM_PKGVAR`。

## 构建与验证

在 Linux 或 WSL 中使用 Node.js 22、npm、Python 3、GNU tar、curl、patch 和常用核心工具。
脚本、补丁和文本文件使用 UTF-8 与 LF。

```bash
for script in scripts/build.sh package/cmd/*; do
    bash -n "$script" || exit 1
done
bash scripts/build.sh
```

沿用现有的 tar 打包流程。构建会验证源码哈希、以零模糊度应用补丁、
检查包文案与登录提示、安装锁定的生产依赖，并检查通用包是否含有架构专用依赖或原生二进制。
输出为 `dist/appstore.sillytavern.<包版本>.all.fpk`、
`dist/appstore.sillytavern.<包版本>.sourcemaps.tar.gz` 和各自的 `.sha256` 文件。
前端和服务端脚本在构建阶段压缩，source map 由发布流程作为独立附件上传。
GitHub Actions 也调用同一脚本。

修改打包内容后可核对 FPK 的 SHA-256、内部 `app.tgz` 的 MD5、清单字段和脚本权限。
修改运行逻辑时按影响范围验证启动、停止、重启、共享目录、登录和网关子路径。
分别记录本地验证与 NAS 实机结果。

仅同步上游版本时默认做静态核对，按明确要求构建或触发 CI。

## Markdown 排版

- 标题与正文之间留空行。段落、列表、表格和围栏代码块之间也用空行分隔。
- 长段落可在句末或自然停顿处换行。源码中的单个换行仍属于同一段，需要另起一段时留空行。
- 列表项的续行与条目正文对齐，子列表按层级缩进。表格每一行保持在同一源码行。
- 编辑后检查渲染结构，同时检查 UTF-8、LF 和行尾空白。

## 提交规范

- 标题采用 `类型: 中文说明` 格式，按改动选用 `feat:`、`fix:` 等类型，简明概括主要变更。
- 标题后空一行，用一至两段中文说明改动目的和完成后的行为。
- 按本次提交涉及的实际文件路径分组。同一改动涉及多个紧密相关的文件时可合并一组。
  每组以条目说明具体改动及作用，格式为 `- <变更主题> <动作词>：<具体变更及作用>。`，
  动作词按内容选用「新增」「修改」「修复」或「删除」。
- 提交前核对暂存区差异，确保正文与提交内容一致。验证结果放在交付说明或 PR 中。
  提交消息省略独立的验证章节和 `Signed-off-by:` 尾注。
