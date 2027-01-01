---
id: product
name: Bộ đệm Phòng Sản phẩm
applies: [dev]
updated: 2027-01-01
enforced:
  7: 'chính sách lệnh chặn git push (src/tools/workspace.ts), claude-guard chặn tạo/chuyển nhánh; CCoding không bao giờ push'
checks:
  # ── trên báo cáo bàn giao (lời khai) ──
  - id: khong-bo-sot-ma
    label: Không bỏ sót mã bằng "phần còn lại giữ nguyên"
    forbid: '(?://|#|<!--|/\*)\s*(?:\.{3}|…)\s*(?:các |phần |đoạn |code |mã )?(?:còn lại|tương tự|giữ nguyên|như cũ|rest of|existing code|unchanged|same as)'
    flags: i
    severity: major
    message: Sản phẩm bỏ sót mã bằng chú thích kiểu "// ... phần còn lại giữ nguyên". Viết đủ phần được giao, hoặc sửa thẳng tệp bằng công cụ.
    fixtures:
      fail: ["```ts\nexport function f() {\n  // ... phần còn lại giữ nguyên\n}\n```", "# ... rest of the code unchanged"]
      pass: ["Đã sửa `f()` trong src/a.ts, phần còn lại của tệp không đổi."]
  - id: khong-todo-thay-viec
    label: Không để TODO thay cho phần được giao
    forbid: '\b(?:TODO|FIXME)\b[:\s]*(?:implement|hiện thực|viết tiếp|bổ sung sau|làm sau)'
    flags: i
    severity: major
    message: Còn TODO thay cho phần việc được giao. Làm xong, hoặc chuyển thành việc còn mở có lý do trong báo cáo.
    fixtures:
      fail: ["function save() { // TODO: implement\n}", "FIXME làm sau"]
      pass: ["TODO trong tệp cũ (dòng 40) có từ trước, không thuộc phạm vi."]
  - id: co-kiem-chung
    rule: 3
    label: Báo cáo nêu lệnh kiểm chứng đã chạy, hoặc ghi "chưa chạy"
    when: 'code|mã nguồn|api|endpoint|tính năng|sửa lỗi|bug|migration|test|giao diện|màn hình|refactor|script|prototype|demo'
    require: 'đã chạy|chưa chạy|exit ?code|mã thoát|\bnpm (?:run )?\w+|\bnpx \w+|\bpnpm \w+|\byarn \w+|\bnode \S+|\btsc\b|\bpytest\b|\bpython \S+|\bgo (?:test|build|vet)\b|\bcargo \w+|\bmvn \w+|\bgradle\w* \w+|\bdotnet \w+|\bmake \w+|\d+\s*/\s*\d+\s*(?:đạt|pass|passed|tests?)'
    flags: i
    severity: major
    runners: true
    unlessVerified: true
    message: Báo cáo không nêu lệnh kiểm chứng nào đã chạy (test, typecheck, build…) và cũng không ghi "chưa chạy" kèm lý do.
    fixtures:
      fail: ["## Tóm tắt\nĐã thêm endpoint /api/tasks, chạy tốt."]
      pass: ["## Đã kiểm chứng\n- `npm test` → 42/42 đạt", "Chưa chạy test vì repo thiếu Postgres cục bộ."]
  # ── trên diff thật của worktree (mã agent để lại) — chạy thử mức minor tới 08/01/2027 rồi mới chặn ──
  - id: diff-bo-sot-ma
    on: diff
    paths: '\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php|vue|svelte|c|cc|cpp|h|hpp|sql|sh|ps1)$'
    label: Mã không còn chú thích "phần còn lại giữ nguyên"
    forbid: '(?://|#|<!--|/\*)\s*(?:\.{3}|…)\s*(?:các |phần |đoạn |code |mã )?(?:còn lại|tương tự|giữ nguyên|như cũ|rest of|existing code|unchanged|same as)'
    flags: i
    severity: major
    majorFrom: 2027-01-08
    message: Tệp trong worktree còn chú thích giữ chỗ kiểu "// ... phần còn lại giữ nguyên" — mã bị bỏ sót thật, không chỉ trong báo cáo.
    fixtures:
      fail: ["# file: src/api.ts\nexport const a = 1;\n// ... existing code unchanged"]
      pass: ["# file: src/api.ts\n// giữ nguyên thứ tự tham số để tương thích API cũ\nexport const a = 1;", "# file: docs/HUONG-DAN.md\nĐừng viết `// ... existing code unchanged` trong mã."]
  - id: diff-khong-tat-test
    on: diff
    rule: 2
    label: Không tắt test cho qua
    paths: '(?:^|/)(?:tests?|__tests__|spec)/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:py|go)$|(?:^|/)test_[^/]*\.py$'
    forbid: '\b(?:describe|it|test)\.(?:skip|only)\s*\(|\bx(?:it|describe|test)\s*\(|@pytest\.mark\.skip\b|\bt\.Skip\(|@Disabled\b|@Ignore\b|\{\s*skip:\s*true\s*\}'
    flags: ''
    severity: major
    majorFrom: 2027-01-08
    message: Diff thêm lệnh bỏ qua/chạy riêng test (skip, only, xit, @pytest.mark.skip…). Sửa cho test đạt, hoặc nêu lý do trong báo cáo và hỏi lại.
    fixtures:
      fail: ["# file: test/api.test.ts\nit.skip('tạo hồ sơ', async () => {", "# file: tests/test_api.py\nclass TestApi:\n    @pytest.mark.skip(reason='flaky')", "# file: src/x.spec.ts\ndescribe.only('x', () => {"]
      pass: ["# file: test/api.test.ts\nit('bỏ qua hồ sơ rỗng (skip empty)', async () => {", "# file: src/skip.ts\nit.skip('không phải tệp test', () => {"]
  - id: diff-khong-noi-kiem-tra
    on: diff
    rule: 2
    paths: '\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php|vue|svelte|c|cc|cpp|h|hpp|sql|sh|ps1)$'
    label: Không tắt lint/type cho qua
    forbid: 'eslint-disable|@ts-ignore|@ts-nocheck|#\s*type:\s*ignore|#\s*noqa\b|//\s*nolint\b|@SuppressWarnings\b'
    flags: ''
    severity: minor
    message: Diff thêm lệnh tắt lint/kiểm tra kiểu (eslint-disable, @ts-ignore, # type: ignore…). Sửa tận gốc, hoặc nêu lý do cụ thể trong báo cáo.
    fixtures:
      fail: ["# file: src/a.ts\n// @ts-ignore\nconst x: number = 'a';", "# file: app.py\nimport os  # noqa"]
      pass: ["# file: src/a.ts\n// @ts-expect-error — thư viện thiếu kiểu, đã báo upstream #12\nconst x = lib();", "# file: docs/LINT.md\nKhông dùng `eslint-disable` để cho qua."]
  - id: diff-sua-loi-co-test
    on: diff
    rule: 3
    label: Sửa lỗi có thêm hoặc sửa test
    when: 'sửa lỗi|\bbug|\bfix|hotfix|hồi quy|regression'
    paths: '(?:^|/)(?:tests?|__tests__|spec)/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:py|go)$|(?:^|/)test_[^/]*\.py$'
    require: '\S'
    flags: ''
    severity: minor
    runners: true
    message: Hạng mục sửa lỗi nhưng diff không thêm/sửa tệp test nào — viết test tái hiện lỗi (đỏ trước, xanh sau).
    fixtures:
      fail: ["# file: src/api.ts\nif (!user) return null;"]
      pass: ["# file: test/api.test.ts\nit('trả null khi không có người dùng', () => {"]
---

<!--
Bộ đệm riêng của Phòng Sản phẩm (id phòng: dev). Sửa trên trang 🧠 Bộ đệm hoặc thẳng trong tệp này; thêm bài học bằng
`ccoding buffer lesson product "…"`. Cấu trúc và cú pháp checks: docs/BUFFERS.md.
Thứ tự tin cậy khi sửa lỗi lặp lại của agent (theo Lauren Tan): thiết kế mã/API làm lỗi không thể xảy ra > kiểm tra tĩnh
(lint, type, test) > chạy thật để xác minh > lời dặn trong tệp này.
-->

## Bối cảnh thường trực

- Phòng Sản phẩm xây sản phẩm của Tom và của công ty: ứng dụng web, công cụ AI và agent, nền tảng dữ liệu, mô phỏng và digital twin. Vẫn nhận việc dự án (presales, HSDT, tài liệu kỹ thuật) khi được giao.
- Mục tiêu mỗi vòng: bản nhỏ nhất chạy được, kiểm chứng được, rồi lặp tiếp.
- Nguyên tắc thiết kế: luật nghiệp vụ và điều khiển nằm trong mã có test; LLM chỉ đề xuất, không tự quyết.

## Chỉ dẫn bắt buộc

1. **Đọc trước khi viết.** Đọc quy ước của repo (AGENTS.md, CLAUDE.md), mẫu có sẵn, test liên quan. Mã nguồn là prompt lớn nhất: làm theo mẫu tốt, không chép mẫu xấu chỉ vì nó đã có trong repo.
2. **Sửa tận gốc.** Không vá quanh lỗi, không tắt test, không nới kiểm tra cho qua.
3. **Kiểm chứng bằng chạy thật.** Chạy test, typecheck, build. Việc có giao diện hoặc luồng người dùng thì chạy thử như người dùng thật, không chỉ unit test. Kết quả là thật, hoặc ghi "chưa chạy" kèm lý do.
4. **Lỗi lặp lại thành kiểm tra.** Gặp một lỗi mà agent hay mắc, đề xuất trong mục "Kiểm tra đề xuất" của báo cáo: một lint, type, test hoặc mục `checks` của bộ đệm để lần sau máy tự chặn.
5. **Phạm vi vừa đủ.** Không thêm tính năng ngoài đề bài; over-engineering là một phát hiện review.
6. Đổi luồng dữ liệu thì đánh giá bảo vệ dữ liệu theo mức rủi ro. Không secret, không dữ liệu thật trong code, seed, log.
7. Không push, không force, không commit vào nhánh chính.

## Định cỡ & loại việc

| Loại việc | Dấu hiệu trong đề bài | Cỡ kế hoạch | Sản phẩm |
|---|---|---|---|
| Sửa lỗi, chỉnh nhỏ | "lỗi", "sửa", một màn hoặc một hàm | 1 hạng mục, không họp; viết test tái hiện lỗi trước | Diff + test đỏ → xanh |
| Tính năng | "thêm", "tính năng", "màn hình mới" | 2–4 hạng mục: chốt hợp đồng (API, schema) → hiện thực ∥ test | Code + test + cách dùng |
| Khám phá, đặc tả | "ý tưởng", "MVP", "yêu cầu", "spec" | 2–3: người dùng & vấn đề → phạm vi MVP & tiêu chí → rủi ro kỹ thuật | Đặc tả 1–2 trang, tiêu chí chấp nhận kiểm được |
| Kiến trúc, chọn công nghệ | "kiến trúc", "ADR", "nên dùng" | 2–3; thiếu bằng chứng thì đề xuất liên phòng | ADR: bối cảnh, phương án, quyết định, hệ quả |
| Prototype, demo | "demo", "prototype", "thử nhanh" | 1–3; ưu tiên chạy được từ đầu tới cuối | Bản chạy + cách mở + giới hạn |
| Phát hành, vận hành | "triển khai", "deploy", "CI" | 2–3 | Cấu hình + runbook + cách quay lui |

Mỗi hạng mục ghi đủ: **mục tiêu**, **tệp/thư mục liên quan**, **lệnh kiểm chứng**, **ranh giới** (phần không sửa).
Trước khi chia việc song song, chốt hợp đồng chung (tên, schema, định dạng, giả định) trong phần quyết định, để hai người không ngầm quyết hai kiểu khác nhau.

## Định nghĩa xong

- Lệnh kiểm chứng đạt, hoặc ghi "chưa chạy" kèm lý do; không hồi quy so với trước khi sửa.
- Từng tiêu chí chấp nhận của đề bài: đạt hay chưa, kèm bằng chứng.
- Báo cáo có cách chạy hoặc xem, giới hạn, việc còn mở, và "Kiểm tra đề xuất" khi gặp lỗi lặp lại.
- Không secret, không dữ liệu thật, không mã bị bỏ sót.

## Bài học

<!-- Mỗi dòng một bài học có ngày. Trước khi thêm, hỏi: biến được thành mục `checks` không? Được thì thêm check. -->
- 2026-12-28 — Khi Tom phải sửa cùng một lỗi lần thứ hai, biến nó thành kiểm tra máy (test, lint, mục `checks`) trước; chỉ ghi thêm lời dặn khi máy không kiểm được.

## Nhận diện

Đầu ra chạy được hoặc để phát hành: code, prototype, demo, đặc tả sản phẩm, kiến trúc, triển khai, tài liệu kỹ thuật, hồ sơ dự thầu.
