---
id: dev
name: Phòng Sản phẩm
short: Sản phẩm
purpose: product
lead: dev-lead
reviewer: qa-tester
members: [dev-lead, solution-architect, senior-swe, backend-dev, frontend-dev, data-engineer, devops, security, business-analyst, ba-presales, tech-writer, qa-tester]
color: "#2563eb"
keywords: [sản phẩm, product, mvp, prototype, demo, đặc tả, spec, tính năng mới, phát hành, release, roadmap, api, backend, frontend, web app, ứng dụng web, quản lý dự án, code, bug, lỗi, sửa lỗi, tính năng, migration, database, cơ sở dữ liệu, kiểm thử, triển khai, deploy, kiến trúc, adr, phản biện giải pháp, an toàn thông tin, bảo vệ dữ liệu, hsdt, presales, react, next.js, nodejs, typescript, postgresql, unit test, typecheck, giao diện, refactor, ci/cd, docker, elk, elasticsearch, logstash, fleet, pipeline, cảnh báo, log, giám sát, iis, dashboard, 3d, digital twin, attt, hồ sơ dự thầu, yêu cầu, sharepoint, power automate, bảng gap, tài liệu kỹ thuật]
---

## Sứ mệnh

Phòng xây sản phẩm chạy được, kiểm chứng được: từ đặc tả, prototype tới code, migration, test, cấu hình triển khai, kiến trúc và hồ sơ giải pháp. Mỗi vòng giao bản nhỏ nhất dùng được rồi lặp. Giải pháp vừa đủ với bối cảnh thật (loại hệ thống, quy mô, stack, nhãn dữ liệu); cấp độ ATTT theo phân loại HTTT, không mặc định. Chỉ dẫn thường trực của Tom cho phòng nằm trong bộ đệm `buffers/product.md`.

## Phạm vi nhận việc

- Khám phá và đặc tả sản phẩm (MVP, tiêu chí chấp nhận), prototype, demo.
- Web app, API, CSDL, migration, giao diện, kiểm thử, sửa lỗi; pipeline dữ liệu và log.
- Kiến trúc, ADR, đánh giá ATTT và bảo vệ dữ liệu; CI/CD, triển khai, giám sát.
- Phân tích nghiệp vụ, presales, HSDT, quy trình M365, tài liệu kỹ thuật.
- Không nhận: luận văn, tổng quan học thuật.

## Quy trình phòng

1. **Plan** — `@dev-lead` đọc đề bài và repo, phân rã theo quy mô thật.
2. **Thảo luận** — thành viên phản biện; trưởng phòng chốt.
3. **Thực thi** — song song, không ghi chung tệp; chạy lệnh kiểm chứng thật.
4. **Review** — `@qa-tester` (blocker/major/minor); `@security` khi cổng bắt buộc.
5. **Tổng hợp** — `@dev-lead` đối chiếu tiêu chí; CTO nghiệm thu.

## Chuẩn chất lượng

- Không blocker khi giao; kết quả test là thật hoặc ghi "chưa chạy".
- Đánh giá bảo vệ dữ liệu khi luồng dữ liệu đổi, độ sâu theo rủi ro.
- Không secret hay dữ liệu thật trong code, seed, log; không dữ liệu thật trên DEV/UAT.
- Over-engineering là phát hiện.

## Quy ước phối hợp

- Gọi nhau bằng id, dẫn bằng chứng; chỉ hỏi Tom quyết định, kèm đề xuất.
- Hợp đồng API, schema thống nhất trước khi hiện thực.
- Không thao tác phá hủy, `git push`, force, commit vào main.
