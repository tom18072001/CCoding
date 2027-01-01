# MCP theo vai

CCoding **không** cho agent dùng MCP tùy ý. Mặc định không agent nào có MCP: `claude-cli` chạy với `--strict-mcp-config --setting-sources project,local` (không nạp MCP cấp người dùng hay `.mcp.json` của repo), `codex-cli`/`kimi-cli` từ chối chạy khi CLI sẽ tự nạp MCP ([RUNTIMES.md](RUNTIMES.md)). G3 của lộ trình harness mở MCP **theo vai, từng máy chủ một**, chỉ sau khi vòng kiểm chứng bằng máy (G1) đã có: mọi lợi ích của công cụ mới phụ thuộc vào việc kiểm được kết quả bằng máy.

## Cấu hình

```json
"mcp": {
  "servers": {
    "papers": { "builtin": "papers", "network": true, "classifications": ["public", "internal"], "maxResultChars": 20000 },
    "vd-ngoai": {
      "command": "npx", "args": ["-y", "@vendor/mcp-server"],
      "tools": ["search"], "pin": "3f0c…", "maxResultChars": 8000,
      "classifications": ["public"], "network": true, "phases": ["execute", "revise"]
    }
  },
  "grants": { "research": ["papers"] }
}
```

- **`grants`** — khóa là id agent, vai (`role`) hoặc id phòng; giá trị là id máy chủ. **Rỗng = không ai có MCP** (mặc định). Đặt trong `ccoding.local.json` của máy.
- **Máy chủ dựng sẵn `papers`** (`dist/mcp/papers.js`, chỉ đọc): `search_papers` tra OpenAlex. Dành cho Phòng Nghiên cứu chạy `claude-cli` — runtime này không có `search_papers` của vòng công cụ CCoding, chỉ có WebSearch chung. Cấp: `"grants": { "research": ["papers"] }`.
- **Máy chủ ngoài** luôn chạy sau **proxy của CCoding** (`dist/mcp/proxy.js`), bắt buộc có `tools` (danh sách công cụ cho phép) và `pin` (mã băm định nghĩa công cụ). Thiếu một trong hai thì không cấp (`ccoding mcp list` báo lý do). Proxy:
  1. chỉ để lộ và cho gọi công cụ trong `tools`;
  2. băm tên + mô tả + lược đồ của các công cụ đó; lệch `pin` (máy chủ đổi định nghĩa âm thầm — kiểu "rug pull", mô tả công cụ là chỗ cài lệnh cho model) thì **không cấp công cụ nào** trong lượt đó;
  3. cắt kết quả ở `maxResultChars`, bỏ nội dung không phải chữ (ảnh, tệp nhúng), không chuyển stderr của máy chủ vào kênh agent.
- **Điều kiện cấp cho một lượt gọi** (mã quyết định, `src/mcp/grant.ts`): agent/vai/phòng có trong `grants`; runtime nhận cấu hình MCP riêng (hiện chỉ `claude-cli` không bật `userSettings`); nhãn nhiệm vụ nằm trong `classifications` (mặc định Công khai + Nội bộ); máy chủ `network` cần `tools.web: true`; pha nằm trong `phases` (mặc định plan, execute, revise, review).
- Mỗi lượt gọi được cấp nhận một tệp `--mcp-config` tạm trong `data/runs/<nhiệm vụ>/mcp/` và chỉ các tên `mcp__<id>__<công cụ>` tương ứng trong `--allowedTools`. Lần đầu một máy chủ được cấp cho nhiệm vụ: log `mcp.grant`, ghi vào `task.mcpServers` (kiểm toán dữ liệu của nhiệm vụ đã có thể tới máy chủ nào).

## Lệnh

```powershell
ccoding mcp list          # máy chủ, công cụ, ghim, nhãn, cấp cho ai, dùng được không
ccoding mcp pin vd-ngoai  # khởi động máy chủ (không qua proxy), in tên công cụ + mã băm để ghim
```

Trước khi ghim: đọc mô tả từng công cụ (mô tả đi thẳng vào ngữ cảnh agent), chạy đánh giá bảo vệ dữ liệu cho máy chủ mới (nhà cung cấp, dữ liệu gửi đi, nơi xử lý — chuyển xuyên biên giới thì cần hồ sơ đánh giá tác động), ghi vào `docs/data-protection-assessment.md`. Đổi phiên bản máy chủ thì ghim lại.

## CCoding làm máy chủ MCP chỉ đọc cho Claude Code

`ccoding mcp serve` chạy CCoding như một máy chủ MCP stdio **chỉ đọc**, để Claude Code của Tom hỏi trạng thái văn phòng mà không mở giao diện:

| Công cụ | Trả về |
|---|---|
| `list_tasks` | nhiệm vụ mới nhất trước (lọc trạng thái, dự án, cần xem): mã, trạng thái, phòng, token, cờ, tiêu đề |
| `get_task` | chi tiết một nhiệm vụ (CC-n hoặc T-…): hạng mục, review, lệnh kiểm tra, nghiệm thu, nguồn đã kiểm, 3.000 ký tự đầu báo cáo |
| `harness_metrics` | số đo như `ccoding baseline` (không có nội dung nhiệm vụ) |
| `learning_queue` | đề xuất học đang chờ duyệt |

Không có công cụ ghi: giao việc, hủy, áp đề xuất vẫn qua giao diện/CLI. Đầu ra đi tới model của Claude Code (nhà cung cấp ngoài), nên nhiệm vụ nhãn **Bảo mật/Hạn chế chỉ trả số liệu** (không tiêu đề, đề bài, lời review, báo cáo), mọi văn bản qua bộ che bí mật + DLCN. Đọc thẳng `task.json` mỗi lần gọi, không đổi trạng thái của máy chủ đang chạy.

Đăng ký (Tom tự chạy, một lần — thay đổi cấu hình Claude Code của máy):

```powershell
claude mcp add ccoding --scope user -- node C:/Users/admin/CCoding/dist/cli.js mcp serve
```

## Vì sao hẹp như vậy

Mỗi máy chủ MCP thêm định nghĩa công cụ vào **mọi** lượt gọi (CCoding đo 28/10/2026: chặn MCP cấp người dùng giảm ngữ cảnh mỗi lượt từ ~93k xuống 7,6k token), mở một luồng dữ liệu ra ngoài không qua nhãn dữ liệu, và là đường cài lệnh cho model qua mô tả công cụ hoặc kết quả trả về. Lauren Tan và người đứng đầu dự án MCP đều xếp MCP vào vòng ngoài, mở sau khi vòng trong đáng tin (báo cáo `reports/Đánh giá harness và MCP cho CCoding.md`).

## Đã kiểm trên Claude Code thật (01/01/2027)

Chạy `claude -p` 2.1.336 (model haiku) với đúng tham số `claudeArgs` và `runProcess` của CCoding, không qua mô phỏng:

| Kiểm | Kết quả |
|---|---|
| `--mcp-config` + `--strict-mcp-config` với máy chủ `papers` | sự kiện init: `papers` connected, chỉ có `mcp__papers__search_papers`; gọi được, trả đúng DOI bài Lewis 2020 |
| Máy chủ ngoài qua proxy, ghim **đúng** (`696cea0774c82d87`), `maxResultChars` 1500 | công cụ hiện và gọi được; kết quả bị cắt kèm dòng "CCoding cắt kết quả ở 1500 ký tự" |
| Cùng máy chủ, ghim **sai** | máy chủ vẫn connected nhưng **không có công cụ nào**; model trả "KHÔNG CÓ CÔNG CỤ" |
| `ccoding mcp serve` làm máy chủ cho Claude Code | 4 công cụ chỉ đọc; `harness_metrics` và `learning_queue` trả số liệu thật |
| Nhiệm vụ đầu-cuối qua Orchestrator, `grants: { research: ['papers'] }` | literature-researcher (thực thi) và reviewer (review) đều gọi `search_papers`; mỗi lượt một tệp cấu hình; `refCheck` kiểm 3 DOI trong bàn giao qua doi.org — cả 3 có thật |

Hai lỗi tìm ra nhờ chạy thật, đã sửa kèm test: (1) lượt gọi được ghi tên `mcp__papers__search_papers` nên KPI (tra nguồn, review đã kiểm chứng) và chỉ mục bằng chứng nghiệm thu không nhận — nay công cụ tra cứu qua MCP ghi theo tên CCoding, kèm `via: mcp:<máy chủ>`; công cụ MCP khác giữ nguyên tên (không công cụ MCP nào được tính là lệnh kiểm tra đã chạy); (2) log `mcp.grant` chỉ ghi lần đầu máy chủ được cấp cho nhiệm vụ nên reviewer nhận quyền mà không có dòng log — nay ghi một dòng cho mỗi (agent, pha, máy chủ).

Cũng kiểm thật hook PostToolUse của `fastChecks` ([TOOLS.md](TOOLS.md)): Claude ghi tệp có lỗi → hook chạy lệnh, thoát 2, Claude đọc được lỗi và sửa; lần ghi sau đạt thì im lặng. Thông báo của hook không xuất hiện thành sự kiện riêng trong stream-json nên CCoding chưa đếm được số lần kiểm tra nhanh bắt lỗi.

