# AI Cut · 口播自动剪辑 Skill

[吴杰克 Jack](https://github.com/JackAIStudio) · 无需达芬奇 · [MIT](LICENSE)

同一句话录了三遍？把视频交给电脑上的 AI 助手，说「**开始自动剪辑**」。助手会读逐字稿，挑出说顺的那一遍，校对字幕。AI Cut 在本机另存带字幕的 MP4 和 SRT，原片保留。

想换一遍，接着说「这句用第二遍」。想换个开头，告诉它「把最后那句话放到最前面」。

## 第一次用

把这段话发给能联网、读写本机文件并执行命令的 AI 助手。用截图安装时，助手还需要能看图。

```text
请从 https://github.com/JackAIStudio/ai-cut 安装完整项目。
按 README 配置本机识别并运行自检，告诉我是否通过。不要上传素材。
```

装好后，**新开一个对话**，把一条或多条口播的本机路径发给助手，说「开始自动剪辑」。也可以拖入视频。只想先看剪辑稿，补一句「先别导出」。

- **默认本机识别**，首次下载约 243 MB 的中文模型，无需豆包账号。AI Cut 不会因为缺模型就改用云端。
- **助手负责选段**，需要能读取逐字稿和操作本机工具。助手怎样处理文字和附件取决于你使用的服务。若不希望原片成为聊天附件，优先给本机路径。
- **可选豆包转写**，用自己的火山引擎账号。启用前请了解音频上传、授权和费用，详见[配置指南](references/doubao-asr.md)。

## 手动安装或交给助手执行

将**完整仓库**放在一个固定、可写的目录。只复制 `SKILL.md` 无法运行剪辑程序。需要 Node.js 20+、npm、带 libx264 和 AAC 编码器的 FFmpeg、FFprobe。已下载项目就直接在根目录执行最后一行。

```sh
git clone https://github.com/JackAIStudio/ai-cut.git
cd ai-cut
npm run setup
```

没有 Git 可以[下载源码 ZIP](https://github.com/JackAIStudio/ai-cut/archive/refs/heads/main.zip)，解压后进入含 `package.json` 的文件夹再执行 `npm run setup`。

安装会检查编码器、中文字幕层、SRT 和模型加载，并把技能安装到 `~/.agents/skills/ai-cut`。自检只验证环境，不读取你的素材。看到「环境自检通过」和安装路径后，新开会话使用。若宿主没有自动选中技能，可以点选 `ai-cut`，或直接让助手读项目根目录的 `SKILL.md`。

- 重新自检用 `node cli.mjs check --provider local`。下载中断时可重新运行 `npm run setup`，也可按[离线模型说明](#数据与识别)导入已下载的模型。
- 工作台移动后，在新位置检查目录，再运行 `node scripts/install-skill.mjs --update`。切换目录会改变任务与配置的来源，旧技能会先备份。不要覆盖已有的同名第三方技能。
- 多条视频按第一条的画幅和帧率合剪，比例不同时留边。建议第一次先拿一条熟悉的短视频试剪，重点听一遍重录的接缝，核对人名、英文和数字。

### 环境准备

macOS 可用 `brew install node ffmpeg`。当 FFmpeg 不含 libass 时，硬字幕需要可执行的 Swift 工具链和系统字体。无法烧录时可以取消烧录导出视频和 SRT。

Windows 可在 PowerShell 分别运行 `winget install --id OpenJS.NodeJS.LTS -e` 和 `winget install --id Gyan.FFmpeg.Essentials -e`，安装后重新打开终端。也可以把 `ffmpeg.exe` 和 `ffprobe.exe` 放在工作台下的 `bin` 文件夹。圆角底框使用系统 PowerShell 和 .NET 绘制。

可用环境变量 `FFMPEG`、`FFPROBE` 指定程序绝对路径。端口占用时用 `node server.mjs --port 4174`。服务仅监听本机回环地址。

本版本在 Apple 芯片 Mac 上验证了安装、本机识别和导出。Windows 已有安装与启动脚本，完整流程尚待真机验证。

## 可选的豆包识别

想用豆包可以直接让助手「帮我配置豆包转写」。项目目录下运行 `npm run setup:doubao` 会安装云端工具并自检，需要 Go 1.22+，不会下载本机模型。安装工具不会自动登录或开通服务。检查工具用 `node cli.mjs check --provider doubao`。

登录、服务开通、试用时长和专用私有桶设置见[豆包接入指南](references/doubao-asr.md)。首次设置后可以保留本机授权和私有桶。确认允许上传所需音频并接受相应费用后，才启用日常云端转写。网页「额度与设置」可以查看用量、取消默认上传。凭证失效或换机后可能需要重新授权。

已有长期授权时照常说「开始自动剪辑」。这次希望在本机完成，就说「这次只在本机剪，不上传」。命令行对应 `--provider local`。仅本次允许豆包上传时使用 `--provider doubao --allow-upload`。两种方式不会自动切换。

## 在网页里剪

1. macOS 双击 `start-mac.command`，Windows 双击 `start-windows.bat`。也可运行 `node server.mjs`，打开[本机工作台](http://127.0.0.1:4173/)。保持终端打开，按 Ctrl+C 停止。
2. 选择「新建剪辑任务」或拖入自己的视频。路径导入直接读取原文件，移动原文件会影响任务。浏览器选择文件会在本机留一份副本。
3. 按需点「豆包转文字」或「口播转文字」。字词时间和换行可能有误，重点核对重录、英文专名和数字。
4. 在右栏粘贴剪辑稿，或从左栏按字词、整句选段。根据提示处理未匹配片段，点「检查剪点」试听，确认后导出。也可点「让 AI 帮我剪辑」接续当前任务。

## 从文字到成片

| 操作 | 结果 |
| --- | --- |
| 左侧点字、双击、拖选 | 试听原片、纠正字词、选择连续原话 |
| Shift 分别点两端 | 跨句选择，按 Esc 取消 |
| Alt 或 ⌥ 悬停、单击 | 查看该词的画面、定位到词尾 |
| 右侧点剪辑稿片段中的任意字 | 精准跳到该字开播（Alt 单击定位词尾），播放时同步黄底跟读 |
| 在片段卡片或全文中划选后点「剪掉选中」 | 按整个识别词删除中间一段并合拢，受影响的片段重新断行。删除前可试听选区 |
| 片段卡片 / 「全文编辑」 | 默认展示剪辑稿片段（支持拖顶栏排序、重选遍次、改选、插入、保留停顿和批量删除），按需切「全文编辑」整篇粘贴稿件 |
| 「字幕预览」 | 在成片、原片、自动断行对照间切换。编辑分段只改换行，改字在左栏完成 |
| 「导出文字」 | 逐字稿 TXT、整句 SRT、原片字幕、剪辑稿、成片字幕和剪辑时间表 JSON |
| 播放条、上个或下个剪点、倍速 | 根据原片或成片计时。黄色标记跟随当前字，关闭「跟读」可自由滚动 |
| 空格、左右方向键、Shift 加方向键 | 播放暂停、按一帧时长微调、前后跳 5 秒。输入框里保留正常输入 |
| Ctrl 或 ⌘ 加 F、B、Z | 搜索当前栏、切换任务栏、撤销。再按 Shift 和 Z 可重做。按 ? 查看更多 |

宽屏默认把画面停在左侧。点「浮窗」可拖动、放大或收起预览。浏览器无法解码的视频会尝试在本机生成较小的兼容预览。预览按稿跳播，跨剪点时流畅度取决于浏览器和素材解码速度。浅底黑字和柔黑底在预览与导出时共用配色。不同平台的字体及圆角可能略有差异。

一镜到底只加字幕时，保持剪辑稿为空，在「字幕预览」里选择「原片字幕」整理断行。导出会保留完整画面、原片帧时间和首尾静音。默认保留原声（降噪关、响度关、0 dB）且不配乐、不换配音时，AAC 原声可直接复制，避免重复编码。烧录字幕仍需要重新编码画面。

选段后按剪辑稿顺序拼接，停顿规则仅处理段内长空白。配乐会循环并避让人声，替换配音按成片开头对齐，短则补静音、长则截到片尾。保留原片分辨率或缩至长边 1920，输出 H.264 MP4，有音频时编码为 AAC。未安装 deepFilter 会用加强降噪。

## 口播声音

初次使用保留原声。降噪和响度分别关闭，音量为 0 dB。单独选择降噪不再触发 −14 LUFS，包括旧任务中缺少响度字段的情况。已经保存的响度选择继续生效。

- 「自动拉齐响度」会先压缩动态，再按目标响度调整录音。未选段时处理整条原片，有剪辑稿时按文字卡分别处理。原片里一起录下的环境声也会变化。降噪单独控制，另加的配乐最后混入。
- 口播通用目标为 −14 LUFS，饱满响亮目标为 −12 LUFS。短于一秒的片段参考附近录音，接近静音时避免放大。「全稿音量」可以单独使用，也可以在拉齐后统一微调。配乐和微调会影响成片实际响度。
- 在右侧文字卡点声波图标，只修改这一段。降噪、响度可分别跟随全稿或覆盖。音量在全稿基础上增减。用「听本段」或「听前后」试听，后者额外带前后各一秒。「恢复跟随全稿」只清除此段的微调。字幕换行和自动去停顿不改变声音单位。
- 「设为我的默认」只把全稿音量、降噪和响度保存到当前工作台的 `data/voice-defaults.json`，供网页、CLI 和 MCP 下次导入素材使用。分段微调、配乐和配音不随默认设置保存。旧任务及其副本沿用各自设置。「取消个人默认」只影响后续导入。「恢复原声」清除当前任务的全稿与分段处理、配乐和配音，可撤销。
- 选了替换配音时按整轨处理，原片各段的微调暂时停用。配乐只在整条成片上混合一次。使用「按剪辑稿连播」试听，已处理的成片音轨会在本机缓存，导出时复用。拖动音量条可即时听大致变化，松手后以生成完成的音轨为准。「对比原声」仅切换监听，不改导出。
- 「让 AI 帮我剪辑」中的「优化口播声音」可以生成给助手的调声提示词。用 `node cli.mjs audio-check 任务ID` 或 MCP `inspect_audio` 在本机只读检查各段原声。疑似底噪根据低音量区间估计，连续讲话和背景音乐可能造成误判，请结合原声复听。

### 只让助手参考口播响度

希望手动导入保留原声、委托助手剪口播时才匹配响度，可以在工作台数据目录创建 `agent-voice.json`，例如 `{"targetLufs": -14}`。用自己认可的成片响度替换示例值。删除该文件即可取消参考。

配置后，CLI 的 `outline`、`audio-check` 和 MCP 的 `get_outline`、`inspect_audio` 会返回 `agentTargetLufs`。助手据此测听并按需调整副本。此数值不会直接写入任务，也不会触发降噪或改变「设为我的默认」。无声视频和已替换配音的任务跳过该参考。

组合编辑 `validate-edit` / `edit` 或 MCP `validate_edit` / `apply_edit` 可只传声音设置。下面示例把全稿目标设为 −14 LUFS，仅给选定段落加标准降噪与 2 dB。需换成实际的版本和片段编号。默认建副本，原稿不变。

```json
{
  "expectedUpdatedAtMs": 1700000000000,
  "audioSettings": {"audioLoudness": "lufs14", "audioEnhance": "off", "audioGainDb": 0},
  "blockAudio": [{"id": "take_2", "settings": {"audioEnhance": "standard", "audioGainDb": 2}}]
}
```

片段只传要修改的字段。字段设为 `null` 可恢复该项跟随，整段 `settings` 设为 `null` 则清除本段所有微调。传完整 `blocks` 时保留现有片段 id 以继承微调，也可以在单个片段中用 `audio` 指定该段的全部声音选项。

## 导出到哪里

点右栏底部「导出到」可选择文件夹或粘贴已有文件夹的绝对路径。选「仅本次导出」会立即开始，原设置不变。选「保存目录」让本任务和以后从它创建的副本记住这个目录，之后点「一键导出 MP4」即可。点「恢复默认」再保存，回到工作台的 `data/exports`。不会移动旧成片。目录失效或不可写时会报错，可重新选择。

MP4 和配套 SRT 放在同一个目录，文件名自动带时间和随机标识。有字幕时关闭烧录仍会生成 SRT。单独点「导出文字」或下载链接时，浏览器按自己的下载设置另存一份。

无论从网页、命令行还是 MCP 提交，渲染都由独立的本机进程按开始时的版本执行。可以继续改稿、刷新网页或关闭发起端。重新进入同一任务即可查看进度。右下角的「记录」显示所在目录、导出来源、播放、下载、复制路径和打开文件夹。停止导出只清理本次临时文件，进入最终校验后不再接受停止请求。只有成功的成片计入历史。

## 接入 AI 助手

需要能够读取本机工作台目录并运行命令的助手。打开工作台，点「让 AI 帮我剪辑」，选校正、按稿剪辑或排字幕等意图，补充要求后复制给助手。浏览器本身不会把逐字稿发送给大模型。

- 便携使用时让助手读取本目录 `SKILL.md`。若助手支持 `~/.agents/skills`，运行 `node scripts/install-skill.mjs` 安装。工作台搬家或升级后在新目录运行 `node scripts/install-skill.mjs --update`，旧版技能会先备份。`--dir "技能父目录"` 可安装到指定位置。重开助手会话以重新发现技能。
- 整条首剪用 `node cli.mjs smart-start "A.mov" "B.mp4" --full`（MCP `start_smart_cut`），已有任务用 `--task 任务ID`。加 `--offline` 只用已有整稿或本机缓存。助手按返回的全局句序和各段来源选段，检查 `hasMore` 并按需翻页。局部查改仍用下文的区间命令。
- 用 `node cli.mjs validate-edit 任务ID --file edit.json --compact` 预检，核对后直接用 `node cli.mjs smart-finish 任务ID --file edit.json`（MCP `finish_smart_cut`）。沿用组合编辑格式，须提供本次版本和选段。它会另存一个副本并同步导出，支持指定本次 `--output-dir`。中断时先按副本 ID 和 jobId 查导出记录。
- 命令行入口为 `node cli.mjs help`。预检 `validate-edit` 不写入。`edit` 一次校验校正、剪辑稿和字幕断行，默认落成一份新副本。网页会显示「打开副本」。也可以使用 `http://127.0.0.1:4173/?task=任务ID`。直接在网页编辑作用于当前任务，重要版本可先手动「建副本」。
- 支持本地 stdio 的宿主可启动 `node`，参数填 `mcp-server.mjs` 的绝对路径，服务名用 `ai-cut`。工具参数见 `SKILL.md` 和 `tools/list`。未配置这项服务也能使用命令行。
- 多个入口统一使用同一工作台目录。自定义数据位置时给网页、CLI 和工具进程设置相同的 `JACKAICUT_LITE_DATA_DIR`。手动更改和 AI 同时发生时会校验版本，有冲突可先复制本地全文再重新读取。撤销与重做最多保留 30 步，服务重启、外部改写或使用其他任务后可能失效。

### 助手转写与局部修改

助手复用已有稿和缓存。缺稿时根据本次选择和授权识别。只改某一处就指定那一段。整条素材超过 10 分钟时，助手根据任务范围传 `--full`。用 `node cli.mjs asr-policy` 或 MCP `get_asr_policy` 查看默认行为。

下表命令省略 `node cli.mjs`。起止时间使用原片毫秒，含起点、不含终点。例子取 42 分 10 秒到 42 分 40 秒。

| 需求 | CLI | MCP |
| --- | --- | --- |
| 在已有稿里找一句话 | `transcript 任务ID --find "关键词"` | `get_transcript` 传 `query` |
| 读取已有稿的一小段 | `transcript 任务ID --start-ms 2530000 --end-ms 2560000 --with-words` | `get_transcript` 传 `startMs`、`endMs`、`includeWords:true` |
| 核对任务的一小段，缺稿才识别 | `transcribe 任务ID --start-ms 2530000 --end-ms 2560000` | `transcribe_task` 传 `taskId`、`startMs`、`endMs` |
| 不建任务，直接查录音 | `transcribe --media "录音路径" --start-ms 2530000 --end-ms 2560000` | 用 `mediaPath` 代替 `taskId` |
| 整条新视频生成逐字稿 | `transcribe 任务ID --full` | `transcribe_task` 传 `taskId` 和 `full:true` |

`transcript` 只读，不发起识别。筛选结果按原稿句序编号，跨边界的词完整保留。分页起点按筛选结果计数。局部 `transcribe` 只提取指定音频，时间自动换算回原片毫秒。同一段音频命中本机缓存时不必重复转写。直接读文件时请给起止时间，整条需指定 `--full`。

缺稿视频只检查时，不会把局部结果写进原任务。要改这一段，可以在任务的区间识别命令加 `--save-range-copy`（MCP `saveRangeCopy:true`），在返回的副本上继续校正或剪辑。局部副本用 `transcriptRange` 标记识别范围，导出保留区间外原片，字幕只覆盖识别区间。已有稿的任务直接读目标部分，按常规编辑流程创建副本。

### 导出接口

所有调用都指向明确的 `taskId`。新项目的默认目录、已保存的任务目录、本次请求的 `outputDir` 依次生效，本次指定的目录优先。以下命令在工作台目录执行，用实际 ID、版本和路径替换示例占位符。

| 目的 | CLI（`node cli.mjs` 后接） | MCP |
| --- | --- | --- |
| 读取当前目录、版本、历史成片 | `list-exports 任务ID` | `list_exports` |
| 为本任务保存目录 | `export-dir 任务ID --output-dir "绝对路径" --expected 版本` | `set_export_directory` 传 `outputDir` 和 `expectedUpdatedAtMs` |
| 恢复默认目录 | `export-dir 任务ID --reset --expected 版本` | 同上，`outputDir` 传空串 |
| 发起一次后台导出 | `export 任务ID --expected 版本 --output-dir "绝对路径" --async` | `export_video` 传 `expectedUpdatedAtMs`、`outputDir`、`wait: false` |
| 查进度和结果 | `export-status 任务ID --job 导出编号` | `get_export_status` 传 `jobId`，可省略查最近一次 |
| 停止指定的一次导出 | `cancel-export 任务ID --job 导出编号` | `cancel_export` 必须传 `jobId` |

省略单次目录会沿用任务设置。默认同步等待完成，按上表异步提交可先取得 `jobId`，再用任意入口查询。一个任务同时只能进行一次导出。遇到 `EXPORT_BUSY`，用返回的编号查询。状态有 `idle`、`running`、`cancelling`、`cancelled`、`succeeded`、`failed`。成功后从 `result.outputVideoPath` 和 `result.outputSrtPath` 获取文件位置。老版本成片从历史列表查看。

网页的接口位于 `/api/tasks/<taskId>` 下。用 `POST /export` 启动，`GET /export-status?jobId=…` 查询，`POST /cancel-export` 传 JSON 对象 `{"jobId":"…"}` 停止，`GET /exports` 查看历史。后台导出逻辑在 `core/export-jobs.mjs`，渲染由 `core/export-worker.mjs` 调用 `core/exporter.mjs` 完成。接入新功能时优先复用核心操作及校验，让网页、CLI 和 MCP 各自负责接收参数、展示结果。剪辑判断和工作顺序写在 Skill 中。

## 数据与识别

任务保存在 `data/tasks`，默认导出在 `data/exports`，后台导出状态在 `data/export-jobs`，本地上传副本在 `data/uploads`，识别缓存及兼容预览在 `data/cache`。副本共用素材，删除任务不会删除源视频或清理已导出的文件。备份需连同素材和自选目录中的成片一起保存。**给其他人分发请使用不含 data 的干净包**，不要拷贝个人凭证、缓存、任务或视频。

本机模式使用 [sherpa-onnx](https://k2-fsa.github.io/sherpa/onnx/pretrained_models/offline-paraformer/paraformer-models.html) 和 [Paraformer 中文模型](https://huggingface.co/csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14)。下载器固定模型版本并核对 SHA-256，模型存放在 `bin/`，没有打包进源码。模型自带中英文词表，按字词起点估算词尾和停顿。识别音频用完清理，仅保留本机稿件和转写缓存。可以手动把同一版本的 `model.int8.onnx` 与 `tokens.txt` 放在一个目录，执行 `node scripts/install-model.mjs --from "模型目录"` 后重新运行安装命令。

如需换用你自己信任的本机程序，设置环境变量 `JACKAICUT_LOCAL_ASR_CMD`，可用 JSON 数组指定命令和参数，例如 `["node","D:\\识别工具\\run.mjs","{audio}","{out}"]`。程序读取单声道 16 kHz WAV，将 UTF-8 JSON 写入 `{out}`。`words` 是按时间排序的字词数组，每个词含唯一 `id`、`text`、`beginMs`、`endMs` 和可选 `punctuation`。可选 `sentences` 按顺序给出 `id`、`text`、`wordIds`、`beginMs`、`endMs`。不提供分句时作为整段处理。

## 验证

`npm test` 使用临时目录、合成视频和回环模拟服务，覆盖时间映射、校正、重复录制、选区删除、保存与回滚、本机转写、分段计时和缓存、AI 调用、网页接口、混音和实际渲染。测试不用个人素材。

## 反馈与许可

反馈问题时请提供系统、Node.js 版本、复现步骤和去掉个人信息的报错。请勿上传整个 `data/`、原始素材、逐字稿、授权文件、访问密钥或带签名的链接。

本项目原创代码与文档按 [MIT 许可](LICENSE)发布。第三方模型、FFmpeg、[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)、[火山引擎 CLI](https://github.com/volcengine/volcengine-cli)、[存储工具](https://github.com/volcengine/ve-storage-uni-cli)及 SDK 使用各自的许可，源码包不附带这些二进制文件和模型。
