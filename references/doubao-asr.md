# 豆包录音文件识别怎么开通？20 小时怎么领？

**可以直接让智能体帮你配置豆包转写。** 想一直用豆包，可以说「帮我配置豆包。我同意建专用私有桶，以后主动交给 AI Cut 剪辑或转写的素材，允许上传所需音频并按量计费。本机识别的要求优先。」选择本机识别时可以跳过本文。

## 先确认能领多少

截至 2026 年 12 月 25 日，火山引擎的[计费概述](https://docs.volcengine.com/docs/doubao-voice/billing-overview?lang=zh)列出，**豆包录音文件识别模型 2.0 可试用 20 小时，有效期半年**。这是语音识别时长，实际可领数量、适用服务和到期日看你自己控制台的记录。

- **刚注册**　按提示完成实名认证，再看首次开通时提供的试用礼包。注册成功后仍要核对领取结果。
- **已经有账号**　先查「开通管理」里的模型状态和剩余时长。已有账号也可以查看自己是否还有试用资格。官方说明首次开通礼包只赠一次，另建项目不会再送。见[新版快速入门](https://docs.volcengine.com/docs/doubao-voice/quick-start-new-console?lang=zh)。
- **只想免费试用**　看不到试用入口或剩余免费时长时，先停下，不用为了找赠送额度去转正式版、充值或买资源包。转正式版可能使试用额度失效，已启用后付费的服务可能在额度用完后产生账单。

## 在哪儿开通

1. 进入[火山引擎 · 豆包语音控制台](https://console.volcengine.com/speech/new/overview?projectName=default)，登录自己的账号。初次使用按页面提示完成注册和实名认证。
2. 核对左上角的项目。首次快捷开通的礼包先看默认项目 `default`。进入左侧「开通管理」，找到 **豆包录音文件识别模型 2.0**。已经录好的口播选「录音文件识别」，不要误选「流式语音识别」或「语音合成」。
3. 新用户若看见首次开通礼包，先读清包含哪些服务和费用条件。页面若单列「试用」，按试用流程领取。只有正式开通或付费选项时，先核对项目和资格。无需为了剪片一次性开通全部模型。
4. 回到「开通管理」，打开该模型的「服务详情」，核对可用状态、**剩余免费时长、到期时间和计费方式**。仅显示「已开通」还不能证明有 20 小时可用。若显示的是并发数，继续找试用额度或资源包详情。界面以[官方控制台指引](https://docs.volcengine.com/docs/doubao-voice/console-guidance?lang=zh)为准。

## 让智能体完成配置

优先使用工作台命令。网页仅用于 CLI 覆盖不了的页面操作，例如实名、核对试用条款和设备授权。智能体能操作浏览器时，可以用自己的浏览器能力帮忙导航，用户自行登录、阅读费用、确认条款。浏览器操作工具不是安装依赖。

### 1. 装云端工具

本版本使用 Node.js 20+、npm、FFmpeg、FFprobe 和 Go 1.22+。Go 用于从源码编译官方 SDK 的临时链接工具。进入项目根目录运行如下命令。

```sh
npm run setup:doubao
node scripts/doubao.mjs status
```

安装会联网获取官方依赖，不下载本机语音模型。预装了本机模型的电脑可以保留原有模型。若只想检查已安装工具的 12 项命令，运行 `node scripts/volc-preflight.mjs`，只做预演，不登录或创建云资源。

### 2. 一次配置，后续直接剪辑

先运行 `node scripts/doubao.mjs status` 和 `node cli.mjs asr-policy`。如果已经设置，直接使用原配置。选用默认豆包时，请先确认使用自己的火山账号、北京区、default 项目，以及存储费用和日常语音识别费用。只有同意这些条件后才执行下面的配置命令。

```sh
node scripts/doubao.mjs setup --confirm-storage --allow-upload
```

智能体会优先复用已有会话。需要授权时，用户本人在官方浏览器页面核对设备码并登录。脚本检查身份、语音服务和 API 权限，在有需要时创建工作台专用的私有桶，然后记住选择。不会为每一条视频重新建桶。只进行单次转写时，依次用 `login`、`verify` 和经授权的 `init --confirm-storage`，跳过保存默认设置。

工具通过[官方接口](https://docs.volcengine.com/docs/doubao-voice/list-api-keys-pull-api-key-list?lang=zh)在进程内调用默认项目第一把可用的语音 API Key，无需把密钥发给智能体。不会自动生成或删除密钥。服务未开通时请本人检查[官方控制台](https://console.volcengine.com/speech/new/overview?projectName=default)。只允许该工作台使用自己的专用桶。新桶默认私有，临时音频位于 `asr/`，设置一天过期兜底。[统一凭证](https://docs.volcengine.com/docs/torch-object-storage/configure-ve-tos-cli-credential?lang=zh) · [对象存储计费](https://docs.volcengine.com/docs/torch-object-storage/Billingoverview-2?lang=zh) · [过期规则](https://docs.volcengine.com/docs/torch-object-storage/put-bucket-life-cycle?lang=zh)

### 3. 确认配置、看用量或切换方式

登录资料保存在工作台的私有数据目录，访问凭证过期后按需通过[官方 CLI 的自动续期机制](https://github.com/volcengine/volcengine-cli/blob/master/docs/2-Authentication.md#console-login)静默刷新并写回。正常关闭网页、重启程序、同目录升级不会主动退出。不要清空或共享 `data/private/`，不要复制带登录信息的整个工作台给别人。授权撤销、刷新凭证失效或换机时可能需要再次登录。遇到网络问题先重试验证，不要反复创建云资源。

| 操作 | 在工作台执行 |
| --- | --- |
| 查看登录缓存并尝试静默续期 | `node scripts/doubao.mjs session` |
| 确认语音服务和桶权限 | `node scripts/doubao.mjs verify` |
| 查看免费、付费时长和余额状态 | `node scripts/doubao.mjs quota` |
| 恢复同一账号的授权 | `node scripts/doubao.mjs login` |
| 已有桶，授权日常使用豆包 | `node scripts/doubao.mjs use-doubao --allow-upload` |
| 取消自动上传，保留账号和专用桶 | `node scripts/doubao.mjs use-local` |

网页左下角的「额度与设置」可以查看用量和切换默认方式。用完免费包后，仍有余额的后付费账号可以按官方规则继续使用。余额不足或欠费时，请本人到[火山引擎费用中心](https://console.volcengine.com/finance/fund/recharge)核对，不自动充值。时长包及账户余额状态分别取自[语音资源包接口](https://docs.volcengine.com/docs/doubao-voice/resource-packs-status-effect-package-status-information?lang=zh)和[账务接口](https://docs.volcengine.com/docs/billing-center/query-balance-acct-query-user-account-balance-information?lang=zh)。没有查询权限时明确提示无法核实，不能推算为余额为零。以实际账单为准。

### 4. 剪自己的口播

已设置默认豆包时，把自己的口播交给智能体，说「开始自动剪辑」。网页用户点击「豆包转文字」即可转写。只想这一次留在电脑上就说「这次只在本机剪，不上传」。

```sh
node cli.mjs smart-start "口播.mp4" --full
```

只查一个区间时，用 `node cli.mjs transcribe 任务ID --start-ms 10000 --end-ms 20000`。未授权日常使用时，单次获准调用豆包再追加 `--provider doubao --allow-upload`。本次只用本机时传 `--provider local`。已有逐字稿时智能体会复用，核对返回的 `recognition`。需要用豆包明确重转已有任务时，用 `transcribe 任务ID --full --provider doubao --allow-upload --force`，保留原任务并另建副本。没有上传授权时不要使用这些云端命令。

AI Cut 在本机提取选定范围的单声道音频，上传到专用私有桶。独立请求临时链接比对文件开头，确认匿名直接读取被拒后，通过[标准版接口](https://docs.volcengine.com/docs/doubao-voice/task-submission-http-1?lang=zh)提交。实际使用的资源 ID 是 `volc.seedasr.auc`。AI Cut 不上传原始视频。智能体如何处理你拖入的附件，取决于所用服务。

提交状态未知或查询超时时，使用同一文件、同一范围和原任务继续查询，不要换路径重传或手动删除缓存。恢复后核对是否有清理警告。字词时间以实际返回为准，若几遍重录归在同一句，使用字词编号选段。当前音频处理上限 4 小时，长任务还须考虑[临时链接与登录的有效期](https://docs.volcengine.com/docs/torch-object-storage/generatepre-signed-url-spresign?lang=zh)。短片通过不能保证所有长片都能成功。

### 5. 日常保留，停用时再退出

成功后自动尝试删除本次临时音频。日常剪辑完成后，保留登录和专用桶，下面的命令无需执行。发现清理提示时，使用同一账号恢复授权并检查工作台专用桶。对仍在处理的任务不要提前删桶。若只做一次临时验收，确认不再使用这个桶且桶已空，再运行如下命令。

```sh
node scripts/doubao.mjs remove-empty --confirm-cleanup
node scripts/doubao.mjs logout
```

删除只针对工作台记录的专用空桶。退出时同时关闭默认上传并清理本工作台的本地登录缓存，已签发的临时凭证可能在到期前仍然有效。不要分发 `data/`、`bin/` 里的用户自备文件、密钥、登录缓存或签名地址。

### 为什么需要官方 SDK

macOS 验证过 [ve](https://github.com/volcengine/volcengine-cli) 2.0.9 与 [ve-tos-cli](https://github.com/volcengine/ve-storage-uni-cli) 1.0.4。该组合的统一授权模式下，直接用 CLI 生成的签名链接单独访问曾返回 403。AI Cut 用[官方 Go SDK](https://docs.volcengine.com/docs/torch-object-storage/standard-presigned-url-go-sdk?lang=zh)复用本次登录生成仅需 URL 的 GET 链接。仅凭 CLI 显示上传成功不能确认豆包可用。
