# 🧠 Bộ đệm — chỉ dẫn thường trực theo phòng

Bộ đệm là những điều Tom muốn **mọi nhiệm vụ** của một phòng làm theo, mà không phải nhắc lại mỗi lần giao việc. CCoding tự nạp bộ đệm vào prompt của từng pha và tự chạy phần **kiểm tra máy** của bộ đệm trên sản phẩm trước khi review.

Văn phòng tập trung hai hướng, mỗi hướng một bộ đệm:

| Tệp | Áp cho | Nội dung chính |
|---|---|---|
| [`buffers/office.md`](../buffers/office.md) | mọi phòng (`applies: ["*"]`) | Tom là ai, hai hướng của văn phòng, thứ tự ưu tiên, kết luận trước |
| [`buffers/research.md`](../buffers/research.md) | Phòng Nghiên cứu (`research`) | Rộng trước hẹp sau, nguồn gốc trước nguồn tổng hợp, giao thức trước khi chạy, bảng định cỡ theo loại việc |
| [`buffers/product.md`](../buffers/product.md) | Phòng Sản phẩm (`dev`) | Đọc trước khi viết, kiểm chứng bằng chạy thật, lỗi lặp lại thành kiểm tra, bảng định cỡ theo loại việc |

Phòng `dev` nay hiển thị là **Phòng Sản phẩm** (id giữ nguyên `dev` để cấu hình, ngân sách, khóa ảo Bifrost và dữ liệu cũ không đổi).

## Hai tầng, theo thứ tự tin cậy

Theo bài nói "All Code Is Slop (Except Mine)" của Lauren Tan (AI Engineer, 11/2026): sửa lỗi lặp lại của agent bằng thiết kế mã trước, rồi kiểm tra tĩnh (lint, type, test), rồi chạy thật để xác minh; lời dặn trong tệp hướng dẫn là tầng mỏng nhất. Bộ đệm theo đúng thứ tự đó:

1. **Kiểm tra máy** (`checks` trong frontmatter) — CCoding chạy trên **văn bản báo cáo bàn giao** của từng hạng mục (câu trả lời cuối của agent), ngay trước review, không qua model. Đây là kiểm tra hình thức của lời khai (có mục "Đã kiểm chứng", có nguồn, không có câu cấm…), **chưa phải** kiểm tra trên mã hay diff trong worktree: agent viết đúng khuôn mà mã sai thì vẫn lọt. Kết quả hiện cho reviewer trong mục "Kiểm tra máy của bộ đệm" và trên tin nhắn review (`🤖 Kiểm tra máy (bộ đệm): S1 ✓ · S2 ✗ …`). Kiểm tra mức **major** chưa đạt thì hạng mục **không được duyệt** dù reviewer nói gì, và được giao sửa (giống lệnh kiểm tra của dự án bị hồi quy). Mức **minor** chỉ báo cho reviewer.
2. **Văn xuôi** (các mục `##`) — vào prompt theo pha, mỗi pha chỉ nhận mục nó cần, có trần độ dài.

Khi Tom phải sửa cùng một lỗi lần thứ hai: thêm một kiểm tra máy trước. Chỉ khi máy không kiểm được mới ghi thêm một dòng "Bài học".

## Mục văn xuôi và pha nhận

| Mục | Định tuyến | Kế hoạch | Họp | Chốt | Thực thi | Sửa | Review | Tổng hợp | Nghiệm thu |
|---|---|---|---|---|---|---|---|---|---|
| `## Bối cảnh thường trực` | | ✓ | | | | | | | |
| `## Chỉ dẫn bắt buộc` | | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | |
| `## Định cỡ & loại việc` | | ✓ | | ✓ | | | | | |
| `## Định nghĩa xong` | | ✓ | | | ✓ | ✓ | ✓ | ✓ | ✓ |
| `## Bài học` | | ✓ | | | ✓ | | ✓ | | |
| `## Nhận diện` | ✓ | | | | | | | | |

Nguồn sự thật là `SECTIONS_BY_PHASE` và `BUFFER_MAX_CHARS` trong [`src/buffers.ts`](../src/buffers.ts). Lý do chọn như vậy:

- **Ít mà đủ tín hiệu** (Anthropic, *Effective context engineering for AI agents*): thực thi không cần bảng định cỡ vì trưởng phòng đã chia việc; mỗi vòng công cụ ở pha thực thi gửi lại phần nền nên phần bộ đệm ở đó được giữ ngắn.
- **Bộ đệm đứng đầu phần bối cảnh chung** của lượt gọi: giống nhau giữa các nhiệm vụ cùng phòng, nên runtime có cache tiền tố dùng lại được (Manus, *Context Engineering for AI Agents*).
- **Định tuyến** chỉ nhận dòng "Nhận diện" của từng phòng; điều phối viên không chép bộ đệm vào đề bài.
- **Kế hoạch** nhận bảng định cỡ theo loại việc (Anthropic, *How we built our multi-agent research system*: việc tra cứu đơn giản một agent 3–10 lượt công cụ; so sánh 2–4 nhánh 10–15 lượt mỗi nhánh) và quy tắc mỗi hạng mục phải ghi mục tiêu, đầu vào, định dạng đầu ra, công cụ/nguồn, ranh giới.
- **Nghiệm thu** nhận "Định nghĩa xong": CTO luôn rút ít nhất một tiêu chí từ đó.

Khi mâu thuẫn: quy tắc an toàn & dữ liệu > yêu cầu của nhiệm vụ và chỉ dẫn bổ sung > bộ đệm > hồ sơ vị trí. Chú thích HTML (`<!-- … -->`) trong tệp là ghi chú cho người sửa, không gửi cho model.

## Cú pháp

```markdown
---
id: product                 # chữ thường, số, gạch ngang — trùng tên tệp
name: Bộ đệm Phòng Sản phẩm
applies: [dev]              # id phòng; "*" = mọi phòng (bộ đệm chung đứng trước bộ đệm riêng)
updated: 2026-12-28
checks:
  - id: khong-bo-sot-ma
    label: Không bỏ sót mã bằng "phần còn lại giữ nguyên"
    forbid: '(?://|#)\s*(?:\.{3}|…)\s*(?:phần )?(?:còn lại|giữ nguyên)'   # văn bản KHÔNG được khớp
    flags: i
    severity: major         # major: buộc sửa · minor (mặc định): chỉ báo reviewer
    message: Viết đủ phần được giao.
  - id: co-kiem-chung
    label: Có lệnh kiểm chứng
    require: 'đã chạy|chưa chạy|npm (?:run )?\w+'                        # văn bản PHẢI khớp
    when: 'code|api|sửa lỗi'   # chỉ áp khi tiêu đề + mô tả hạng mục khớp
    runners: true              # chỉ áp khi người làm có công cụ chạy lệnh trong lượt đó
    unlessVerified: true       # bỏ qua khi đã có bằng chứng chạy thật: lệnh kiểm tra của dự án do CCoding chạy,
                               # hoặc người làm đã chạy test/typecheck/lint/build qua công cụ
    severity: major
    message: Nêu lệnh đã chạy, hoặc ghi "chưa chạy" kèm lý do.
  - id: nguon-co-dau-vet
    label: Mỗi tài liệu tham khảo có DOI/URL
    section: '^#{2,4}\s+Tài liệu tham khảo'   # trong mục có tiêu đề khớp…
    each: 'https?://|\[CHƯA KIỂM CHỨNG\]'     # …mỗi dòng liệt kê phải khớp
    severity: major
    message: Dòng thiếu DOI/URL.
---

## Chỉ dẫn bắt buộc
…
```

Mỗi kiểm tra có đúng một kiểu: `require`, `forbid`, hoặc `section` + `each`. Biểu thức là regex JavaScript, luôn có cờ `m`; `flags` thêm `i`, `s`, `u`. Regex sai, thiếu `applies`, phòng không tồn tại hay trùng id đều báo lỗi khi nạp (`ccoding buffer check`, trang 🧠 Bộ đệm, nhật ký `registry`), và tệp lỗi không chặn các bộ đệm khác.

Thận trọng khi đặt `major`: regex bắt nhầm sẽ ép sửa vô ích (tối đa `maxRevisions` vòng). Thử trước bằng `ccoding buffer lint <tệp> --dept <phòng> --title "<hạng mục>" [--runner]` trên vài sản phẩm cũ trong `data/runs/*/outputs/`.

## Bản mặc định và bản sửa trên máy

- `buffers/*.md` trong repo là **bản mặc định** (theo git).
- Sửa trên trang **🧠 Bộ đệm** hay thêm bài học (giao diện hoặc CLI) lưu vào **`data/buffers/<id>.md`** trên máy. Bản này đè bản mặc định cùng id, không lên git, và CCoding không ghi gì ra ngoài `data/`.
- Nút **↺ Mặc định** (hoặc xóa tệp trong `data/buffers/`) bỏ bản sửa trên máy. Muốn đưa một bài học vào bản mặc định thì chép tay vào `buffers/` và commit.
- Lưu bị từ chối khi văn bản có chuỗi giống khóa bí mật, dấu hiệu dữ liệu cá nhân (email, số điện thoại, CCCD, số thẻ), phòng không tồn tại, hoặc dài quá 30.000 ký tự. Mọi lần lưu ghi nhật ký `buffer.update` / `buffer.lesson` / `buffer.reset` (trang 🛡 Kiểm toán, nhóm Cấu hình).
- Thay đổi có hiệu lực từ lượt gọi tiếp theo (registry nạp lại ngay khi lưu).

## Dùng

**Giao diện:** cột trái → *Tổ chức* → **🧠 Bộ đệm** (`#/buffers`, hoặc Ctrl+K "Bộ đệm"). Mỗi bộ đệm một thẻ: kiểm tra máy, nút sửa, ô thêm bài học. Mục cuối "Agent nhận gì ở mỗi pha" hiện đúng đoạn bộ đệm mà agent của một phòng nhận ở một pha.

**CLI:**

```powershell
ccoding buffer                         # danh sách, phòng áp dụng, số kiểm tra, bản mặc định hay bản trên máy
ccoding buffer show dev --phase plan   # đoạn bộ đệm trưởng phòng Sản phẩm nhận khi lập kế hoạch
ccoding buffer check                   # kiểm cú pháp (mã thoát 1 khi lỗi)
ccoding buffer lesson research "Ưu tiên ACL Anthology cho bài NLP tiếng Việt"
ccoding buffer lint data\runs\<task>\outputs\S1.md --dept dev --title "Sửa lỗi API" --runner
```

**API:** `GET /api/buffers` · `GET /api/buffers/preview?dept=&phase=` · `POST /api/buffers/:id` `{text}` · `POST /api/buffers/:id/lessons` `{text}` · `DELETE /api/buffers/:id/local`.

## Thay đổi khác đi kèm (tối ưu agent)

Dựa trên các bài đã đọc (nguồn ở cuối):

- **Trưởng phòng** (`dev-lead`, `research-lead`): định cỡ theo bảng của bộ đệm; ghi ranh giới giữa các hạng mục; chốt hợp đồng chung (tên, schema, định dạng, giả định) trước khi chia việc song song, vì người làm song song không thấy việc của nhau (Cognition, *Don't Build Multi-Agents*); lỗi review lặp lại thì đề xuất một kiểm tra máy.
- **Prompt lập kế hoạch**: mỗi `description` hạng mục phải tự đủ — mục tiêu, đầu vào, định dạng đầu ra, công cụ/nguồn, ranh giới (Anthropic, multi-agent research system).
- **Người chấm** (`qa-tester`, `peer-reviewer`, `cto`): hiệu chỉnh hoài nghi, vì model chấm thường dễ dãi và tự thuyết phục mình duyệt (Anthropic, *Harness design for long-running application development*); không nhắc lại lỗi máy đã bắt, dành nhận xét cho điều máy không kiểm được.
- **Điều phối viên**: quy tắc định tuyến theo hai hướng Sản phẩm / Nghiên cứu, dùng dòng "Nhận diện" của bộ đệm.

## Nguồn

- Lauren Tan, "All Code Is Slop (Except Mine)", AI Engineer, 11/2026 — qua các bản tóm tắt: [teamday.ai](https://www.teamday.ai/ai/lauren-tan-spacexsi-grok-bot-11000-agent-prs-lint-rules), [The Engineering Brief](https://borjaperezfrances.com/engineering-brief/ideas/turn-agent-corrections-into-checks/), [speakernotes.dev](https://speakernotes.dev/video/all-code-is-slop-except-mine-lauren-tan-spacexsi-O_zcc6Xl12g), [Sulat](https://news.sulat.com/2026/11/16/lauren-tan-ai-engineer-talk/). Chưa xem bản ghi gốc; các bản tóm tắt khác nhau về nơi làm việc của tác giả và số PR cá nhân, nên tài liệu này chỉ dùng phần các nguồn thống nhất (thứ tự các tầng sửa lỗi, sửa lỗi thành kiểm tra).
- Lance Martin, [Agent design patterns](https://rlancemartin.github.io/2026/01/09/agent_design) (1/2026) và [Claude Diary](https://rlancemartin.github.io/2025/12/01/claude_diary/) (12/2025) — đặt nội dung ổn định đầu prompt cho cache, bài học rút từ phiên làm việc nhưng có người duyệt trước khi ghi.
- Anthropic: [Effective context engineering for AI agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents), [How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system), [Effective harnesses for long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents), [Harness design for long-running application development](https://www.anthropic.com/engineering/harness-design-long-running-apps).
- Manus, [Context Engineering for AI Agents: Lessons from Building Manus](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus).
- Cognition, [Don't Build Multi-Agents](https://cognition.com/blog/dont-build-multi-agents).
- Drew Breunig, [How Long Contexts Fail](https://www.dbreunig.com/2025/06/22/how-contexts-fail-and-how-to-fix-them.html) và [How to Fix Your Context](https://www.dbreunig.com/2025/06/26/how-to-fix-your-context.html).
