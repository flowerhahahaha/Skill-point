const NOTION_API_KEY = process.env.NOTION_TOKEN;
const DATABASE_ID = process.env.NOTION_DATABASE_ID;

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!NOTION_API_KEY || !DATABASE_ID) {
    return res.status(500).json({ error: '环境变量未配置' });
  }

  try {
    if (req.method === 'GET') {
      const response = await fetch(`https://api.notion.com/v1/databases/${DATABASE_ID}/query`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${NOTION_API_KEY.trim()}`,
          'Content-Type': 'application/json',
          'Notion-Version': '2022-06-28',
        },
        body: JSON.stringify({ page_size: 100 }),
      });

      const data = await response.json();
      if (!response.ok) return res.status(response.status).json({ error: data.message || 'Notion API 错误' });

      const entries = [];
      const colors = {}; // 用来存放全局唯一的领域颜色映射

      (data.results || []).forEach(page => {
        const p = page.properties || {};
        const title = p['成就']?.rich_text?.map(t => t.plain_text).join('') || '';
        const date = p['日期']?.date?.start || '';
        const areas = p['领域']?.multi_select?.map(opt => opt.name) || [];
        
        // 获取配色文本（如果是文本字段）
        let colorText = '';
        if (p['领域配色']?.type === 'rich_text') {
          colorText = p['领域配色']?.rich_text?.map(t => t.plain_text).join('') || '';
        }

        // 🎯 核心逻辑：按空格拆分色号，和领域一一对应
        if (areas.length > 0 && colorText.trim()) {
          const colorArray = colorText.trim().split(/\s+/);
          areas.forEach((area, index) => {
            if (colorArray[index] && /^#[0-9a-fA-F]{3,6}$/.test(colorArray[index])) {
              colors[area] = colorArray[index]; // 存进字典
            }
          });
        }

        // 只有有日期和标题的，才算作正常的成就记录
        if (date && title) {
          entries.push({ id: page.id, date, title, areas });
        }
      });

      return res.status(200).json({ entries, colors });
    }

    if (req.method === 'POST') {
      let body = req.body;
      if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch (e) {
          return res.status(400).json({ error: '请求体格式错误' });
        }
      }

      const { date, title, areas } = body || {};
      if (!date || !title) return res.status(400).json({ error: '缺少日期或成就内容' });

      const properties = {
        '日期': { date: { start: date } },
        '成就': { rich_text: [{ text: { content: title } }] },
        '领域': { multi_select: (areas || []).map(name => ({ name })) },
      };

      const response = await fetch('https://api.notion.com/v1/pages', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${NOTION_API_KEY.trim()}`,
          'Content-Type': 'application/json',
          'Notion-Version': '2022-06-28',
        },
        body: JSON.stringify({
          parent: { database_id: DATABASE_ID },
          properties,
        }),
      });

      const data = await response.json();
      if (!response.ok) return res.status(response.status).json({ error: data.message || 'Notion 创建失败' });

      return res.status(200).json({ success: true, entry: { id: data.id, date, title, areas } });
    }
  } catch (error) {
    return res.status(500).json({ error: error.message || '服务器内部错误' });
  }
};
