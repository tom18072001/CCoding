# Chạy nền với herdr

[herdr](https://herdr.dev) là *agent multiplexer* trong terminal (giống tmux nhưng hiểu trạng thái agent: blocked / working / done / idle). Tách phiên (`ctrl+b q`) thì mọi pane vẫn chạy; gõ lại `herdr --session ccoding` để vào.

## Cài đặt

```powershell
# Windows (bản native, dùng ConPTY)
powershell -ExecutionPolicy Bypass -c "irm https://herdr.dev/install.ps1 | iex"
# macOS / Linux
curl -fsSL https://herdr.dev/install.sh | sh
```

Kiểm tra: `herdr --version` và `node dist/cli.js doctor`.

## Dựng văn phòng

```powershell
node dist/cli.js herdr up
```

Lệnh này (idempotent — chạy lại chỉ bổ sung phần thiếu):

1. Khởi động herdr server phiên **`ccoding`** (chạy nền, không cần cửa sổ).
2. Tạo workspace **CCoding Office**:
   - tab **Văn phòng**: pane `server` (`ccoding serve`), pane `logs` (`ccoding logs -f`), pane `tokens` (`ccoding usage --watch`);
   - tab **Phát triển** và **Nghiên cứu**: pane log của phòng (`ccoding logs -f --dept …`).
3. Server chạy trong herdr ⇒ runner tự là `herdr`: lần đầu agent nhận việc, một pane mang tên agent (ví dụ `Hùng · data-engineer`) được tạo trong tab phòng của họ. Mỗi lượt làm việc chạy `ccoding agent-exec --job …` trong pane đó — bạn thấy agent đang viết gì theo thời gian thực.
4. Agent báo trạng thái lên herdr (`pane report-agent … --state working|idle`) và token (`pane report-metadata --token in=… --token out=…`), herdr hiện trên sidebar; khi xong nhiệm vụ có thông báo.

### Bố cục lưu trong `data/herdr.json` được đối chiếu theo nhãn

Khi phiên herdr dừng rồi bật lại, herdr khôi phục bố cục nhưng **đánh số lại pane**, nên id trong `data/herdr.json` có thể trỏ sang pane khác. CCoding vì thế không tin id đã lưu. Mỗi lần dùng, CCoding đọc `herdr pane list` và nhận pane theo nhãn và tab:

- pane `server`, pane dịch vụ (nhãn = tên dịch vụ), pane log phòng `<phòng>-log` (pane này cũng xác định tab của phòng);
- pane agent: chỉ dùng lại khi nhãn đúng là tên ngắn của agent **và** pane nằm trong tab của phòng. Pane không nhãn (vừa tách, chưa đặt tên) hay pane đúng nhãn ở tab khác đều không được nhận. Pane mới luôn được tách từ một pane trong tab của phòng;
- `herdr up` đối chiếu lại toàn bộ: nhận lại pane theo nhãn nếu còn, bỏ tham chiếu lệch và in ra danh sách agent bị bỏ;
- space log nhận diện bằng nhãn workspace (`Log · …`). Khi dựng lại, CCoding đóng mọi workspace mang nhãn đó, kể cả bản herdr khôi phục dưới id mới, nên không còn bộ trùng. Workspace mang nhãn khác không bao giờ bị đóng, kể cả khi id của nó trùng id đã lưu. `herdr down` cũng chỉ đóng workspace đúng nhãn.

Lưu ý: pane herdr khôi phục chỉ còn shell rỗng, lệnh cũ (log, dịch vụ) không tự chạy lại.

## Space log (cột space bên trái)

`herdr up` dựng thêm 4 space chỉ để xem log (hoặc chạy riêng `node dist/cli.js herdr logs`):

| Space | Tab · pane | Lệnh |
|---|---|---|
| **Log · Hệ thống** (cwd `data/logs`) | `toàn hệ thống`, `cảnh báo · lỗi`, `thư mục log` | `logs -f -n 80`, `logs -f --level warn+`, `logs ls` |
| **Log · Nhiệm vụ** (cwd `data/runs`) | `nhiệm vụ mới nhất`, `danh sách`, `token nhiệm vụ` | `logs -f --task latest`, `status --watch`, `usage --watch --task latest` |
| **Log · Phòng ban** (cwd `data/logs/departments`) | một pane mỗi phòng (Điều phối — gồm điều phối viên và CTO, Phát triển, Nghiên cứu) | `logs -f --dept <id>` |
| **Log · Agent** (cwd `data/logs/agents`) | một tab mỗi phòng, một pane mỗi agent | `logs -f --agent <id>` |

- `--task latest` tự chuyển sang nhiệm vụ mới khi có nhiệm vụ được giao; nhiệm vụ đang theo chưa xong thì không nhảy sang nhiệm vụ khác chạy song song.
- `--level warn+` = warn và error (cũng nhận `info`, `error`, `info,error`).
- Thêm agent/phòng ban mới: `node dist/cli.js herdr logs --rebuild`; gỡ các space log: `node dist/cli.js herdr logs --close` (`herdr down` gỡ cả văn phòng lẫn space log).
- Mỗi pane là một tiến trình `node` nhỏ (~40 MB). Không cần space agent: đặt `"herdr": { "logSpaces": { "agents": false } }`; tắt hẳn: `"logSpaces": { "enabled": false }`.

```powershell
herdr --session ccoding          # vào văn phòng
# ctrl+b q                        # rời đi, mọi thứ vẫn chạy
herdr --session ccoding agent list
node dist/cli.js herdr status    # bố cục đã lưu (data/herdr.json)
node dist/cli.js herdr down      # đóng workspace
herdr --session ccoding server stop   # dừng hẳn server herdr (dừng cả các pane)
```

## Cấu hình (`ccoding.config.json` › `herdr`)

| Khóa | Mặc định | Ý nghĩa |
|---|---|---|
| `session` | `ccoding` | tên phiên herdr (biến môi trường `CCODING_HERDR_SESSION`) |
| `workspaceLabel` | `CCoding Office` | tên workspace |
| `agentPanes` | `true` | chạy mỗi lượt agent trong pane riêng (tắt → chạy tiến trình con trực tiếp) |
| `notify` | `true` | thông báo herdr khi xong nhiệm vụ |
| `bin` | (tự tìm) | đường dẫn `herdr.exe` nếu không có trong PATH |
| `logSpaces` | `{ "enabled": true, "agents": true }` | các space log trên cột space (xem trên) |
| `services` | `[]` | dịch vụ chạy kèm trong tab **Dịch vụ**, ví dụ `[{ "label": "bifrost", "command": "npx -y @maximhq/bifrost" }]` — khởi động trước server CCoding |

`runner`: `auto` (herdr nếu server chạy trong pane herdr), `process` hoặc `herdr` (biến môi trường `CCODING_RUNNER`).

## Ghi chú Windows

- Pane dùng PowerShell/cmd; lệnh do CCoding gửi có dạng `node "<repo>\dist\cli.js" …` chạy được ở cả hai.
- Nếu herdr không nằm trong PATH của tiến trình (ví dụ mở từ ứng dụng khác), đặt `"herdr": { "bin": "C:\\Users\\<bạn>\\.herdr\\...\\herdr.exe" }` trong `ccoding.local.json`.
- `herdr terminal attach` chưa hỗ trợ trên Windows; dùng `herdr --session ccoding` để vào giao diện.
