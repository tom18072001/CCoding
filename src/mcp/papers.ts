import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { searchPapers } from '../tools/web.js';
import { serveStdio, type McpTool } from './stdio.js';

/**
 * Máy chủ MCP `papers` của CCoding (chỉ đọc): tra bài báo trên OpenAlex cho agent chạy claude-cli — runtime này không dùng được
 * `search_papers` của vòng công cụ CCoding. CCoding chỉ cấp khi dự án/nhiệm vụ nhãn Công khai/Nội bộ và `tools.web` bật (docs/MCP.md).
 * Chạy: node dist/mcp/papers.js  (CCODING_MCP_MAX = trần ký tự kết quả)
 */
export const papersTools: McpTool[] = [
  {
    name: 'search_papers',
    description:
      'Tìm bài báo khoa học trên OpenAlex (chỉ mục học thuật mở): tiêu đề, năm, venue, số trích dẫn, tác giả, DOI, tóm tắt. Dùng để tìm nguồn có DOI thật thay vì nhớ; lọc theo năm/venue, sắp theo trích dẫn.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Từ khóa tìm kiếm (tiếng Anh cho kết quả tốt nhất)' },
        limit: { type: 'number', description: 'Số kết quả, 1–25 (mặc định 10)' },
        year_from: { type: 'number', description: 'Từ năm' },
        year_to: { type: 'number', description: 'Tới năm' },
        venue: { type: 'string', description: 'Lọc theo tên hội nghị/tạp chí (chứa chuỗi này)' },
        sort: { type: 'string', enum: ['relevance', 'cited'], description: 'relevance (mặc định) hoặc cited — nhiều trích dẫn trước' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    run: (args, signal) => searchPapers(args, signal),
  },
];

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void serveStdio({ name: 'ccoding-papers', version: '1.0.0' }, papersTools, { maxResultChars: Number(process.env.CCODING_MCP_MAX) || 20_000 });
}
