# API 参考（命令速查）

由 `node src/bridge.mjs help` 生成，v1.8。worker 协议：claim 返回 protocol:2，含 scope/scopeHint/styleGuide/context/contextSummary/repeatHints/messages/senders/intentHints/groupHeat/attachments(kind+hint)/pushQuotaRemaining；reply spec 见 README。

```
用法：node src/bridge.mjs <命令>
  run                 启动网关（常驻）
  status              队列/网关/配额状态（JSON）
  doctor [--online] [--quiet]  一键自检；--quiet 只输出问题（cron 用）
  claim / reply <batch>  worker 领取与回填（spec 走 stdin）
  push [--urgent] [--at ISO] [--wakeup] [--template remind|alert|daily|done]  主动推送（stdin 文本或 JSON，模板变量走 JSON）
  push-file <path> [说明] / remind <分钟> <内容> / recall
  group-bind（群聊已无需绑定，仅兼容）/ channel-bind / dm-bind   生成绑定码
  bindings / groups / group-unbind|channel-unbind|dm-unbind <序号>
  group-info / group-members|join-requests|group-blacklist|group-mute-state <群序号>
  join-approve <群序号> <member_openid> [申请ID] [--reject] [理由]
  guilds / channels <guild_id>   频道与子频道列表
  menu / panel / share / info    菜单、指令面板、分享链接、资料
  api <METHOD> <path> [json] [--yes]  官方接口通用透传（QQ_API_CONFIRM=1 时写操作需 --yes）
  scheduled / scheduled-cancel <oid>  定时推送列表 / 取消
  restore <备份文件>             恢复队列备份（网关须停止）
  stats [--csv] [--days N]       按日运营数据导出（JSON/CSV）
  mock                           无凭据本地仿真（内存队列跑通 claim/reply）
  wake / purge                   Hook 唤醒判断 / 清空队列
```
