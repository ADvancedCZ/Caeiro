-- Fictional chats, facts and grants. No user or company data.
INSERT INTO chat VALUES
 ('project', '北辰 · 项目协作', 'north', '内部群', 1, 1, 1, 0, 'draft'),
 ('client',  '北辰 · 客户沟通', 'north', '外部群', 1, 1, 0, 0, 'draft'),
 ('dev',     '北辰 · 研发小组', 'north', '内部群', 1, 1, 2, 1, 'draft'),
 ('design',  '设计周会', 'studio', '内部群', 1, 1, 1, 0, 'observe'),
 ('private', '个人聊天', 'personal', '私聊', 1, 1, 0, 0, 'off');

INSERT INTO fact VALUES
 ('review', 1, 'north', 'review', 1, 1, '评审安排在周四 14:00，地点是 3 号会议室。'),
 ('release', 1, 'north', 'release', 0, 0, '原定周五交付。'),
 ('release', 2, 'north', 'release', 2, 1, '内部排期改为周一交付。'),
 ('checks', 1, 'north', 'checks', 1, 1, '已核对 8 项验收记录，7 项通过，剩下 1 项待复测。');

INSERT INTO audience_grant VALUES
 ('project', 1, 'review', 1, 1, 1),
 ('dev',     1, 'review', 1, 1, 1),
 ('client',  1, 'release', 1, 1, 1),
 ('dev',     1, 'release', 2, 1, 1),
 ('project', 1, 'release', 2, 1, 0),
 ('dev',     1, 'checks', 1, 1, 1);
