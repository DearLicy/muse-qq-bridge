# Muse 自动安装清单

本文件给负责安装 muse-qq-bridge 的 Muse agent 执行。Node 项目本身不能调用 Muse 的 cron 工具；Muse 必须在安装流程中按本清单自动创建并验证任务，不能只把说明留给用户手动操作。

## 1. QQ 桥与 Hook

1. 完成 QQ 授权、主人私聊绑定和网关启动。
2. 注册 `muse/hook.sh` 事件 Hook，并确认网关在线、`doctor --quiet` 退出码为 0。

## 2. QQ Bot 空间面板

1. 确保存在仅主人可读、可操作的「QQ Bot 空间面板」Space。
2. Space slug 固定为 `qq-bot-kong-jian-mian-ban`。
3. Space 必须发布 `refreshSnapshot` action；参数为 `{ "force": false }`。
4. 面板不得展示凭据、openid、私聊原文或任意本地文件内容。

## 3. 自动创建每分钟刷新任务

先运行：

```sh
node muse/panel-refresh.mjs --check
node muse/panel-refresh.mjs
```

然后由 Muse 执行以下幂等流程：

1. 调用 `cron.list`，查找稳定 ID `qq-bot-panel-refresh`。
2. 若不存在，调用 `cron.add_artifact_action` 创建：
   - `id`: `qq-bot-panel-refresh`
   - `slug`: `qq-bot-kong-jian-mian-ban`
   - `action`: `refreshSnapshot`
   - `args`: `{ "force": false }`
   - `schedule`: `{ "kind": "interval", "every": "1m", "timezone": "Asia/Shanghai" }`
3. 若已存在，禁止创建第二个任务；调用 `cron.view` 核对。配置不一致时用同一 ID 更新为每分钟、同一 Space、同一 action。
4. 任务必须静默运行，不向聊天发送每分钟通知；失败只保留在运行历史中，除非需要用户处理。
5. 创建或复用后调用 `cron.status` 与 `cron.runs` 验证：任务已启用、周期为 `interval@1m`、下一次运行约在一分钟后、最近一次计划运行成功。
6. 只有完成上述验证，才能向用户汇报面板自动刷新已启用。任务已存在且验证通过时，应明确说“已复用现有任务，没有重复创建”。
