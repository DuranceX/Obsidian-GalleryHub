# 脚本卡片规范

[English](script-cards.md) | 中文

脚本卡片把 `{数据文件夹}/scripts/`(默认 `GalleryHub/scripts/`)下的脚本放到画布上。卡片根据脚本头部的声明渲染表单，点右上角的播放按钮运行，运行中可以随时停止。脚本生成的图片、视频可以直接放到画布上。

只在桌面端、且仓库位于本地文件系统时可以运行。移动端能看到卡片和表单，但运行按钮不可用。

## 使用

- **添加**：点画布左侧工具栏的终端图标，或在空白处右键 →「添加脚本卡片」，然后在弹窗中选择脚本。
- **运行 / 停止**：卡片右上角的圆形按钮。运行中按钮变成红色停止键，卡片边框出现旋转光带，下方显示进度条和实时输出。
- **停止**：先向整个进程组发送 SIGTERM，3 秒后仍未退出就发 SIGKILL，脚本启动的子进程(例如 ffmpeg)也会一起结束。Windows 上用 `taskkill /T /F`。
- **右键菜单**：更换脚本、重新读取脚本、复制输出、清空输出、高度随内容自适应、删除。删除运行中的卡片会先停止进程。
- **输入值**：随卡片保存在 `gallery.json`，下次打开画布还在。
- **运行状态**：保存在插件内存里。切换画布、卡片重绘都不会中断运行；关闭 Obsidian 或禁用插件会停止所有运行中的脚本。
- **自动刷新**：scripts 目录下的文件新增、修改、重命名、删除后，相关卡片会自动重读声明。

## 脚本目录

- 递归扫描 `scripts/` 下的所有文件。
- 以 `.` 或 `_` 开头的文件和文件夹，以及 `node_modules`，会被跳过。可以把公共代码放在 `_lib/` 里。
- 只有带 `/// galleryhub` 头部的文件会出现在选择列表中。头部格式有误的文件也会列出，并显示错误原因。

## 头部声明

声明是一段 YAML，写在脚本开头的注释块里，形式和 Python 的 [PEP 723](https://peps.python.org/pep-0723/)(`# /// script`)相同：

```
<注释符> /// galleryhub
<注释符> YAML 内容…
<注释符> ///
```

- 注释符可以是 `#`、`//`、`--`、`;`、`::`、`REM`、`'`。块内每一行都要以同一个注释符开头。
- 注释符后的第一个空格会被去掉，剩下的缩进按 YAML 解析。

### 顶层字段

| 字段 | 必填 | 说明 |
|---|---|---|
| `name` | 否 | 卡片标题，缺省为文件名 |
| `description` | 否 | 显示在表单上方的说明 |
| `runner` | 否 | 解释器命令。可以写成字符串 `"python3 -X utf8"`(含空格的路径用引号包住)或列表 `[deno, run, -A]`。缺省按扩展名推断，见下表 |
| `inputs` | 否 | 输入项列表，缺省为空 |

扩展名对应的默认 runner：

| 扩展名 | runner |
|---|---|
| `.py` | `python3`(Windows 为 `python`) |
| `.js` `.mjs` `.cjs` | `node` |
| `.ts` | `npx tsx` |
| `.sh` `.bash` / `.zsh` | `bash` / `zsh` |
| `.rb` / `.pl` | `ruby` / `perl` |
| `.ps1` | `powershell -ExecutionPolicy Bypass -File` |
| `.bat` `.cmd` | `cmd /c` |
| 其他 | 直接执行脚本文件(需要可执行权限和 shebang) |

在 macOS 上从程序坞启动的 Obsidian，PATH 很短，插件会自动补上 `/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin`、`~/.cargo/bin`。用 conda、pyenv 或虚拟环境时，建议在 `runner` 里写解释器的绝对路径(不支持 `~` 展开)。

### 输入项字段

| 字段 | 适用类型 | 说明 |
|---|---|---|
| `id` | 全部，必填 | 字母开头，只能含字母、数字、`_`、`-`，同一脚本内不能重复。也用作命令行参数名 |
| `type` | 全部 | 见下表，缺省 `text` |
| `label` | 全部 | 显示名，缺省为 `id` |
| `description` | 全部 | 字段下方的灰色说明 |
| `placeholder` | text、textarea、number、file、folder | 占位文字 |
| `required` | 全部 | 为 `true` 时，留空就不能运行 |
| `default` | 全部 | 默认值。checkbox 和多选 file 用列表 |
| `options` | select、radio、checkbox，必填 | 选项列表。每项可以是字符串，也可以是 `{value, label}` |
| `min` `max` `step` | number | 数值范围，运行前校验 |
| `min` `max` | 多选的 file、folder | 数量范围，运行前校验 |
| `extensions` | file | 允许的扩展名，如 `[mp4, mov]`(带不带点都行，不区分大小写)，运行前校验 |
| `multiple` | file、folder | 为 `true` 时可以选多个 |
| `assist` | text、textarea | 在标签旁显示 AI 按钮，见 [AI 辅助](#ai-辅助) |

### 输入类型

| type | 控件 | 传给脚本的值 |
|---|---|---|
| `text` | 单行输入框 | 字符串 |
| `textarea` | 多行输入框 | 字符串 |
| `number` | 数字输入框 | 数字 |
| `select` | 下拉框 | 选中项的 value |
| `radio` | 单选组 | 选中项的 value |
| `checkbox` | 多选组 | value 列表 |
| `toggle` | 开关 | 布尔 |
| `file` | 路径输入框 + 系统文件选择器 | 绝对路径(多选时为列表) |
| `folder` | 路径输入框 + 系统文件夹选择器 | 绝对路径(多选时为列表) |

文件和文件夹选择器只记录路径，不会把文件复制进仓库。也可以直接在输入框里填路径：相对路径按仓库根目录解析，运行前统一转成绝对路径。

多选的 file、folder 显示为列表：

- 每项带序号，图片显示缩略图。列表顺序就是传给脚本的顺序，可以拖动调整。
- 可以点「添加文件…」选择，从访达或资源管理器直接拖进列表，或在下方输入框填路径后按回车。
- 不符合 `extensions` 的文件、或往 folder 列表里拖入的文件，会被跳过并提示数量。
- 设置了 `max` 时，标签右侧显示「已选 / 上限」，达到上限后不能再添加。

### AI 辅助

给 `text` 或 `textarea` 输入项加上 `assist`，标签旁会出现 AI 按钮，点开后可以让 AI 帮忙编写或微调这个框里的文字。

```yaml
- id: prompt
  type: textarea
  label: 提示文案
  assist:
    guide: _lib/prompt-guide.md
    context: [refs, notes]
```

| 键 | 说明 |
|---|---|
| `guide` | 可选。写法规范文件，路径相对 scripts 目录，不能指向目录之外。全文会交给 AI。以 `_` 开头的文件和目录不会被当作脚本列出，所以规范文件适合放在 `_lib/` 里 |
| `context` | 可选。要一并交给 AI 的其他输入项 id。文本类输入项按文字传入；file 输入项里的图片（png、jpg、jpeg、webp、gif）会作为参考图附上，序号按列表顺序 |

写 `assist: true` 可以只启用按钮，不带规范也不带上下文。

工作方式：

- 插件调用设置里「AI 设置」配置的模型接口，支持 Anthropic Messages、OpenAI Responses、OpenAI Chat Completions 三种接口类型。在那里填接口地址（留空用官方地址）、API key 和模型。**获取模型列表**成功后可以从下拉框选模型，失败时直接填写模型 id；**测试连接**会向所选模型发一条很短的消息。
- API key 保存在 Obsidian 的密钥存储里（需要 Obsidian 1.11.4 或更高版本），不写入插件的 `data.json`，不会随仓库同步。
- 写法规范放在系统提示词里。参考图按顺序附在消息里，每张前面标上序号。长边超过 2048 像素或文件超过 4.5 MB 的图片会先缩小并转成 JPEG。
- 服务只支持流式接口时，打开**流式请求**。插件会等流式内容全部传完，再一次性显示结果，和非流式一样。
- 单次请求 3 分钟超时。**取消**只是丢弃结果，请求在服务端仍会跑完并计费。
- 弹层提供几个快捷操作，也可以自己写修改要求。AI 的建议显示在当前文案旁边，使用前可以直接编辑。**替换**会覆盖输入框，**追加**会接在当前文案后面，**重来**重新生成一次。替换或追加之后，按钮旁会出现**撤销**，可以恢复之前的文字。
- 仅桌面端可用。文字和参考图会发送到你配置的服务，请选择你信任的服务。

## 脚本如何拿到输入

两种方式同时提供，任选其一。

**命令行参数**，可以直接配合 argparse：

- 普通值：`--id 值`
- 列表(checkbox、多选 file)：每个值重复一次 `--id`，对应 argparse 的 `action="append"`
- toggle：为真时只传 `--id`，为假时不传，对应 `action="store_true"`
- 空值不传

**环境变量**：

| 变量 | 内容 |
|---|---|
| `GHUB_INPUTS` | 所有输入值组成的 JSON 对象 |
| `GHUB_IN_<ID>` | 单个输入值。ID 转大写、`-` 换成 `_`；列表值是 JSON 数组 |
| `GHUB_VAULT` | 仓库根目录的绝对路径 |
| `GHUB_DATA_DIR` | 数据文件夹的绝对路径 |
| `GHUB_SCRIPTS_DIR` | scripts 目录的绝对路径 |
| `GHUB_SCRIPT` | 当前脚本的绝对路径 |
| `GHUB_BOARD_ID` | 卡片所在画布的 id |

工作目录是脚本所在的文件夹。插件还设置了 `PYTHONUNBUFFERED=1` 和 `PYTHONIOENCODING=utf-8`，所以 Python 的输出会实时显示，中文不会乱码。

## 输出和进度

- stdout 和 stderr 逐行显示在卡片的输出区，stderr 显示为红色。卡片显示最近 200 行，「复制输出」会复制保留下来的最近 500 行。
- 带 `\r` 的行(tqdm 等进度条)只保留最后一段，不会刷屏。
- 输出一行 `::progress:: <0-100> [说明文字]` 会更新卡片上的进度条，这一行本身不会出现在输出区。如果脚本从没输出过进度，运行中会显示不确定进度的动画条。
- 退出码为 0 显示「完成」，非 0 显示「失败」及退出码，手动停止显示「已停止」。

## 把结果放到画布

输出一行 `::output:: <路径>`，插件就会把这个文件导入图库，并放到这张脚本卡片右侧。这一行本身不显示，输出区改为显示「→ 已放到画布：文件名」。

```python
print(f"::output:: {out_path}", flush=True)
```

`::output::` 后面也可以换成 JSON 对象，同时带上元数据。各字段对应详情面板里的内容：

```python
import json
print("::output:: " + json.dumps({
    "path": out_path,
    "title": "两只猫打闹",
    "tags": ["mv", "h3"],
    "rating": 4,
    "note": "第 7 段",
    "source": "MiniMax-H3",
    "gen": {"prompt": "...", "model": "MiniMax-H3", "seed": 42, "steps": 50, "resolution": "768p"},
}, ensure_ascii=False), flush=True)
```

| 字段 | 说明 |
|---|---|
| `path` | 必填。绝对路径，或相对脚本所在文件夹的路径 |
| `title` `note` `source` | 条目的标题、备注、来源 |
| `tags` | 追加到条目的标签 |
| `rating` | 0–5 星 |
| `gen` | 生成参数。`prompt` `negativePrompt` `model` `seed` `steps` `cfg` `sampler` `size` 填进详情面板里的同名字段，其他键放进「其他参数」(extra) |

导入规则：

- **仓库外的图片、视频、音频**：复制进 `assets/` 根目录，效果和拖入导入一样，遵守「导入时保留原始文件名」设置。复制完成后原文件可以删掉。
- **仓库内的文件**：原地登记，不复制。已经在图库里的文件不会重复登记，只会补放到当前画布上，并应用传入的元数据。
- **其他格式**(pdf、psd 等)：做成指向该路径的链接卡片。
- **文件不存在或 JSON 有误**：在输出区用红色显示原因，脚本继续运行。

排布规则：

- 第一个结果放在脚本卡片右侧，同一次运行的结果从上往下排，一列放满后换到右侧新的一列。
- 每次运行都另起一列，并避开画布上已有的卡片，不会盖住上一次的结果。
- 脚本进程退出后，要等最后的结果导入完成，卡片才显示「完成」。卡片底部会显示「已放到画布 N 个」。
- 同一个文件每运行一次就复制一份；不想重复的话，每次输出新的文件名即可。

## 示例

`GalleryHub/scripts/upscale.py`：

```python
#!/usr/bin/env python3
# /// galleryhub
# name: 视频超分
# description: 用 Real-ESRGAN 把视频放大到目标分辨率，完成后放到画布
# runner: /opt/miniconda3/envs/sr/bin/python
# inputs:
#   - id: src
#     type: file
#     label: 源视频
#     required: true
#     extensions: [mp4, mov, webm]
#   - id: out-dir
#     type: folder
#     label: 输出目录
#     description: 留空则输出到源视频所在目录
#   - id: scale
#     type: select
#     label: 目标分辨率
#     options:
#       - {value: "1080", label: 1080p}
#       - {value: "1440", label: 2K}
#       - {value: "2160", label: 4K}
#     default: "1080"
#   - id: model
#     type: radio
#     label: 模型
#     options: [animevideov3, x4plus]
#   - id: crf
#     type: number
#     label: 编码质量 (CRF)
#     min: 0
#     max: 51
#     default: 16
#   - id: keep
#     type: checkbox
#     label: 保留
#     options: [音轨, 字幕, 元数据]
#     default: [音轨]
#   - id: dry-run
#     type: toggle
#     label: 只打印命令，不执行
# ///
import argparse, json, os

p = argparse.ArgumentParser()
p.add_argument("--src", required=True)
p.add_argument("--out-dir")
p.add_argument("--scale", default="1080")
p.add_argument("--model", default="animevideov3")
p.add_argument("--crf", type=int, default=16)
p.add_argument("--keep", action="append", default=[])
p.add_argument("--dry-run", action="store_true")
a = p.parse_args()

out_dir = a.out_dir or os.path.dirname(a.src)
stem = os.path.splitext(os.path.basename(a.src))[0]
out_path = os.path.join(out_dir, f"{stem}_{a.scale}p.mp4")

total = 120
for i in range(total):
    # ……处理第 i 帧……
    print(f"::progress:: {(i + 1) * 100 / total:.0f} 第 {i + 1}/{total} 帧", flush=True)

# 结果放到画布，并记下生成参数
print("::output:: " + json.dumps({
    "path": out_path,
    "title": f"{stem} {a.scale}p",
    "gen": {"model": f"Real-ESRGAN {a.model}", "crf": a.crf},
}, ensure_ascii=False), flush=True)
```

最小的 shell 脚本：

```bash
# /// galleryhub
# name: 打印画布 id
# ///
echo "当前画布: $GHUB_BOARD_ID"
```

## 安全说明

脚本以当前用户的权限运行，能读写本机的任何文件。只放你自己写的或审查过的脚本。从同步盘或别人那里拿到的仓库，先检查 `scripts/` 目录，再运行其中的脚本。
