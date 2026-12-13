// Synthetic replay. Regenerate with cargo run --locked -- --dashboard.
window.REPLAY = {
  "chats": [
    {
      "audience": "内部群",
      "id": "project",
      "level": 1,
      "mode": "draft",
      "name": "北辰 · 项目协作"
    },
    {
      "audience": "外部群",
      "id": "client",
      "level": 0,
      "mode": "draft",
      "name": "北辰 · 客户沟通"
    },
    {
      "audience": "内部群",
      "id": "dev",
      "level": 2,
      "mode": "draft",
      "name": "北辰 · 研发小组"
    },
    {
      "audience": "内部群",
      "id": "design",
      "level": 1,
      "mode": "observe",
      "name": "设计周会"
    },
    {
      "audience": "私聊",
      "id": "private",
      "level": 0,
      "mode": "off",
      "name": "个人聊天"
    }
  ],
  "events": [
    {
      "author": "许言",
      "body": "评审几点开始？在哪个会议室？",
      "chat": "project",
      "draft": "评审安排在周四 14:00，地点是 3 号会议室。\n（AI 助手回复）",
      "id": 5,
      "route": "draft",
      "ticket": null,
      "time": "09:45"
    },
    {
      "author": "沈然",
      "body": "这周能交付吗？",
      "chat": "client",
      "draft": null,
      "id": 4,
      "route": "review",
      "ticket": null,
      "time": "09:41"
    },
    {
      "author": "陈远",
      "body": "请帮忙核对一下验收记录，有几项没通过？",
      "chat": "dev",
      "draft": "已核对 8 项验收记录，7 项通过，剩下 1 项待复测。\n（AI 助手回复）",
      "id": 3,
      "route": "draft",
      "ticket": 1,
      "time": "09:36"
    },
    {
      "author": "林晓",
      "body": "下一版的草图出来了吗？",
      "chat": "design",
      "draft": null,
      "id": 2,
      "route": "observe",
      "ticket": null,
      "time": "09:28"
    },
    {
      "author": "周可",
      "body": "收到，谢谢！",
      "chat": "project",
      "draft": null,
      "id": 1,
      "route": "ignore",
      "ticket": null,
      "time": "09:12"
    }
  ],
  "inputs": 6
};
