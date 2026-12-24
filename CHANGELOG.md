# Changelog（本地）

## v2.5.0 — 2026-12-24
QQ Bot 空间面板自动刷新任务纳入项目安装规范：新增可机读 `muse/panel-refresh.json`、校验/输出 CLI `muse/panel-refresh.mjs`（`npm run panel-task`）与 Muse 自动安装清单 `muse/install.md`。Muse 安装桥时必须先查现有 cron，缺失时自动创建稳定 ID `qq-bot-panel-refresh` 的静默 Space action 任务，每分钟调用 `qq-bot-kong-jian-mian-ban.refreshSnapshot({force:false})`；已存在则复用并验证，禁止重复创建。177 测试。

## v2.4.0 — 2026-12-24
指令与快捷菜单统一（主人要求群聊私聊同一套、按 Muse 能力匹配，借 Grok bot/Dot 一键生成/快捷入口思路）。新 `src/commands.mjs` 单一注册表：/help /画图 /视频 /语音 /提醒 /投票 /签到 /status /clear /cancel /bind-status，中英文别名、全角/@/大小写/按钮回调统一解析，未知指令本地回帮助。私聊菜单（/v2/menu）、指令面板（/v2/panels c2c 专属）、suggest（仅单聊）与群聊等价物快捷按钮卡（内嵌键盘）同条目同文案，点击与打字同分发。同名同义不提权：群 /提醒 降级指路私聊且绝不排推送、群 /status 不泄队列、群 /cancel 仅取消自己任务、频道/私信媒体与投票明确降级；/画图 等改写为生成请求直达 mediaGuide；投票/签到默认开（QQ_GROUP_PLAY=0 关）、私聊可用。175 测试。

## v2.3.0 — 2026-12-24
生成图片/视频端到端发送修复（主人反馈「在 QQ 里让你生成图片、视频，你不会用 QQ 发送」）。根因多层：Hook worker 指令从未要求生成媒体后把文件放进 reply `files`（且边界条款禁止 claim/reply 外的命令），生成图多为 webp 而 QQ 富媒体不收，群/频道/dm 队列层一律剥 `files`，claim 无媒体生成意图识别，worker 贴 sandbox:// 标记只会原样送达。修复：worker 指令新增生成媒体流程（生成→复制到 `~/workspace/qq-media/`→reply files，禁止只回文字/贴路径）；新 `src/media.mjs`——生成媒体目录白名单（qq-media/avatars/proactivity/your_files，`QQ_MEDIA_DIRS` 可覆盖，realpath 防符号链接逃逸）、格式/大小/存在性人话校验（失败不消耗批次）、webp/bmp→png、非 mp4→mp4(h264)、ogg/m4a→mp3、超大自动压缩（ffmpeg，PIL 兜底，缓存于状态目录 media-cache）；群聊放行生成媒体目录内图片/视频（≤2 个、图 ≤10MB/视频 ≤50MB，限频不变），任意本地文件仍拒绝（改明确报错，不再静默剥离）；频道/dm 平台+SDK 无本地媒体上传，明确报错并引导去单聊/群；reply/push 文本中的 sandbox://、markdown 图片、本地媒体路径自动提取为附件并移除标记（越界/敏感标记移除+计数，不泄漏路径）；claim 新增 media-generation 意图与 mediaGuide 操作说明，styleGuide/scopeHint 同步。167 测试。

## v2.2.2 — 2026-12-23
群 no-mention 子分类计数（plain/mentions-other/mentions-bot/inline-at-other，脱敏不记内容与 id）：2026-12-22 全量群事件涨到 26 条、no-mention 23 条，旧单一计数分不清普通群聊与未识别形状的 @。doctor 修正误诊：已有 GROUP_MESSAGE_CREATE 时不再报「从未收到任何群事件」，改报 group-full-message-but-no-at 并指向子计数。157 测试。

## v2.1.0 — 2026-12-22
embed 消息（官方复核：仅频道/私信，spec+校验+wire，修 reply 校验不带 scope）；图片头嗅探（PNG/JPEG/GIF/WebP 格式+尺寸，超大图缩放提示）；周期提醒（remind --daily/--weekly，发送后自动排下一期，scheduled-cancel 停串）；weekly 周报（默认只打印，--push 手动推）；群玩法默认关（QQ_GROUP_PLAY=1：按钮投票计票+每日签到，本地直答）；styleGuide 语言跟随+QQ_EMOJI 密度；push-voice TTS 钩子（无内置引擎，需 QQ_TTS_CMD）。152 测试。

## v2.0.0 — 2026-12-22
v1.9 未修清单攻坚：proxy-agent TLS 握手总超时+http/https scheme 校验（socks 等 fail-closed）+NO_PROXY 绕行；systemd unit 与实际部署对齐（proxy import/EnvironmentFile/patch-sdk，标注未启用、Hook 仍为生产保活）；claim 双 lease 槽（主人 c2c 与群/频道/dm 并行领取，崩溃不互堵，wake 节流按槽放行）；附件下载 DNS pinning（无代理时连已校验 IP、SNI/Host 保留，关 rebinding TOCTOU；代理模式残余风险文档化）。142 测试。

## v1.9.0 — 2026-12-22
收官审计轮：全量走读+故障注入+升级/回滚兼容。修复 push 被拒消耗幂等键、channel/dm 长回复静默截断、附件全量进内存（改流式落盘）、flush 1条/400ms（改每 tick 排空≤8）、disconnect 清理不全、api --yes 位置、restore 原子替换。134 测试。

## v1.8.0 — 2026-12-22
claim styleGuide/contextSummary/repeatHints/附件 hint、channel/dm 限频对齐、stats 按日导出、mock 仿真+示例 worker+API 参考、doctor 附件/VACUUM 告警、状态权限自愈。112 测试。

## v1.7.0 — 2026-12-22
群聊深化：claim 附带发送者昵称/意图粗分类（含注入嫌疑标记）/群热度；主人优先调度（群风暴不饿死 c2c，claim 与 outbox 双层）；队列层防线（群/频道/私信 files 强制剥离、群回复 2000 字硬截断）；附件文件名净化；新成员欢迎（QQ_GROUP_WELCOME=1 开启，默认关，同群 1 小时一次）；/bind-status 本地直答；scopeStats 运营计数进 status/doctor，doctor 新增 uncertain/failed/限频尖峰阈值告警；群聊使用手册 docs/group-guide.md。102 测试。

## v1.6.0 — 2026-12-22
群聊专项：取消群绑定门槛（任何成员 @即回复，公开+不可信模型、成员5/群15条每分钟限频、群附件媒体限额、群 /help /status /clear、按钮放开）；子频道/私信未绑定引导文案+绑定失败回执+欢迎消息（限频、QQ_UNBOUND_GUIDE 可关）；绑定码解析容错；inboundStats 诊断可见性；群成员/进群事件记录。93 测试。

## v1.5.0 — 2026-12-22
上下文作用域隔离（/clear 只清本会话、history 按作用域保留、context 封顶）、errorDisposition 全表、push 模板、markdownTemplate、ark 校验加深、流式中断 finalize、解绑通知主人、api 写操作 --yes 保险、linkReducer 状态机、三处 fuzz、敏感信息扫描。83 测试。

## v1.4.0 — 2026-12-22
push buttons/ark 对齐、定时推送列表/取消、过期锚点防死循环、worker 协议 v2（scopeHint/配额）、绑定码尝试上限、日志脱敏统一、join-approve 审计、生命周期纯函数、restore 命令、并发测试。71 测试。

## v1.3.0 — 2026-12-22
wire 纯函数层 + 端到端仿真（修复被动回复缺 msg_id 锚点）、push 去重/配额、分段延迟、附件元数据、help、doctor --quiet。62 测试。

## v1.2.0 — 2026-12-22
分片围栏感知、spec 友好校验、doctor 自检、写审计日志、频道列表、schema 版本、附件并发下载。56 测试。

## v1.1.0 — 2026-12-22
主人时区免打扰、群 @ 真发送、按钮 event_id 锚点、上下文去重、发送超时、敏感文件黑名单、群管理命令、绑定管理。44 测试。

## v1.0.0 — 2026-12-22
全公域 intents、四作用域绑定回复、api 透传 49 接口、全事件记录。29 测试。
