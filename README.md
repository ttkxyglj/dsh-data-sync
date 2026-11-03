# DSH Data Sync · 数据同步

换新电脑时，把整台 DeepSeek Harness 的**配置、插件栈、长期记忆与技能**打包成一版快照，推进你自己的**私有 git 仓库**；
在新机器上装回这个插件、拉取快照，插件会把旧机器记录的绝对路径自动改写到新机器，并在覆盖前先做本机备份。

```
旧机器                                    私有仓库                         新机器
$DSH_HOME + 记忆库 + 技能  ──push──►  manifest.json + files/  ──pull──►  路径重映射 → 写入 → 本机备份
```

不做「同步文件夹」：只同步一张**有限白名单**，git 负责历史与回滚，凭据永远不进去。

## 安装

插件本身在公开仓库 **[ttkxyglj/dsh-data-sync](https://github.com/ttkxyglj/dsh-data-sync)**（与本 README 同源），
新电脑不需要先有快照仓库就能装：

```powershell
# 一条命令：dsh plugin 会把 add 转发给 profile 里的 pnpm，github: 缩写由 pnpm 解析
dsh plugin --profile desktop add github:ttkxyglj/dsh-data-sync

# 想固定版本（推荐换机时用，避免拉到未验证的新提交）：
dsh plugin --profile desktop add github:ttkxyglj/dsh-data-sync#v0.6.0
```

也可以 `git clone` 后跑包内的安装脚本（离线、或想锁定某个提交时）：

```powershell
git clone https://github.com/ttkxyglj/dsh-data-sync.git
# Windows
powershell -ExecutionPolicy Bypass -File .\dsh-data-sync\install.ps1 -Profile desktop
```

```bash
# macOS / Linux（显式用 bash 调用，不依赖 clone 结果里的可执行位）
bash ./dsh-data-sync/install.sh desktop
```

装完**重启 Harness**。`dsh plugin add` 除了让 pnpm 装上包，还会把 `@local/dsh-data-sync`
登记进 profile 的 `dsh.profile.bundles`，所以不需要再手改 profile 配置；安装脚本只在
“老版本 CLI 没有自动登记”时补这一步（它自己会先检查：已登记就不改 `package.json`，但会把旧版本脚本留下的
UTF-8 BOM 清掉——BOM 会让整个 profile 起不来）。
换机恢复时，快照仓库里的 `bootstrap/dsh-data-sync/` 本来就是这份代码的副本，
所以即使没有网络，也能从快照仓库把插件装回来。

---

## 1. 它同步什么

全部按来源白名单收集，**deny-list 先于任何遍历**：

| 来源 | 内容 |
|---|---|
| `config` | `$DSH_HOME/settings.yaml`、`AGENTS.md`、根 `cordis.patch.yml`；配置档的 `package.json`、`cordis.patch.yml`、`cordis.yml`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`.dsh-market/state.json` |
| `memory` | 记忆库目录下的 `memories.json`、`MEMORY.md`（目录自动从记忆插件配置里读出） |
| `skills` | `$DSH_HOME/skills/**`、`.agent-presets/**`、`agents/**`；每个已登记工作区的 `.dsh/skills`、`.dsh/agents`、`.dsh/agent-presets`、`.dsh/commands` 与 `AGENTS.md` |

**永不进入快照**：`.credentials.yaml`、`credentials.json`、`cookies.json`、`token.json`、`.env*`、
`*.pem` / `*.key` / `*.pfx` / `*.p12`、`id_rsa*`、`secrets/`、`node_modules/`、`.git/`、`.venv/`、`dist/`、`build/`、
`*.log`、`*.sqlite*`、`*.db`、`*.ldb`、超过 4 MiB 的单文件、以及任何被识别为凭据形态的文本
（推送前会扫描并拒绝；`allowSecrets` 是给占位符准备的逃生阀，默认关闭，不建议开启）。
这条 deny-list 在**拉取时同样生效**：清单里若出现凭据/日志/密钥路径，pull 会跳过它并给出原因。

## 2. 权限与副作用（必读）

这个插件是**受信任的第三方插件**，不是沙箱里的工具：它运行在 Host 进程里，自己 spawn 子进程、自己写盘、自己联网。
装它之前请按下面这份清单审查（代码在 `index.js` / `lib/`）：

| 它做什么 | 具体位置 |
|---|---|
| 写配置、凭据、状态、日志 | `$DSH_HOME/dsh-data-sync/{config.json,credentials.json,state.json,sync.log}` |
| 克隆/维护私有仓库、清理远端历史 | `$DSH_HOME/dsh-data-sync/repo/`（一个普通 git clone） |
| 本机备份轮转 | `$DSH_HOME/dsh-data-sync/backups/<id>/`（默认保留 10 份） |
| **拉取时写入** | `$DSH_HOME`、记忆目录、以及你登记的工作区根目录下的目标文件（写入前逐个备份） |
| 起子进程 | `git`（参数数组直接 spawn，不经 shell；`GIT_TERMINAL_PROMPT=0`） |
| 联网 | 你配置的 git 仓库（push/pull/fetch）、`api.github.com`（校验仓库是否私有、可选地新建仓库） |

宿主的文件沙箱与审批弹窗约束的是 **Agent 的工具调用**；插件自己的子进程和文件操作不受它们托管。
另外：**同一个 `$DSH_HOME/dsh-data-sync` 同时只应有一个进程在同步**（桌面端 + CLI 各开一个时，进程内队列管不到对方，
只有 git 自己的 `index.lock` 兜底）。

## 3. 几个机制

**快照 = 一版目录树**：`manifest.json` 记录每个文件的来源、相对路径、sha256 与大小；
`files/config|memory|skills|workspace/…` 是逐字节副本；`bootstrap/dsh-data-sync/` 是本插件自己的源码，
新机器可以直接从这个仓库安装插件（解决「先有鸡还是先有蛋」）。

**推送是幂等的**：内容指纹和插件指纹都没变时第二次推送不产生新提交，定时备份不会刷出一堆空历史；
空选择（所有来源都关掉或路径都不存在）会被拒绝，不会把远端清空。

**记忆目录 = 记忆插件的存储目录本身**：它就是长期记忆插件 `storageDir` 指向的地方（`memories.json` + `MEMORY.md`），
不是第二份副本。插件从已安装的记忆插件 bundle patch / profile patch / 主目录 patch / `DSH_MEMORY_DIR` 探测；
已经保存过一个不存在的路径（例如旧的 `$DSH_HOME/storages/memory`）时，会改用探测到的真实目录；输入框**留空 = 重新探测**。

**拉取先备份再写**：`pull` 先按**本次要写的每个文件**逐个做本机备份（保留最近 N 份，可一键回滚），再逐文件写入；
被跳过的文件（凭据/日志类路径、Windows 无法表示的路径、工作区没登记、目标越界、属于别的 profile、清单路径/校验和不符、远端载荷读不出）
逐条报告，不静默丢弃。写入中途失败会自动用刚才的备份回滚，并把备份 id 告诉调用方。计划里没有任何变化时既不写文件也不做备份。

**远端历史可回退，也自动瘦身**：远端每个提交都是一版快照。
`pull` 不带 `commit` = 恢复**最新那一版**（比如今天推的）；在历史列表里点「应用此版本」= 恢复某一天的版本。
推送成功后，超过**保留天数**（默认 3 天）的旧版本会从远端分支历史里删掉，以控制仓库体积；
**最新 N 版永远保留**（N 默认 3，1–50 可调），即使它们本身已经超过天数。清理是重写历史 + `--force-with-lease` 强推：
被分支保护或别的机器抢先推送挡住时会整体放弃并回滚本地分支，不会删掉任何东西。
清理**每台机器最多每 10 分钟跑一次**（连着推两版不会重复扫历史；在设置里改天数/开关会重置这个节流），
失败的那次不占用节流，下一次推送会重试。剪枝后 `lastPush.commit` 与状态里的远端 head 都是**重写后的新提交**。

**历史读的是远端分支**：「备份与历史」列的是 `origin/<branch>` 上的提交（不是本地 HEAD，历史重写后两者会分叉）。
远端暂时不可达时仍会显示本机已有的记录，并标 `stale` + 给出错误原因，而不是假装「没有历史」。

**备份可以自证**：「校验快照」不信任清单，而是把仓库里的每个文件重新读一遍：核对清单 schema 与摘要、
逐条核对 sha256 与大小、检查有没有**丢失**的载荷、有没有清单里没列的**多余载荷**、
`bootstrap/` 里的插件副本指纹是否与清单一致，最后列出本机与这一版不同的文件。
推送后、拉取后、清空机器前都值得点一下——`pull` 的计划只说明「将要写什么」，`verify` 才说明「写出来的确实是那一版」。

## 4. 路径重映射

快照里记录了旧机器的 `dshHome`、配置档目录、记忆目录、工作区路径，以及当时定义的**改写规则**。
拉取时按「长前缀优先」应用，只扫一遍（规则不会改写另一条规则的产物）：

- 自动：旧 `dshHome` → 本机 `dshHome`；旧记忆目录 → 本机记忆目录；同名工作区 → 本机对应目录
- 手动：设置页里可以加任意 `D:\work` → `E:\work`；旧机器上定义的规则会随快照一起过来，新机器不用重打一遍

文本文件按原样改写，同时处理 `\`、`/` 与 JSON 里的 `\\` 三种写法，所以
`package.json` 的 `link:` 依赖、`cordis.patch.yml` 的 `storageDir`、`memories.json` 里项目键的绝对路径都能对上。
盘符路径（`D:\…`）**大小写不敏感**——`d:\DSH-Memory` 也能匹配 `D:\dsh-memory`（Windows 本来就不区分）；
POSIX 路径规则保持大小写敏感。

## 5. 用起来

### 5.1 旧机器（离开前）

1. **设置 → 数据同步**：填私有仓库地址（`https://github.com/you/DSH-Sync-Data.git`）与带 `repo` 权限的令牌，点**连接**。
   - 也可以先手动在 GitHub 建一个 **private** 空仓库；插件会在之后校验它确实是私有的，公开仓库直接拒绝推送。
   - 令牌只写进 `$DSH_HOME/dsh-data-sync/credentials.json`，不进快照、不进日志；仓库地址里带 `user:token@` 会被拒绝。
2. **同步内容**：勾选配置 / 记忆 / 技能，补上记忆目录与工作区根目录，保存。
3. 点**预览**确认清单与体积（可展开看具体文件）；点**立即推送**。
4. 想省事就打开**自动备份**（1 / 6 / 12 / 24 / 168 小时）。失败后 15 分钟重试，不会等满一个周期。
5. 换机路径不是「主目录/记忆目录」这种自动规则能覆盖的（盘符、用户名、挂载点），在**路径改写**卡片里补一行，
   规则会随快照一起走。**注意**：只有文本里出现的旧路径会被改写；插件配置里的绝对路径（例如 MCP 的
   `command`/`cwd`/`env`）如果不在这些规则里，新机器上就会指向不存在的路径，所以换机前把这类规则补齐最省事。

### 5.2 新机器（恢复）

```powershell
git clone https://github.com/you/DSH-Sync-Data.git dsh-sync-data
# Windows
powershell -ExecutionPolicy Bypass -File ./dsh-sync-data/bootstrap/dsh-data-sync/install.ps1 -Profile desktop
```

```bash
# macOS / Linux
bash ./dsh-sync-data/bootstrap/dsh-data-sync/install.sh desktop
```

（等价长命令：`dsh plugin --profile desktop add ./dsh-sync-data/bootstrap/dsh-data-sync`。）

重启 Harness → **设置 → 数据同步** → 填同一个仓库与令牌 → **连接** → **检查远端** 看计划与映射 → **应用拉取** → **校验快照** → 重启 Harness。
默认「应用拉取」恢复的就是**最新一版**（今天推的那版）；想恢复昨天/前天的版本，在**备份与历史**卡片里找到对应提交，
点「应用此版本」——同样先备份本机。

**应用拉取前**先看两件事：

1. **记忆目录**：快照会把记忆写回这台机器的记忆库目录；如果本机探测到的目录不对（盘符/路径不同），先在
   「同步内容」卡片里改正再拉，否则记忆会写到错误的位置或直接报 `APPLY_FAILED`。
2. **`link:` 依赖**：拉取会**原样覆盖** profile 的 `package.json`。如果旧机器把插件装在本地开发目录（`link:D:/…`），
   这行到新机器上就指向不存在的路径。**先把这些条目换成发布规格**（例如
   `github:ttkxyglj/dsh-data-sync#v0.6.0`，其它插件同理）**再**重建插件栈，否则 `pnpm install` 会失败。
   修完后用 `dsh plugin --profile desktop install` 重建（它用 DSH 自带的 pnpm；本机自己装了 pnpm 时也可以
   `cd ~/.dsh/profiles/desktop && pnpm install`）。

仓库根目录的 `BOOTSTRAP.md` 由每次推送自动重写，包含同一套步骤。

## 6. Agent 工具

| 工具 | 作用 |
|---|---|
| `data_sync_status` | 读状态：仓库、来源、上次推送/拉取/备份、远端 ahead/behind、自动备份的待重试时间、日志尾部 |
| `data_sync_configure` | 改配置：仓库、分支、profile、令牌、来源、记忆目录、工作区、路径改写、保留份数、定时备份、远端保留（天数/最少保留版数） |
| `data_sync_init` | 连接仓库（可选用令牌直接新建一个**私有**仓库并克隆） |
| `data_sync_push` | 收集并推送一版快照（成功后按保留窗口清理旧版本，最多每 10 分钟一次）；`dryRun: true` 只看不发 |
| `data_sync_pull` | `apply: false`（默认）只出计划；`apply: true` 先备份再写入**最新一版**；传 `commit` 恢复指定版本 |
| `data_sync_history` | 列出远端历史快照（提交、时间、说明、快照 id）；远端不可达时返回 `stale` 与错误原因 |
| `data_sync_verify` | 校验一版快照：schema/摘要、逐条 sha256 与大小、丢失与多余载荷、bootstrap 指纹，并列出本机与它的差异；`commit` 可校验历史版本 |
| `data_sync_backup` | 只做本机备份，不碰远端 |
| `data_sync_rollback` | 恢复到某个本机备份（会先做一次安全备份） |

工具参数的 `minimum`/`maximum`/`additionalProperties` 只是**文档**：Host 不会校验工具 schema，
真正的类型检查与范围钳制在每个 handler 里（例如 `keepSnapshots` 1–99、`days` 1–365、`keepLast` 1–50）。

## 7. 边界（有意为之）

- **浏览器侧看不到业务错误码**：Remote 调用返回的是 `{ok,value}` / `{ok,error}` 信封，宿主网关会把失败包装成
  `gateway/*` / `internal` 之类的网关码；插件自己的码（`NO_REPO`、`SECRETS_FOUND`…）只保留在 `message` 里。
  所以设置页展示的是 message 文本，Agent 工具里才拿得到业务码。
- **没有跨进程锁**：同一份数据目录同时只跑一个同步进程；进程内是串行队列，跨进程只有 git 的 `index.lock`。
- **插件是受信任代码**：会 spawn `git`、联网、写 `$DSH_HOME/dsh-data-sync` 与拉取目标（见 §2）；
  宿主的沙箱/审批不托管插件自己的子进程。
- **凭据不同步**：新机器用 `dsh auth` 或手写 `.credentials.yaml` 重新登录；这是设计，不是遗漏。
- **工作区里的 git 仓库不复制**：只带 `.dsh/skills` 这类配置，代码仓库继续用 `git clone`。
- **插件栈重建不是同步的一步**：版本由锁文件钉住，但装不装是这台机器的决定；`dsh plugin --profile <p> install` 代劳。
- **远端历史会按保留天数重写**：默认保留 3 天、最新 3 版永不删除；想保留完整历史就把「保留天数」调大或关掉这个开关。
  重写历史意味着旧提交的 hash 会变，其它机器下次拉取会自动对齐（本插件每次拉取都 `reset --hard` 到远端）。
- **恢复旧版本后不会再自动「回到最新」**：应用某一版旧快照后，本机内容就是那一版；再推送会把这一版落成新的远端提交。需要最新版时重新「检查远端 → 应用拉取」。

## 8. 目录

```
$DSH_HOME/dsh-data-sync/
├── config.json        设置页保存的配置（profile 补丁只放默认值）
├── credentials.json   令牌（唯一含凭据的文件）
├── state.json         本机状态：上次推送/拉取/备份、远端计数（损坏时另存 state.json.corrupt-*）
├── sync.log           运行日志（状态页可看尾部）
├── repo/              私有仓库的本地克隆
└── backups/<id>/      本机备份轮转（默认保留 10 份，含 backup.json）
```

## 9. 开发

```powershell
# 语法与测试（用 DSH 自带 Node 即可；仓库根目录就是插件包根目录）
node --check index.js
node --test test/core.test.mjs test/host.test.mjs test/git.test.mjs test/snapshot.test.mjs test/client.test.mjs test/install.test.mjs
```

当前 **111 条**测试，本机实跑 109 pass + 2 skip（PATH 上没有 bash 时跳过两个 POSIX 安装用例），
其余全部通过、不联网：round-trip 用本地裸仓库跑「推送 → 克隆 → 重映射 → 拉取 → 回滚」；
host 测试用假 Cordis 上下文跑真实 `apply()`（12 个 Remote 方法、9 个工具与服务行为）；
git / snapshot 测试覆盖远端历史重写、清单与载荷校验；install 测试在 Windows 上用 PowerShell 5.1 真跑
`install.ps1`、在找到 bash 时真跑 `install.sh`，断言生成的 profile `package.json` **无 BOM 且可 `JSON.parse`**
（这两个脚本坏了会让整个 profile 起不来）。缺少 powershell / bash 的机器上，对应用例会 skip 而不是 fail。
CI 定义在 `docs/ci-workflow.yml`：把它复制为仓库里的 `.github/workflows/test.yml`
（推送它的令牌需要 `workflow` scope）即可让 GitHub Actions 自动跑同一套测试。

## 10. License

MIT
