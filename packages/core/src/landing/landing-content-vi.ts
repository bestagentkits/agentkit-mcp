import type { FaqItem, FeatureGroup, IncomingFeature, PrimaryFeature, UseCase } from './landing-content.js';

/** Keep the same feature ids, issue links, availability and examples as the English page. */
export const PRIMARY_FEATURES: readonly PrimaryFeature[] = [
  {
    id: 'skills',
    icon: 'book',
    title: 'Skills over MCP',
    items: [
      {
        name: 'Hỗ trợ kỹ năng trực tiếp',
        description:
          'Agent đọc kỹ năng qua phần mở rộng Skills của MCP. Cổng MCP kiểm tra mã băm mỗi lần đọc và cung cấp công cụ tương thích cho ứng dụng chưa hỗ trợ phần mở rộng này.',
      },
      {
        name: 'Thư viện kỹ năng cá nhân',
        description: 'Cài đặt, cập nhật, bật, tắt hoặc khôi phục phiên bản cũ của kỹ năng.',
      },
      {
        name: 'Các bộ kit của bạn trên AgentKit',
        description: 'Chỉ các phiên làm việc của bạn mới truy cập được kỹ năng trong những bộ kit bạn sở hữu.',
      },
    ],
  },
  {
    id: 'mcps',
    icon: 'plug',
    title: 'MCPs over MCP',
    items: [
      {
        name: 'Kết nối nhiều máy chủ MCP',
        description:
          'Kết nối mỗi máy chủ từ xa một lần. Sau đó, dùng các công cụ của cổng MCP như mcp_search_tools và mcp_call_tool để liệt kê, tìm kiếm, xem chi tiết và gọi công cụ trên các máy chủ đó.',
      },
      {
        name: 'Cách hiển thị công cụ',
        description:
          'Agent chỉ cần vài công cụ lõi để tìm và chạy mọi thứ bạn đã kết nối. Bạn có thể ghim những công cụ muốn luôn hiện sẵn.',
      },
      {
        name: 'Kiểm soát thay đổi',
        description:
          'Khi máy chủ thay đổi định nghĩa của công cụ, tài nguyên hoặc prompt, agent chỉ thấy bản mới sau khi bạn duyệt mã nhận dạng của bản đó.',
      },
      {
        name: 'Đăng nhập vào máy chủ',
        description:
          'Xác thực bằng OAuth (PKCE), khóa API hoặc header. Cổng MCP mã hóa thông tin xác thực khi lưu và hỗ trợ nhập hàng loạt cấu hình.',
      },
      {
        name: 'Chọn cách xử lý',
        description: 'Cổng MCP dùng quy tắc cố định để chọn chức năng phù hợp với từng việc.',
      },
      {
        name: 'Kết nối ra ngoài an toàn',
        description:
          'Cổng MCP chỉ gọi máy chủ qua HTTPS và từ chối địa chỉ mạng riêng cũng như địa chỉ truy cập siêu dữ liệu đám mây.',
      },
    ],
  },
  {
    id: 'apis',
    icon: 'api',
    title: 'APIs over MCP',
    items: [
      {
        name: 'Cho agent dùng REST API của bạn',
        description:
          'Nhập REST API từ OpenAPI (JSON hoặc YAML), Postman hoặc cURL, rồi xem lại trước khi cho agent tìm và gọi từng thao tác. Mỗi lượt gọi đều áp dụng cùng chính sách, quy trình phê duyệt và ghi nhật ký như các công cụ khác.',
      },
      {
        name: 'Mô hình không nhận khóa API',
        description:
          'Cổng MCP mã hóa thông tin xác thực khi lưu, chỉ thêm vào lúc gửi yêu cầu và loại bỏ khỏi mọi phản hồi, nhật ký và lịch sử gọi.',
      },
      {
        name: 'Phiên bản, lịch sử và chia sẻ',
        description:
          'Xem trước dữ liệu nhập, so sánh và khôi phục phiên bản, tra cứu lịch sử gọi và chia sẻ bộ API trong không gian làm việc. Mỗi thành viên dùng thông tin xác thực riêng.',
      },
      {
        name: 'Quy trình, giám sát và bộ nhớ đệm',
        description:
          'Lưu quy trình gồm các lượt gọi có kiểm soát, xem thay đổi nào trên máy chủ gây lỗi và tùy chọn bật bộ nhớ đệm cho công cụ chỉ đọc đã qua xét duyệt.',
      },
      {
        name: 'Code Mode và API cục bộ',
        description:
          'Agent có thể chạy tập lệnh gọi nhiều công cụ trong môi trường cách ly. Kết nối qua thiết bị cho phép dùng cả API chỉ phản hồi trên máy của bạn.',
      },
    ],
  },
  {
    id: 'databases',
    icon: 'database',
    title: 'Databases over MCP',
    note: {
      text: 'Bạn tự chạy một trình chạy cơ sở dữ liệu nhỏ cạnh dữ liệu.',
      link: 'Xem hướng dẫn cơ sở dữ liệu',
      path: 'blob/main/docs/databases.md',
    },
    items: [
      {
        name: 'Công bố thao tác đọc, không cấp tài khoản cơ sở dữ liệu',
        description:
          'Công bố các thao tác đọc có tên và phiên bản, chẳng hạn order_status. Agent chỉ gửi tham số có kiểu, không thấy thông tin kết nối và không tự viết SQL.',
      },
      {
        name: 'Thông tin kết nối ở lại trình chạy',
        description:
          'Trình chạy đọc PostgreSQL, Supabase, MySQL, SQLite, MongoDB hoặc Cloudflare D1 và tự giữ thông tin kết nối. Các dòng đọc được đi qua cổng MCP đến agent, nên chỉ công bố những trường agent được phép xem.',
      },
      {
        name: 'Chỉ đọc, giới hạn theo từng tenant',
        description:
          'Mỗi quyền truy cập gắn với một tenant và trình chạy thêm điều kiện đó vào mọi lượt đọc. Mỗi lượt đọc trả tối đa 200 dòng và 128 KiB.',
      },
      {
        name: 'Thay đổi dữ liệu và tự viết query khi bạn muốn',
        description:
          'Kết nối trong console và chọn quyền của agent: chỉ đọc, sửa các bảng đã chọn, hoặc toàn quyền kèm query tự viết. Có thể yêu cầu duyệt từng thay đổi và xem log mã hoá 30 ngày.',
      },
      {
        name: 'Duyệt trước khi dùng',
        description:
          'Thao tác mới hoặc đã thay đổi phải chờ bạn duyệt mã nhận dạng. Mỗi lượt gọi đều áp dụng cùng chính sách và ghi nhật ký như các công cụ khác.',
      },
      {
        name: 'Kèm sẵn kỹ năng',
        description:
          'Các kỹ năng database-setup, database-query và database-debug hướng dẫn thiết lập, truy vấn và xử lý sự cố.',
      },
    ],
  },
  {
    id: 'ssh',
    icon: 'terminal',
    title: 'SSH over MCP',
    note: {
      text: 'Bạn tự chạy một trình chạy SSH nhỏ trong mạng của mình.',
      link: 'Xem hướng dẫn trình chạy',
      path: 'blob/main/apps/ssh-runner/README.md',
    },
    items: [
      {
        name: 'Khóa nằm trong mạng của bạn',
        description:
          'Ghép một trình chạy Linux nhỏ với cổng MCP. Địa chỉ máy chủ và khóa SSH nằm trên máy đó, trình chạy tự kết nối ra ngoài qua HTTPS và khóa máy chủ được ghim.',
      },
      {
        name: 'Thao tác định sẵn, không phải shell',
        description:
          'Cấp cho từng ứng dụng những thao tác, dịch vụ và thư mục cụ thể kèm thời hạn. Không có shell tùy ý, terminal hay chuyển tiếp cổng.',
      },
      {
        name: 'Kiểm tra dịch vụ và đọc tệp',
        description:
          'Agent xem trạng thái hệ thống, đĩa và dịch vụ, liệt kê thư mục, đọc đoạn văn bản có giới hạn rồi theo dõi từng tác vụ bằng ssh_get_job.',
      },
      {
        name: 'Thay đổi phải chờ bạn duyệt',
        description:
          'Khởi động lại, tải lên và tải xuống đều chờ bạn duyệt trong bảng điều khiển, kể cả ở chế độ tự động. Mỗi tác vụ đều có biên nhận.',
      },
      {
        name: 'Không tự chạy lại',
        description: 'Nếu kết quả của một thay đổi bị thất lạc, tác vụ được đánh dấu outcome_unknown thay vì chạy lại.',
      },
    ],
  },
  {
    id: 'agents',
    icon: 'robot',
    title: 'Agents over MCP',
    note: {
      preview: true,
      text: 'Bạn cần kết nối nhà cung cấp mô hình của riêng mình để chạy. Nhà cung cấp có thể tính phí.',
      link: 'Kết nối nhà cung cấp',
      path: 'blob/main/docs/swarm.md#choose-a-model-provider',
    },
    items: [
      {
        name: 'Làm việc ở chế độ nền',
        description:
          'Giao cho AgentKit Swarm một đề tài nghiên cứu hoặc một issue trên GitHub. Agent trên đám mây vẫn làm việc khi bạn đóng ứng dụng.',
      },
      {
        name: 'Đặt phạm vi công việc',
        description:
          'Xem kế hoạch bằng swarm_preview và đặt giới hạn chi tiêu trước khi gọi swarm_start. AgentKit không thu phí trong giai đoạn thử nghiệm.',
      },
      {
        name: 'Theo dõi từ thiết bị khác',
        description:
          'Xem tiến độ bằng swarm_status, tạm dừng hoặc dừng hẳn bằng swarm_control. Xem kết quả trong bảng điều khiển hoặc lấy về bằng swarm_result.',
      },
      {
        name: 'Xem lại kết quả',
        description:
          'Đọc báo cáo nghiên cứu hoặc kiểm tra bản vá. Khi được cấp quyền trên GitHub, agent có thể mở pull request nháp để bạn xem xét.',
      },
    ],
  },
];

export const OTHER_FEATURES: readonly FeatureGroup[] = [
  {
    title: 'Một MCP cho tất cả',
    items: [
      {
        name: 'Streamable HTTP cho hai thế hệ giao thức',
        description:
          'Một điểm kết nối từ xa hỗ trợ cả chuẩn 2026-07-28 lẫn các phiên bản năm 2025. Cổng MCP dùng SDK TypeScript chính thức và không lưu trạng thái phiên.',
      },
      {
        name: 'Kiểm tra giao thức',
        description:
          'Header định tuyến phải khớp với nội dung yêu cầu. Mỗi yêu cầu có tối đa 4 MiB nội dung. Ứng dụng đã đăng ký sẽ nhận thông báo khi danh sách thay đổi.',
      },
      {
        name: 'Nhiều cách triển khai',
        description:
          'Cloudflare Workers và Node dùng chung phần lõi và bộ kiểm thử tương thích. Bạn có thể tự triển khai bằng Node hoặc Docker.',
      },
    ],
  },
  {
    title: 'Gọi công cụ ở chế độ nền',
    items: [
      {
        name: 'Agent mặc định tự làm việc',
        description: 'Bạn chọn thao tác nào cần hỏi ý kiến trước, cho cả tài khoản, một kết nối hoặc từng công cụ.',
      },
      {
        name: 'Tiếp tục sau khi ngắt kết nối',
        description:
          'Các lượt gọi công cụ, quy trình, tập lệnh và hàm chạy lâu có thể tiếp tục ở chế độ nền khi agent ngắt kết nối. Kết quả được giữ trong 24 giờ.',
      },
      {
        name: 'Gửi lại an toàn',
        description:
          'Thao tác ghi có khóa chống lặp chỉ chạy một lần. Nếu gửi lại trong 24 giờ, bạn nhận được kết quả đầu tiên.',
      },
      {
        name: 'Kiểm tra trước khi chạy lâu',
        description:
          'mcp_diagnose báo cùng lúc các vấn đề như phiên đăng nhập hết hạn, thiếu khóa hoặc công cụ đã thay đổi, kèm một liên kết để xử lý.',
      },
      {
        name: 'Dừng và xem tóm tắt',
        description:
          'Nút Stop all agents dừng mọi công việc chạy nền chỉ với một lần nhấn. Bản tóm tắt cho biết các agent đã làm gì.',
      },
    ],
  },
  {
    title: 'Đăng nhập và xác thực',
    items: [
      {
        name: 'AgentKit OAuth',
        description:
          'Ứng dụng đăng nhập bằng tài khoản AgentKit của bạn qua OAuth. Cổng MCP kiểm tra từng token ngay tại chỗ, bao gồm cả thông tin về dịch vụ được phép nhận token.',
      },
      {
        name: 'Phân quyền theo phạm vi',
        description:
          'Bạn cấp quyền riêng cho từng việc như đọc kỹ năng, tìm và gọi công cụ, quản lý máy chủ MCP hoặc đọc dữ liệu giám sát.',
      },
      {
        name: 'Tài khoản dịch vụ',
        description:
          'Tác vụ tự động có thể dùng OAuth Client Credentials để kết nối mà không cần trình duyệt hay quyền chủ tài khoản.',
      },
    ],
  },
  {
    title: 'Chính sách và phê duyệt',
    items: [
      {
        name: 'Quy tắc do bạn đặt',
        description:
          'Mặc định, công cụ tự chạy. Bạn có thể bật chế độ xét duyệt cho thao tác có rủi ro hoặc đặt quy tắc cho phép, từ chối hay yêu cầu phê duyệt theo kết nối hoặc công cụ.',
      },
      {
        name: 'Lượt gọi chờ duyệt',
        description:
          'Khi cần phê duyệt, cổng MCP tạm giữ lượt gọi và trả về liên kết để bạn quyết định một lần cho đúng yêu cầu đó. Bảng điều khiển cũng liệt kê các lượt gọi đang chờ và liên kết phê duyệt.',
      },
      {
        name: 'Kiểm tra tham số',
        description:
          'Cổng MCP kiểm tra tham số theo JSON Schema của công cụ và chặn dữ liệu không hợp lệ trước khi gửi đến máy chủ.',
      },
    ],
  },
  {
    title: 'Tác vụ, tệp và sự kiện',
    items: [
      {
        name: 'MCP Tasks',
        description:
          'Việc làm mới danh mục có thể chạy dưới dạng MCP Task có lưu trạng thái. Ứng dụng có thể định kỳ kiểm tra hoặc hủy tác vụ. Bạn cũng xem được danh sách này qua REST API.',
      },
      {
        name: 'Tệp tạm',
        description: 'Cổng MCP kiểm tra các tệp agent tải lên và chỉ lưu trong thời gian ngắn.',
      },
      {
        name: 'Webhook sự kiện',
        description: 'Cổng MCP gửi webhook có chữ ký khi xảy ra sự kiện, chẳng hạn khi có yêu cầu chờ bạn duyệt.',
      },
    ],
  },
  {
    title: 'MCP Apps',
    items: [
      {
        name: 'Tương tác ngay trong ứng dụng',
        description:
          'Trong ứng dụng hỗ trợ MCP Apps, giao diện chỉ đọc của cổng MCP mở ngay bên cạnh công cụ tương ứng và dùng cùng hệ thống thiết kế với trang này.',
      },
    ],
  },
  {
    title: 'Giám sát và kiểm tra',
    items: [
      {
        name: 'Nhật ký kiểm tra',
        description:
          'Cổng MCP ghi lại từng quyết định cùng kết quả và mặc định lưu trong 90 ngày. Bạn có thể chia sẻ bản chụp nhật ký và dữ liệu truy vết ở chế độ chỉ đọc với những người được chỉ định.',
      },
      {
        name: 'Nhật ký, truy vết và trạng thái',
        description:
          'Dùng công cụ MCP hoặc REST API để xem tổng quan, lỗi, lượt gọi, dữ liệu truy vết, trạng thái máy chủ và yêu cầu chờ duyệt.',
      },
      {
        name: 'Thống kê sử dụng',
        description: 'Xem số liệu trong tối đa 31 ngày kèm nguồn dữ liệu và xuất ra JSON hoặc CSV.',
      },
    ],
  },
  {
    title: 'Bảng điều khiển web',
    items: [
      {
        name: 'Quản lý trên trình duyệt',
        description:
          'Thêm và nhập kết nối, đăng nhập vào máy chủ, duyệt mã nhận dạng, ghim công cụ, chọn cách hiển thị, xem nhật ký, truy vết, kiểm tra trạng thái và dừng tất cả agent.',
      },
      {
        name: 'Đăng nhập bằng AgentKit',
        description: 'Dùng tài khoản AgentKit để mở bảng điều khiển ngay trên trình duyệt mà không cần cài đặt.',
      },
    ],
  },
  {
    title: 'Các mô-đun AgentKit',
    items: [
      {
        name: 'Phát triển với AK',
        description: 'Dùng các công cụ, prompt và tài nguyên của AK trong cùng phiên đăng nhập.',
      },
    ],
  },
];

export const INCOMING_FEATURES: readonly IncomingFeature[] = [
  {
    name: 'Đồng bộ cấu hình môi trường chạy',
    description: 'Giữ cho cấu hình chung của môi trường chạy agent nhất quán trên các máy của bạn.',
    issues: [231],
  },
  {
    name: 'MCP Apps từ máy chủ đã kết nối',
    description:
      'Mở giao diện tương tác của máy chủ đã kết nối. Cổng MCP giới hạn quyền cho từng tham chiếu và kiểm soát từng thao tác.',
    issues: [84],
  },
  {
    name: 'Tác vụ dự án',
    description:
      'Theo dõi tác vụ dự án trên công cụ MCP, bảng điều khiển và MCP Apps khi kết hợp nhiều môi trường chạy agent.',
    issues: [59],
  },
  {
    name: 'Khởi động đơn giản hơn',
    description: 'Kết nối máy chủ trong một bước với hướng dẫn dễ hiểu và cấu hình sẵn cho mọi mục.',
    issues: [213, 214, 212],
  },
];

export const USE_CASES: readonly UseCase[] = [
  {
    icon: 'book',
    audience: 'Người viết kỹ năng',
    title: 'Dùng chung kỹ năng cho mọi agent',
    description:
      'Quản lý thư viện kỹ năng ở một nơi, cập nhật hoặc khôi phục phiên bản khi cần. Mọi ứng dụng đã kết nối qua MCP đều đọc cùng một phiên bản đã xác minh.',
    snippet: 'skills_search · skills_read',
  },
  {
    icon: 'plug',
    audience: 'Người dùng agent',
    title: 'Kết nối mỗi máy chủ một lần',
    description:
      'Kết nối các máy chủ MCP từ xa với AgentKit. Claude Code, Claude Desktop và các ứng dụng khác có thể tìm công cụ trên các máy chủ đó qua một địa chỉ duy nhất.',
    snippet: 'mcp_search_tools → mcp_call_tool',
  },
  {
    icon: 'api',
    audience: 'Nhà phát triển có API riêng',
    title: 'Cho agent dùng API của bạn',
    description:
      'Nhập REST API từ OpenAPI (JSON hoặc YAML), Postman hoặc cURL. Agent gọi API như mọi công cụ MCP khác. Mô hình không nhận được khóa API.',
    snippet: 'nhập → xem lại → mcp_call_tool',
  },
  {
    icon: 'database',
    audience: 'Nhóm hỗ trợ và dữ liệu',
    title: 'Trả lời bằng dữ liệu thực tế',
    description:
      'Cấp cho agent hỗ trợ đúng một thao tác trả về trạng thái đơn hàng và thời điểm cập nhật, không cần tài khoản cơ sở dữ liệu hay công cụ truy vấn tự do.',
    snippet: 'mcp_call_tool → order_status(order_ref)',
  },
  {
    icon: 'terminal',
    audience: 'Người vận hành máy chủ',
    title: 'Kiểm tra dịch vụ đang lỗi',
    description:
      'Để agent kiểm tra dịch vụ có đang chạy không và đọc tệp cấu hình hoặc báo cáo nhỏ trong thư mục bạn đã cấp, rồi đề xuất khởi động lại và chờ bạn duyệt.',
    snippet: 'ssh_list_targets → ssh_run_action → ssh_get_job',
  },
  {
    icon: 'robot',
    audience: 'Swarm · Bản thử nghiệm',
    title: 'Từ issue đến pull request nháp',
    description:
      'Giao cho agent trên đám mây một issue GitHub và các bước kiểm thử cần chạy. Bạn có thể gập máy rồi quay lại xem pull request nháp và kết quả kiểm thử.',
    snippet: 'swarm_preview → swarm_start → swarm_result',
  },
  {
    icon: 'shield',
    audience: 'Nhóm phát triển dùng agent',
    title: 'Đặt quy tắc cho công cụ có rủi ro',
    description:
      'Mặc định, agent tự làm việc. Khi bạn bật xét duyệt cho tài khoản, kết nối hoặc công cụ, mỗi lượt gọi sẽ chờ bạn quyết định trên trang phê duyệt.',
    snippet: 'policy: approve → chờ bạn duyệt mới chạy',
  },
  {
    icon: 'lock',
    audience: 'Chủ tài khoản chú trọng bảo mật',
    title: 'Kiểm soát thay đổi trên máy chủ',
    description:
      'Khi máy chủ thay đổi định nghĩa của công cụ, tài nguyên hoặc prompt, agent chỉ thấy bản mới sau khi bạn duyệt mã nhận dạng của bản đó.',
    snippet: 'phát hiện thay đổi → ẩn với agent → duyệt mã nhận dạng',
  },
  {
    icon: 'chart',
    audience: 'Người vận hành',
    title: 'Biết chính xác agent đã làm gì',
    description:
      'Nhật ký lưu lại mọi quyết định. Bạn có thể tìm kiếm, lần theo từng yêu cầu, kiểm tra trạng thái máy chủ và xuất số liệu sử dụng ra JSON hoặc CSV.',
    snippet: 'observability_search_audit · observability_get_usage',
  },
  {
    icon: 'robot',
    audience: 'Tự động hóa',
    title: 'Chạy tác vụ an toàn mà không cần trình duyệt',
    description:
      'Tác vụ theo lịch và CI dùng OAuth Client Credentials để kết nối bằng tài khoản dịch vụ. Chúng không có quyền chủ tài khoản và vẫn tuân theo cùng chính sách và quy tắc ghi nhật ký.',
    snippet: 'grant_type=client_credentials',
  },
];

export const FAQ: readonly FaqItem[] = [
  {
    question: 'AgentKit MCP là gì?',
    answer:
      'AgentKit MCP là cổng kết nối mã nguồn mở. Qua một điểm kết nối từ xa của riêng bạn, agent có thể dùng các máy chủ MCP, API, kỹ năng và tệp. Cổng MCP quản lý đăng nhập, áp dụng chính sách, xử lý phê duyệt và ghi nhật ký.',
  },
  {
    question: '“MCP của bạn” có nghĩa là gì?',
    answer:
      'Mỗi tài khoản AgentKit có kết nối, thông tin xác thực, thư viện kỹ năng, quy tắc và lịch sử riêng. Ngoài công cụ và kỹ năng có sẵn, agent của bạn chỉ dùng được những gì bạn đã kết nối hoặc được chia sẻ. Bạn cũng có thể tự triển khai toàn bộ cổng MCP.',
  },
  {
    question: 'Ứng dụng MCP nào kết nối được?',
    answer:
      'Claude Desktop đã được kiểm chứng, kể cả bước đăng nhập. Claude Code đã được thử trong thẻ Code của ứng dụng Claude trên máy tính. Bước đăng nhập qua Claude Code CLI chưa được thử. Các ứng dụng hỗ trợ Streamable HTTP và MCP OAuth dự kiến cũng kết nối được nhưng chưa được kiểm chứng. Xem trạng thái từng ứng dụng trong bảng tương thích ở kho mã nguồn.',
  },
  {
    question: 'Tôi đăng nhập thế nào?',
    answer:
      'Bạn dùng tài khoản AgentKit. Ở yêu cầu đầu tiên, cổng MCP yêu cầu xác thực OAuth và ứng dụng mở trang đăng nhập AgentKit. Sau khi bạn đồng ý, ứng dụng nhận token giới hạn trong phạm vi quyền bạn đã cấp. Bạn không cần dán thông tin bí mật vào tệp cấu hình.',
  },
  {
    question: 'Điều gì xảy ra khi máy chủ thay đổi công cụ?',
    answer:
      'Agent chỉ thấy định nghĩa mới sau khi bạn duyệt mã nhận dạng (fingerprint) trong bảng điều khiển hoặc qua API quản lý, chẳng hạn bằng CLI ak. Ở chế độ Automatic, nếu thay đổi không làm hỏng lượt gọi nào, công cụ vẫn chạy với phiên bản bạn đã duyệt. Các công cụ, tài nguyên hoặc prompt thay đổi khác đều bị cách ly để chờ duyệt.',
  },
  {
    question: 'Agent có thể tự chạy công cụ nhạy cảm không?',
    answer:
      'Mặc định là có. Mọi lượt gọi đều được ghi lại. Nếu bạn bật xét duyệt cho tài khoản, kết nối hoặc công cụ, cổng MCP sẽ giữ lượt gọi và trả về approval_required. Bạn phải duyệt một lần cho lượt gọi đó trên trang tài khoản AgentKit nếu dùng dịch vụ do AgentKit vận hành, hoặc bằng ak mcp gateway approvals nếu tự triển khai. Bạn cũng có thể chặn hẳn một công cụ.',
  },
  {
    question: 'Thông tin xác thực máy chủ được lưu thế nào?',
    answer:
      'Cổng MCP dùng khóa riêng để mã hóa token OAuth, khóa API và header khi lưu. Cổng chỉ gửi yêu cầu đến địa chỉ HTTPS công khai và từ chối địa chỉ mạng riêng cũng như địa chỉ truy cập siêu dữ liệu đám mây.',
  },
  {
    question: 'Lịch sử hoạt động được giữ bao lâu?',
    answer:
      'Mặc định, nhật ký kiểm tra được giữ trong 90 ngày. Bạn có thể xem thống kê sử dụng trong tối đa 31 ngày và xuất ra JSON hoặc CSV.',
  },
  {
    question: 'Tôi có thể tự triển khai cổng MCP không?',
    answer:
      'Có. Mã nguồn dùng giấy phép Apache-2.0. Bạn có thể chạy cổng MCP trên Cloudflare Workers, bằng Node hoặc trong Docker với SQLite. Tệp README trong kho mã nguồn hướng dẫn từng bước.',
  },
  {
    question: 'APIs over MCP hoạt động thế nào?',
    answer:
      'Bạn nhập REST API từ OpenAPI (JSON hoặc YAML), Postman hoặc cURL. Agent tìm và gọi các endpoint qua vài công cụ MCP cố định. Cổng MCP mã hóa thông tin xác thực khi lưu và áp dụng cùng chính sách, quy trình phê duyệt và ghi nhật ký cho mọi lượt gọi. Bạn có thể bật từng chức năng riêng trong phần cài đặt.',
  },
  {
    question: 'Databases over MCP hoạt động thế nào?',
    answer:
      'Bạn chạy một trình chạy cơ sở dữ liệu nhỏ cạnh dữ liệu, cấp cho nó một địa chỉ HTTPS mà cổng MCP truy cập được, rồi thêm vào cổng MCP như một kết nối. Bạn duyệt từng thao tác đọc, sau đó agent gọi chúng như mọi công cụ MCP khác. Agent không nhận thông tin kết nối, không viết SQL và mỗi lượt đọc chỉ nằm trong tenant mà quyền truy cập chỉ định. Database kết nối trong console còn có thể cho agent thay đổi dữ liệu và chạy query tự viết, theo mức quyền bạn chọn.',
  },
  {
    question: 'Agent có chạy được lệnh bất kỳ qua SSH không?',
    answer:
      'Không. Bạn ghép một trình chạy riêng và chỉ cấp những thao tác, dịch vụ và thư mục cụ thể trong thời gian giới hạn; không có shell tùy ý. Khởi động lại, tải lên và tải xuống đều chờ bạn duyệt. Cổng MCP do AgentKit vận hành đã bật SSH over MCP, và ứng dụng chỉ truy cập được máy chủ sau khi bạn ghép trình chạy và cấp quyền. Ứng dụng đã kết nối từ trước cần đăng nhập lại và cho phép quyền SSH. Cổng tự triển khai bật bằng cách thêm ssh vào MODULES.',
  },
  {
    question: '“Trong kế hoạch” nghĩa là gì?',
    answer:
      'Đây là các tính năng đã có kế hoạch nhưng chưa sử dụng được. Bạn có thể theo dõi tiến độ qua liên kết đến từng issue đang mở trên GitHub.',
  },
];
