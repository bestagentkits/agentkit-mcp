# Hướng dẫn sử dụng Web Console

Hướng dẫn này dành cho người vận hành gateway AgentKit MCP. Tài liệu chỉ cách bắt đầu trong
trình duyệt và nêu rõ console được phép hoặc không được phép thay đổi gì. [Tài liệu tham khảo về
console](console.md) mô tả kiến trúc và vị trí mã nguồn; [hợp đồng xác thực](auth-contract.md#web-console-console-console_enabled)
mô tả token và scope; [ADR 0023](adr/0023-web-console-framework-and-session.md) ghi lại các
quyết định bảo mật và quản trị.

## Chuẩn bị

Gateway phải bật module `gateway`, đặt `CONSOLE_ENABLED=true` và cấu hình
`DATA_ENCRYPTION_KEYS`. Console mặc định tắt; khi tắt, mọi đường dẫn `/console` đều không khả
dụng. Adapter phải build bundle console; nếu bundle không có, gateway vẫn chạy nhưng trang
console trả `503`.

`CONSOLE_OAUTH_CLIENT_ID` là tuỳ chọn. Khi trỏ tới public client AgentKit đã đăng ký, console có
**Sign in with AgentKit** (authorization code + PKCE). Nếu chưa cấu hình, dùng cách dán token của
chính mình. Public client không có secret. Không đưa token vào URL, file import, ảnh chụp màn hình
hay ticket hỗ trợ.

Token dùng cho browser phải là user token trực tiếp, có `mcp:manage` hoặc `observability:read`
(hoặc `subscriptions:manage` khi bật subscriptions), và không có `mcp:invoke`. Các trang server,
tool, approval và SkillX cần `mcp:manage`; các trang observability cần `observability:read`. Trang
thiếu quyền sẽ hiện trạng thái khoá; tính năng tắt trên instance sẽ hiện là unavailable. Danh mục
scope đầy đủ nằm trong
[hợp đồng xác thực](auth-contract.md).

## Đăng nhập và vòng đời phiên

1. Mở `/console` trên origin của gateway.
2. Chọn **Sign in with AgentKit** nếu operator đã cấu hình public client; nếu không, dán user
   access token của bạn.
3. Sau khi đăng nhập, mở menu tài khoản ở chân thanh bên (trên điện thoại là **More**) để xem bạn đang
   đăng nhập bằng tài khoản nào, đổi giao diện hoặc đăng xuất.

Thanh bên gồm **Home**, **Needs you**, **Sessions** (khi bật Swarm), **Skills**, **Servers**, **Databases**,
**API Vault**, **Activity** và **Settings**; các mục con của mỗi khu vực là tab ở đầu trang, và
**Ctrl/⌘ K** để tìm nhanh. Trên điện thoại, mục chính nằm ở thanh dưới, **More** mở phần còn lại.

Gateway niêm phong access token (và refresh token nếu đăng nhập SSO) trong HttpOnly cookie. CSRF
value chỉ nằm trong bộ nhớ của trang; bearer token không nằm trong browser storage. Phiên SSO có
thể tự gia hạn access token ngắn hạn cho tới giới hạn phiên; nếu gia hạn thất bại, đăng nhập lại.
Phiên dùng token dán tay không sống lâu hơn token. Đăng xuất sẽ revoke refresh grant SSO khi có
thể, nhưng access token đã bị sao chép vẫn có hiệu lực đến lúc hết hạn bình thường.

## Onboarding lần đầu

Trong **Home**, mở **Connect your AI client**, chọn ứng dụng và sao chép cấu hình.
Đăng nhập ứng dụng bằng cùng tài khoản. Chọn **Browse Skills** để cài bản phát hành công khai
đã xác minh và **Connect MCP Server** để thêm máy chủ từ xa. Làm mới ứng dụng rồi yêu cầu liệt
kê skill và máy chủ. Gateway không thể xác nhận một ứng dụng cụ thể đã đăng nhập thành công.
Bộ lọc danh mục và sắp xếp áp dụng cho kết quả tìm kiếm SkillX hiện tại. Trong **Skills**,
bạn chỉ có thể thay đổi các bản cài cá nhân. Danh sách dùng chung chỉ cho phép xem.

Trang **Home** có checklist **Server setup**. Đây là trạng thái đọc từ gateway, không phải lời
hứa: request lỗi hiện là unknown. Thứ tự thông thường:

1. **Sign in** bằng `mcp:manage`.
2. **Add a server** bằng URL Streamable HTTP hoặc import cấu hình client.
3. **Test it** và xem health của connection.
4. **Authenticate it** nếu upstream yêu cầu OAuth.
5. **Discover tools** bằng cách refresh catalog upstream.
6. Tuỳ chọn **pin tools** và chọn **exposure profile**.

Checklist hoàn tất khi connection được quản trị đã test/refresh thành công và có ít nhất một tool
trong catalog. Pin và exposure mode chỉ là bước tinh chỉnh. Cài đặt AI host không nằm trong
checklist; dùng giao diện cấu hình MCP của host đó.

## Xem agent đã làm gì

Mục **What your agents did** ở đầu trang **Home** cho biết chuyện gì đã xảy ra khi bạn vắng mặt. Đầu
tiên là những việc **cần bạn** (**Needs you**), ví dụ một lệnh gọi chờ duyệt hay một máy chủ cần đăng nhập
lại, mỗi việc có link tới đúng trang xử lý. Bên dưới là mỗi lần chạy một dòng, mới nhất ở trên. Mở một dòng
để xem đã thay đổi gì, lỗi gì và đã chạy workflow nào. Bạn có thể chọn 24 giờ hoặc 7 ngày gần nhất.

Một lần chạy là công việc của một ứng dụng, không có khoảng nghỉ nào dài hơn 30 phút. **May have changed
something** nghĩa là máy chủ không cho biết công cụ đó làm gì. Khi không ai biết một lệnh gọi đã được thực
hiện hay chưa, hãy kiểm tra tại dịch vụ đó trước khi yêu cầu agent làm lại. Trang này không bao giờ hiện nội
dung đã gửi hay nhận.

Bạn cũng có thể hỏi agent ngay trong chat xem các agent đã làm gì. Muốn được báo khi một workflow đã lưu
hoặc một lần chạy Swarm kết thúc hay đang chờ bạn, hãy đăng ký webhook cho `run.finished` và `run.stuck`.
Khi vài issue của một lần chạy Swarm chờ bạn trong lúc các issue khác vẫn làm tiếp, cả trang này lẫn webhook
đều nêu số của những issue đang chờ.

## Tìm và thêm MCP server

### Tìm trong registry

Mở **MCP Servers → Discover**. Tìm kiếm dùng official MCP Registry và nhận tên server dài
3–100 ký tự. Console hiển thị các listing active của publisher và phân trang.
Listing là metadata do publisher cung cấp: hãy tự kiểm tra publisher, endpoint và credential.

Chi tiết có thể hiện Streamable HTTP, SSE cũ và package. Chỉ remote Streamable HTTP tương thích
mới có thể thêm qua flow này. Console không chạy package, không chạy lệnh local, không gọi endpoint
chỉ để hiện listing, không thay biến của publisher và không đưa URL có credential vào form. Nếu
listing không dùng được, chọn **Add custom server**.

Registry là tra cứu public best-effort. Registry lỗi, listing sai hoặc bị rate limit không làm
ảnh hưởng server đã lưu; hãy retry hoặc nhập custom server. Chính sách outbound của gateway vẫn
được áp dụng khi test connection (endpoint public dùng HTTPS; HTTP loopback chỉ dành cho local
development).

### Thêm một server

Từ **Servers → Add server**, nhập tên lowercase duy nhất và endpoint. Có thể không dùng
credential hoặc thêm một header API key/token. Với OAuth, thêm server không có header rồi mở
OAuth panel ở trang connection. Nếu cần nhiều header, import cấu hình client.

Console chỉ hiện endpoint và tên header trong bước review, không hiện giá trị. Sau khi xác nhận,
credential được gửi một lần; gateway seal và không trả lại. Lần add đầu cũng test server và đọc
catalog. Nếu check đầu thất bại nhưng connection đã được lưu, mở trang chi tiết để test hoặc
refresh.

### Import cấu hình client

Form import nhận JSON `mcpServers` của các MCP client phổ biến và dạng `servers` của VS Code.
Preview trước, chọn entry cần tạo rồi apply. Preview chỉ hiện tên header. Entry local command/stdio
bị từ chối vì gateway không chạy command. Nội dung cấu hình được xoá sau apply; nếu import bị
gián đoạn, xem lại danh sách connection trước khi retry.

## Kết nối cơ sở dữ liệu

Mở **Databases** → **Connect a database**, chọn nhà cung cấp rồi nhập thông tin đăng nhập chỉ
đọc qua HTTPS. Kiểm tra kết nối, bỏ chọn những gì agent không được đọc rồi nhấn **Save and turn
on**. Giới hạn theo tenant và saved lookup nằm trong **More options**. Xem lại hoặc cách ly tool
trong **Published Tools**. **Query Playground** dùng token MCP riêng của cùng tài khoản.
Xem [hướng dẫn](databases.md) để thử một truy vấn và tìm hiểu khi nào cần runner riêng.

## Quản lý server và catalog

Mở **Servers** rồi chọn server. Đây là control plane của owner:

- **Test** kiểm tra connection; **Refresh catalog** đọc lại tools, resources và prompts.
  **Enable/Disable** có thể đảo ngược. OAuth có thể start, hoàn tất bằng one-time code hoặc renew
  khi grant có refresh token.
- **Replace credential** gửi header API key/token mới, thử revoke OAuth grant cũ và test server.
  Giá trị cũ không hiện lại. **Disconnect** xoá vĩnh viễn connection, credential, catalog và các
  bản ghi access liên quan; chỉ Disable nếu muốn dừng tạm thời.
- **Quarantine connection** giữ lại mọi tool, resource và prompt hiện có, đồng thời tắt
  auto-approval nội dung mới. Không có dữ liệu bị xoá. Phải review và approve từng definition hiện
  tại để release; không có bulk release.
- Bảng **Tools** hiện enabled state, risk, revision và approval. Tool đổi fingerprint hoặc đổi
  metadata view phải được review và approve fingerprint hiện tại trước khi agent discover/call.
  Console chỉ giữ definition hiện tại; hãy so sánh với tài liệu upstream hoặc schema mong đợi.
- Ở chế độ **Automatic**, thay đổi tương thích không làm tool dừng. Bảng hiện **newer version
  available**, agent vẫn dùng phiên bản bạn đã approve, và nút **Use the newer version** ở trang của
  tool chuyển sang bản mới khi bạn muốn.
- Resources và prompts được review riêng. **MCP Apps** federation là capability riêng của instance
  và connection; bật nó có thể đổi fingerprint và yêu cầu review lại.

Dùng **Servers → All tools** để xem toàn bộ server và preview schema/example. Example chỉ là hình dạng
tham khảo; nó không gọi tool và có thể thiếu field optional hoặc nested.

## Kiểm soát quyền truy cập của agent

Khi chưa có profile lưu, profile mặc định là `hybrid`. Trong **Exposure** của server/tool, pin
tool cần luôn hiện trực tiếp, unpin, hoặc chọn `on_demand`, `hybrid`, `direct`. Hybrid limit giới
hạn tập pin/direct. Mỗi thay đổi profile gửi kèm revision đã đọc; nếu người khác sửa trước, gateway
từ chối conflict và cần đọc lại.

Console chỉ preview policy khớp với owner. Đây không phải quyết định cuối: instance rules,
scope của token, trạng thái connection/tool và approval vẫn được kiểm tra trên từng MCP request.
Console không thêm/xoá policy, không trust annotation upstream, không sửa tool allow list và không
cấp `mcp:invoke` cho browser session.

**Stop all agents** là nút **Stop all** ở chân thanh bên (trên điện thoại là nút dừng ở đầu trang). Sau một lần xác
nhận, mọi lệnh gọi mới của agent bị từ chối, các tác vụ nền và Swarm run kết thúc. Lệnh đã gửi tới
server vẫn có thể chạy xong ở đó. Cài đặt quyền của bạn giữ nguyên. Trong lúc dừng, trang nào cũng có
thông báo kèm nút **Let agents work again**; việc đã dừng không tự chạy tiếp, hãy yêu cầu agent làm lại.
Bạn cũng có thể nhắn agent dừng tất cả trong chat, nhưng chỉ bạn mới cho agent làm việc lại được, trên
console.

**Needs you** liệt kê approval đang chờ và lịch sử, gồm target, impact, expiry, definition
đã bind và arguments đã redact. Console link tới trusted approval page; quyết định luôn thực hiện
ở đó. Muốn rút quyền, disable hoặc quarantine connection/tool, hoặc revoke client grant tại
authorization provider.

Trong **Servers → All tools**, dùng **Refine this page** để lọc trang hiện tại theo quy tắc phê duyệt, phạm vi của profile, công cụ đã ghim hoặc giao diện MCP App. Bạn có thể sao chép tên và đối số mẫu. Bản xem trước không cấp quyền gọi công cụ.

## Skill Store và Skills

Hai trang **Skill Store** và **Skills** cần `SKILL_LIBRARY_ENABLED=true`, database và phiên có
`mcp:manage` nhưng không có `mcp:invoke` để thay đổi. Phiên có `mcp:invoke` chỉ đọc được. Store tìm metadata public của SkillX. Tìm bằng keyword
hoặc xem chính xác `@publisher/skill` và version. Màn hình browse mặc định và tìm kiếm `plan` có
link starter beta tới `@bestagentkits/plan` `0.1.0`. Link chỉ mang tính gợi ý: mở release, verify
signed manifest và xem preview giới hạn, rồi mới chọn **Install**. Nếu registry hỗ trợ tìm gói phát hành, tên gói công khai
sẽ xuất hiện riêng với các mục trong danh mục. Mở gói để kiểm tra chữ ký và chọn phiên bản cụ thể
nếu chỉ có bản beta. Hai mục trùng tên chưa đủ để xác định chúng có cùng nhà phát hành.

Với release đã verify, có thể install, update, enable/disable, rollback về version trước còn giữ,
hoặc remove. Library thuộc owner: skill enabled chỉ được phục vụ cho MCP session của người đó,
cạnh built-in skill của gateway. Trang hiện publisher, provenance nếu có, release digest và preview
`SKILL.md` bị giới hạn. Gateway verify bytes theo manifest và không chạy declared scripts. Signed
source release pin được giữ nguyên. Với `@bestagentkits/plan`, chỉ frontmatter mở đầu chính xác
`name: ak:plan` mới được đổi thành `name: plan` khi chiếu qua MCP; digest trong metadata resource
khớp với các adapted bytes được phục vụ. Projection này không cấp entitlement cho kit.

Nội dung paid hoặc kit reserved cần entitlement mà library hiện chưa cung cấp. Nếu SkillX tạm
không khả dụng, skill đã cài và verify vẫn dùng được; search/update mới có thể lỗi. Sau khi đổi
library, refresh skill list hoặc reconnect MCP client. MCP host vẫn cần grant `skills:read` riêng
để đọc skill.

## Memory (Trí nhớ)

**Skills → Memory** hiển thị những gì agent đã lưu từ các cuộc trò chuyện. Bạn có thể nói với bất kỳ
agent nào đã kết nối “hãy nhớ rằng chúng tôi gửi hóa đơn vào ngày 5” hoặc “lưu cách tôi muốn viết
báo cáo tuần thành một skill”; các agent khác của bạn sẽ dùng được.

- **Skills saved from chat** hiện từng skill, agent nào đã lưu và nội dung skill dặn agent làm gì.
  Skill đang chờ sẽ chưa được dùng cho đến khi bạn chọn **Approve**; **Home** và **Needs you** cũng
  liệt kê nó. Việc này xảy ra ở chế độ xét duyệt, hoặc khi nội dung yêu cầu agent bỏ qua quy tắc hay
  bước phê duyệt. **Discard new version**
  giữ lại phiên bản đang dùng.
- **Remembered facts** liệt kê mọi ghi nhớ, kèm ai lưu và lưu lúc nào. Tìm bằng bất kỳ từ nào, không
  cần gõ dấu.
- **Delete** xóa hẳn một mục.

Muốn thay đổi cần phiên có `mcp:manage` và không có `mcp:invoke`. Mật khẩu và khóa không bao giờ
được lưu. Trang sẽ báo nếu người vận hành đã tắt tính năng này.

## Theo dõi Swarm

Mục **Swarm** chỉ có trong menu khi operator bật AgentKit Swarm. Chi phí hiện là mô phỏng, AgentKit
không trừ tiền. Lần chạy bằng gói OpenCode Go của chính bạn vẫn dùng hạn mức hoặc số dư của bạn ở đó.

1. Giao việc trong ứng dụng AI của bạn, ví dụ "Dùng Swarm so sánh ba nhà cung cấp thanh toán". Run bắt
   đầu ngay và hiện ở đây; agent cho bạn biết giới hạn chi phí của run và cách dừng.
2. **Spending** cho thấy hôm nay các run đã dùng bao nhiêu, còn lại bao nhiêu, các giới hạn của bạn và giờ
   bắt đầu ngày mới theo đồng hồ của bạn. Nếu bạn không đặt giới hạn thì run không bị giới hạn. Đặt hoặc
   hạ giới hạn cho mỗi run hay mỗi ngày có hiệu lực ngay với các run bắt đầu sau đó; trang sẽ đề nghị dừng
   run còn đang chạy. Muốn tăng hoặc bỏ giới hạn, bấm nút để mở trang tài khoản. Giới hạn tính chi phí của
   mô hình AI và, với việc lập trình, thời gian chạy môi trường làm việc của agent. Nền tảng chịu phần thời
   gian mất do lỗi của nền tảng, nhưng phần đó vẫn tính vào giới hạn.
   Khi bạn yêu cầu agent giới hạn số token của model hoặc số lần gọi công cụ, yêu cầu phê duyệt và run cũng
   hiện giới hạn đó cùng lượng đã dùng. Các agent trong run dùng chung. Khi dùng hết, công việc kết thúc và
   phần đã lưu được giữ lại; muốn làm tiếp, hãy yêu cầu một run mới với giới hạn cao hơn.
3. Agent chỉ hỏi bạn trước khi run sẽ vượt giới hạn bạn đặt, hoặc khi hạn mức trong ngày còn lại ít. Yêu cầu
   hiện ở **Waiting for your approval** kèm repository, issue, giới hạn chi phí, giới hạn thời gian và mức
   riêng tư. Chọn **Approve** hoặc **Decline**, rồi bảo agent tiếp tục. Bạn chỉ duyệt đúng những điều khoản
   đang hiển thị, và việc duyệt không đổi giới hạn nào. Phê duyệt hết hiệu lực khi bạn hạ giới hạn.
4. Mở run để xem hoạt động của từng agent, timeline và kết quả. **Metered** là chi phí theo mức sử dụng
   đã ghi nhận. **Simulated charge** là số tiền mô phỏng, tối đa bằng hạn mức dù chi phí đo được cao hơn.
   Kết quả cũ có thể chỉ có số ước tính **Estimated charge**. Phần giữ chỗ và phần chưa xác nhận làm giảm
   ngân sách còn lại trong lúc chờ đối soát. AgentKit không thu tiền.
   **What it needs from you** nằm trên cùng. Trả lời yêu cầu hoặc tăng hạn mức để chạy tiếp. Khi run có
   nhiều việc, **Tasks** đếm số việc theo trạng thái và cho biết mỗi việc đang làm hay đang chờ gì, draft
   pull request và chi phí của nó. Việc đang chờ hoặc bị chặn có link tới việc liên quan, và timeline có thể
   chỉ hiện một việc.
   Khi runtime có ghi lại, **Chat** hiện câu trả lời của từng agent ngay trong lúc agent đang viết, cùng các
   lần gọi tool (đóng sẵn, bấm để mở); dưới mỗi câu trả lời là số token đã đọc và đã viết, tốc độ và tỉ lệ
   đọc từ cache. Bên cạnh là model và effort, mức đầy của context window (phần chia nhỏ là ước tính),
   checklist, thay đổi code và các connector. **Timeline** vẽ theo thời gian ai làm, ai chờ, ai gọi tool; trỏ
   vào một thanh, hoặc focus rồi dùng phím mũi tên. Số liệu không được ghi lại sẽ hiện là không có.
   Khi các việc phụ thuộc nhau, **Messages** ở mỗi việc cho thấy việc đó và các việc khác đã nhắn gì cho nhau;
   với run nghiên cứu, **Sources** liệt kê những nơi run đã xong từng tra cứu. Cả hai do agent viết, nên hãy tự
   kiểm tra điều quan trọng.
   Nếu bạn giao nhiều issue, **Plan** cho thấy thứ tự làm và phần dành cho bước xem lại cuối cùng. **Stop
   issue** dừng hẳn một issue, các issue khác vẫn chạy; draft đã mở vẫn mở.
   **Move up** và **Move to the end** đổi thứ tự những việc chưa bắt đầu. Không việc nào vượt lên trước việc
   mà nó cần kết quả; đổi thứ tự không khởi động gì và không đổi giới hạn. Kết quả nói rõ bước tiếp theo
   cho từng issue. Muốn làm tiếp phần còn lại, bảo agent "Làm tiếp những gì còn dang dở trong run này"; việc
   đã xong không bị tính tiền lần nữa.
   Khi preview đã được thiết lập, agent viết code còn có thể cho bạn xem ứng dụng nó đang làm. Trang run khi
   đó có **Open preview**, mở ứng dụng ở tab mới trên một địa chỉ riêng, và **Close preview**; danh sách đánh
   dấu run là **Preview open**. Ứng dụng do agent tạo, chưa được kiểm duyệt, và có thể gửi ra ngoài những gì
   nó hiển thị: đừng nhập mật khẩu vào đó. Nó tự đóng khi agent làm xong hoặc đang chờ. Chỉ bạn mở được.
5. **Pause**, **Resume** và tăng giới hạn của run có hiệu lực ngay. **Stop this run**, **Stop this app** và
   **Stop everything** hỏi lại một lần vì run đã dừng không thể chạy tiếp. Dừng một ứng dụng sẽ dừng các run
   của nó và không cho nó bắt đầu run mới, kể cả khi nó vẫn còn đăng nhập, cho đến khi bạn chọn **Allow
   again** ở **Stopped apps**. Ứng dụng đó cũng không còn xem được kết quả các run cũ của nó; bạn thì vẫn xem
   được. Dừng tất cả còn thu hồi các phê duyệt chưa agent nào dùng, và không run nào bắt đầu được cho đến
   khi bạn chọn **Allow new runs again**. Đăng xuất ứng dụng ở nơi khác không dừng các run của nó.

Nếu trang có mục **GitHub**, agent còn có thể sửa code cho bạn. Chọn **Connect GitHub** một lần rồi đồng ý
trên GitHub; bạn quay lại đúng trang này. Agent chỉ làm được trên những repository bạn có quyền push. Khi
kết nối, bạn cho phép agent mở draft pull request ở đó mà không hỏi lại: mỗi issue bạn nêu có một draft, nên một
yêu cầu có thể mở tới mười. Ai đọc được
repository đều thấy draft, mang tiêu đề của issue (không có issue thì là phần đầu của mục tiêu), kèm tóm tắt, các bước
kiểm tra, điểm còn mở và chi phí. Bạn có thể đổi tên trên GitHub trước khi merge. Link nằm trong
phần kết quả của run; nếu không có, phần đó nói rõ lý do và thay đổi vẫn nằm trong **Files**. Không
có gì được merge thay bạn. Khi agent báo chưa kết nối GitHub, hãy mở đường link agent gửi. **Disconnect
GitHub** ngừng quyền này ngay: các run đang sửa code sẽ dừng, còn draft đã mở vẫn nằm trên GitHub. Kết nối
tài khoản khác cũng vậy. Khi trang nói rằng agent có thể đẩy thêm commit lên draft có check bị lỗi, quyền đó
bật sẵn, kể cả với kết nối đã tạo từ trước.

Trang tự cập nhật khi đang mở. **Reconnecting** nghĩa là trang đang hiển thị trạng thái cuối cùng đã
biết và sẽ tiếp tục từ chỗ dừng. Danh sách bắt đầu bằng các run mới nhất; **Show older runs** hiện thêm.

### File của một run

Khi run kết thúc, **Files** liệt kê những gì agent tạo ra và những gì được đính kèm, cùng thời điểm bạn
còn mở được. **Open** hiện văn bản và thay đổi code ngay trên trang; **Download** lưu bất kỳ file nào.
Loại file khác và file trên 1 MB chỉ tải về được. File bị giữ lại, chưa lưu được hoặc đã xoá đều được ghi
rõ, kèm lý do nếu có. File do agent tạo ra: hãy kiểm tra trước khi chạy hoặc chia sẻ.

File bạn hoặc agent đính kèm vào một run không riêng tư giữ thời hạn của lần tải lên, thường là một ngày và
tối đa bảy ngày, nên có thể hết hạn sớm hơn phần còn lại. Trang hiện thời hạn đó ngay cạnh file.

Run riêng tư chỉ giữ file, kể cả file đính kèm, trong thời gian ngắn sau khi kết thúc, thường là một
giờ. Hãy tải những gì bạn cần trước thời điểm hiển thị.

**Delete saved content** xoá ngay mục tiêu, kết quả, nhật ký hoạt động và file. Trang hỏi lại một lần, nói rõ
cái gì mất và cái gì còn (chi phí và phê duyệt của bạn), và không thể hoàn tác. Sau đó trang cho biết
riêng nội dung đã mất ở đây và ở nơi agent chạy hay chưa. Bản sao chưa được xác nhận đã xoá sẽ
hiện đúng như vậy, kèm thời điểm nó tự hết hạn.

## Khi tính năng không khả dụng

- **Trang bị khoá:** đăng nhập bằng scope được nêu. Không thêm `mcp:invoke` vào token browser;
  console cố ý từ chối token có agent authority đó.
- **Feature unavailable:** operator phải bật module/flag tương ứng và cấp scope được quảng cáo.
  UI không tự suy diễn trạng thái khi feature tắt.
- **Dữ liệu unknown/offline/stale:** retry hoặc xem health và thời điểm đọc cuối. Console không
  điền dữ liệu thiếu bằng phỏng đoán.
- **Outcome unknown sau mutation:** reload và kiểm tra trạng thái. Console gửi mutation một lần và
  không tự retry khi response bị mất.

[Mã nguồn sở hữu allowlist mutation](../packages/core/src/console/routes.ts) có `CONSOLE_CHANGES`;
đây là authority cuối cùng cho các thay đổi browser được phép. Ma trận trang và vị trí mã nguồn
nằm trong [`docs/console.md`](console.md).
