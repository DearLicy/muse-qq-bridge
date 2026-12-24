# 群聊 @ 没反应排查清单

桥侧先看：`node src/bridge.mjs status` 的 `eventStats` 与 `intentNames`，
或 `node src/bridge.mjs doctor` 的 `warnings`。

- `intentNames` 含 `GROUP_AND_C2C` = 桥已正确订阅群事件（identify payload 实值见 `intents`）。
- `eventStats` 里连 `GROUP_ADD_ROBOT` 都没有 = 平台从未把任何群事件推给桥，
  问题在 QQ 侧设置，不在桥代码。逐项确认：
  1. 欧鲸鲸在目标群的**成员列表**里能搜到（不是只加了好友/私聊）。
  2. @ 时从成员列表**点选**欧鲸鲸，手动打字打的名字不触发机器人。
  3. 群里点欧鲸鲸头像/机器人设置，「接收群消息」类开关为开
     （关掉时平台发 GROUP_MSG_REJECT，doctor 会报 group-msg-rejected）。
  4. QQ 开放平台该机器人已开通群聊能力（个人机器人默认可能只开单聊；
     在开放平台机器人设置里确认群聊/群消息事件已启用）。
  5. 群类型支持机器人（部分群/频道型群对第三方机器人有限制，换个普通群试）。
- 有 `GROUP_ADD_ROBOT` 但没有 `GROUP_AT_MESSAGE_CREATE` = 机器人进群了，
  但 @ 没触发：多半是第 2/3 项。
- 有 `GROUP_MESSAGE_CREATE`（全量群消息）但没有 `GROUP_AT_MESSAGE_CREATE`
  = 群聊能力已开通、机器人已在群里、平台在推群事件（2026-12-22 05:57
  实测到 3 条）。此时只剩 @ 是否点选的问题；桥 v2.2.1 起同时认
  mentions.is_you 与正文内嵌的 `<@appid>` 标记，没 @ 到机器人的群消息
  会记入 inboundStats 的 group/no-mention:* 子计数（plain=普通群聊、
  mentions-other=@了别人、mentions-bot=提到的是机器人账号但未标 is_you、
  inline-at-other=正文有非 appid 的 <@...> 标记；后两类说明 @ 形状未被
  桥识别，先查桥不要查平台），不再静默。
- 有 `GROUP_AT_MESSAGE_CREATE` 但没回复：看 `inboundStats`（限频等）与
  gateway.log 的 QQ_GROUP_DROPPED / QQ_MESSAGE_EVENT。

验证方法：在群里点选 @欧鲸鲸 发「/help」，然后看 status 的
eventStats.GROUP_AT_MESSAGE_CREATE.count 是否 +1。
