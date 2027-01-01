# AgentKit MCP

[English](README.md) | **Tiếng Việt**

**There are millions of MCP servers, but this one is yours.** Một MCP cho tất cả.

**Cổng năng lực (capability gateway) cho AI agent**, mã nguồn mở và tự host được. Gateway phục vụ
Skills qua MCP và cho mỗi người dùng đặt các MCP server upstream của riêng mình sau một endpoint duy
nhất có kiểm soát chính sách, đăng nhập bằng AgentKit OAuth. Giấy phép Apache-2.0.

> Build once. Manage centrally. Deploy anywhere. Use with any compatible agent.

| Endpoint                                | Môi trường                        |
| --------------------------------------- | --------------------------------- |
| `https://mcp.agentkit.best/mcp`         | Production                        |
| `https://staging.mcp.agentkit.best/mcp` | Staging (bản beta build từ `dev`) |

## Tính năng chính

- **SSH qua MCP.** Ghép runner trong mạng riêng, cấp quyền
  theo dịch vụ và thư mục, duyệt thay đổi và kiểm tra bằng chứng trong console.
  Có thể cấu hình [thư mục được quản lý trên Linux và Windows](apps/ssh-runner/managed-files.md)
  và [tác vụ bảo trì](apps/ssh-runner/tasks.md). Xem [hướng dẫn runner](apps/ssh-runner/README.md), [hướng dẫn tự host](docs/ssh-self-hosting.md) và [thiết kế bảo mật](docs/adr/0079-ssh-over-mcp.md). Cổng tự host bật bằng `ssh` trong `MODULES`.

- **Endpoint MCP từ xa.** Streamable HTTP không trạng thái, dựng trên TypeScript SDK v2 chính thức.
  Một handler phục vụ cả client 2026-07-28 lẫn client thế hệ 2025.
- **Skills qua MCP.** Hỗ trợ native `skills/list`, `skills/get` và `resources/read` có kiểm tra
  digest, kèm các tool tương thích cho host chưa hỗ trợ skills native.
- **[Truy vấn cơ sở dữ liệu qua MCP](docs/databases.md).** Mở **Databases** trên dashboard để kết nối
  PostgreSQL, Supabase, MySQL, SQLite, MongoDB hoặc D1, chọn trường và duyệt tool chỉ đọc.
  Có thể kết nối trực tiếp khi môi trường hỗ trợ hoặc dùng runner riêng. Ba Skill có sẵn hướng dẫn
  cài đặt, truy vấn và xử lý lỗi.
- **Gateway MCP over MCP.** Mỗi người dùng tự kết nối MCP server upstream của mình. Agent làm việc
  qua một bộ meta-tool nhỏ (tìm, xem, gọi) thay vì nạp toàn bộ tool upstream, và mọi lời gọi đều đi
  qua chính sách, phê duyệt và exposure profile của chủ sở hữu.
- **An toàn mặc định.** Thông tin xác thực upstream được niêm phong bằng AES-256-GCM và không bao giờ
  hiển thị lại. Lưu lượng upstream đi qua fetch chống SSRF. Token của người gọi không bao giờ bị
  chuyển tiếp lên upstream.
- **Khám phá và định tuyến.** Một lượt tìm kiếm xếp hạng các tool, skill, resource và prompt mà người
  gọi được phép dùng, và Decision Layer tất định đề xuất vài lựa chọn tốt nhất cho một tác vụ. Không
  cần khóa API của model.
- **Đăng nhập GitHub hoặc Google.** Gateway tự host có thể cho người dùng đăng nhập mà không cần tài
  khoản AgentKit ([hướng dẫn, tiếng Anh](docs/community-sign-in.md)).
- **AgentKit OAuth.** Metadata RFC 9728, xác minh JWT cục bộ, thử thách scope mà host hiểu được, và
  service principal (client credentials) cho truy cập máy-với-máy.
- **Management API.** REST API theo chủ sở hữu dưới `/api/v1`, mô tả bằng
  [hợp đồng OpenAPI 3.1](docs/openapi.yaml).
- **Chạy ở đâu cũng được.** Một lõi di động chạy trên Cloudflare Workers, Node 22.13+ hoặc Docker, cùng
  một bộ kiểm thử tuân thủ chạy trên từng adapter.

Danh sách đầy đủ, chi tiết nằm trong [tài liệu tính năng](docs/features.md) (tiếng Anh).

## Tính năng tùy chọn và bản xem trước

Các tính năng này tắt mặc định trên instance tự host. Hai cột hosted cho biết
[`apps/worker/wrangler.jsonc`](apps/worker/wrangler.jsonc) bật gì, không phải kết quả kiểm tra trực tiếp.

| Tính năng                                                                | Cờ                            | Staging | Production |
| ------------------------------------------------------------------------ | ----------------------------- | :-----: | :--------: |
| Thư viện skill cá nhân                                                   | `SKILL_LIBRARY_ENABLED`       |   bật   |    bật     |
| Skill của kit trả phí (staging liệt kê và lease, chưa đọc được nội dung) | `KIT_SKILLS_ENABLED`          |   bật   |    bật     |
| Web console tại `/console`                                               | `CONSOLE_ENABLED`             |   bật   |    bật     |
| Durable job và MCP Tasks                                                 | `MCP_TASKS_ENABLED`           |   bật   |    bật     |
| Webhook MCP Events                                                       | `MCP_EVENTS_ENABLED`          |   bật   |    bật     |
| Giao diện MCP Apps                                                       | `MCP_APPS_ENABLED`            |   bật   |    bật     |
| Artifacts                                                                | `ARTIFACTS_ENABLED`           |   bật   |    bật     |
| Quan sát hệ thống (hybrid observability)                                 | `OBSERVABILITY_ENABLED`       |   bật   |    bật     |
| Tool Build with AK                                                       | `MODULES=build_with_ak`       |   bật   |    bật     |
| SSH qua MCP ([hướng dẫn runner](apps/ssh-runner/README.md))              | `MODULES=ssh`                 |   bật   |    bật     |
| Chia sẻ hạn mức subscription                                             | `SUBSCRIPTIONS_ENABLED`       |   bật   |    bật     |
| Gói SkillX bên cạnh skill có sẵn                                         | `SKILLX_PACKAGES`             |   tắt   |    tắt     |
| Xếp hạng lại ngữ nghĩa bằng khóa model của chủ sở hữu                    | `DECISION_RERANK_ENABLED`     |   bật   |    bật     |
| Liên kết MCP Apps từ upstream                                            | `MCP_APPS_FEDERATION_ENABLED` |  bật¹   |    bật¹    |
| Module Account và Contributor                                            | `MODULES=account,contributor` |   tắt   |    tắt     |
| Enterprise-Managed Authorization (chưa kiểm chứng với IdP thật)          | `EMA_ENABLED`                 |   tắt   |    tắt     |

¹ Phục vụ cho host hỗ trợ MCP Apps (`MCP_APPS_FEDERATION_CLIENTS` là `*`), chỉ với kết nối mà chủ sở hữu đã bật giao diện ([ADR 0026](docs/adr/0026-upstream-mcp-apps-federation.md#generic-hosts-2027-01-01)).

Lộ trình nằm ở
[epic v1.0 (#1)](https://github.com/bestagentkits/agentkit-mcp/issues/1) và
[MCP over MCP (#2)](https://github.com/bestagentkits/agentkit-mcp/issues/2).

## Bắt đầu nhanh

### Dùng gateway có sẵn

Thêm endpoint như một MCP server từ xa (Streamable HTTP). Trong Claude Code:

```bash
claude mcp add --transport http agentkit https://mcp.agentkit.best/mcp
```

Đăng nhập AgentKit khi host yêu cầu, rồi gọi `server_info` để xem phiên bản giao thức, các module
đang bật và các scope bạn được cấp (thêm `full: true` để xem cả danh mục năng lực). Mở gốc gateway
(`/`) trên trình duyệt sẽ thấy trang giới thiệu; client khác nhận mô tả dịch vụ dạng JSON.

### Chạy cục bộ

Cần Node 22.13+ và pnpm 9.

```bash
pnpm install
pnpm --filter @agentkit-mcp/worker dev   # http://127.0.0.1:8787/mcp, tắt xác thực trên loopback
```

### Tự host bằng Docker

```bash
docker compose up -d --build   # image chạy non-root, cổng chỉ mở trên 127.0.0.1
```

Đặt cấu hình trong file `.env` cạnh `compose.yaml` và không bao giờ commit file này. Trước khi phục vụ
client từ xa, hãy đọc [hướng dẫn tự host](docs/self-hosting.md): TLS, ghim chủ sở hữu
(`GATEWAY_OWNER_SUBJECT`), đăng ký với máy chủ xác thực AgentKit và sao lưu.

## Tài liệu

Tài liệu chi tiết hiện viết bằng tiếng Anh.

| Chủ đề                           | Đọc                                                                            |
| -------------------------------- | ------------------------------------------------------------------------------ |
| Mọi thứ gateway làm, chi tiết    | [Tài liệu tính năng](docs/features.md)                                         |
| Biến môi trường                  | [Tham chiếu cấu hình](docs/configuration.md)                                   |
| Tự host trên Node hoặc Docker    | [Hướng dẫn tự host](docs/self-hosting.md)                                      |
| Cấu trúc repo, lệnh và kiểm thử  | [Phát triển](docs/development.md)                                              |
| Phát hành, staging và production | [Phát hành và triển khai](docs/release-and-deploy.md)                          |
| Token và scope                   | [Hợp đồng xác thực](docs/auth-contract.md)                                     |
| Rủi ro và biện pháp giảm thiểu   | [Mô hình mối đe dọa](docs/threat-model.md)                                     |
| Web console                      | [Console](docs/console.md), [hướng dẫn sử dụng (VI)](docs/console-guide.vi.md) |
| Host và client đã kiểm chứng     | [Ma trận hỗ trợ](docs/support-matrix.md)                                       |
| Lý do thiết kế                   | [Các quyết định kiến trúc](docs/adr/)                                          |
| Toàn bộ tài liệu                 | [Mục lục tài liệu](docs/README.md)                                             |

## Đóng góp

Pull request nhắm vào nhánh `dev` và đặt tiêu đề theo Conventional Commits. Xem
[CONTRIBUTING.md](CONTRIBUTING.md). Báo cáo lỗ hổng bảo mật theo hướng dẫn riêng tư trong
[SECURITY.md](SECURITY.md).

## Giấy phép

Gateway dùng giấy phép Apache-2.0 và miễn phí khi tự host. Skill và kit thương mại của AgentKit được
cấp phép riêng và không bao giờ nằm trong repo này, fixture, image hay artifact phát hành. Các skill
mẫu trong `packages/core/src/skills/` dùng Apache-2.0. Hợp đồng và template Build with AK trong
`packages/core/src/modules/build-with-ak/` được port từ bộ công cụ Build with AK giấy phép MIT; thông
báo giấy phép nằm ở [`LICENSE-MIT`](packages/core/src/modules/build-with-ak/LICENSE-MIT).
