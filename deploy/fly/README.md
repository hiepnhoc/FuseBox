# Chạy Fusebox (HiBox) trên Fly.io

Một máy Fly.io nhỏ chạy Fusebox 24/7 ở Singapore, có HTTPS sẵn tại
`https://<tên-app>.fly.dev`. Máy bàn và laptop cùng trỏ Codex / Claude Code về
địa chỉ đó, không cần chạy Fusebox local nữa. Token đăng nhập, `config.yaml` và
database usage nằm trên một volume nên redeploy không mất.

| File | Việc |
| --- | --- |
| `deploy.sh` | Tạo app, volume, sinh key, deploy. Chạy lại là update. |
| `Dockerfile` | Lấy binary từ release của `hiepnhoc/FuseBox`, kiểm SHA256. |
| `entrypoint.sh` | Lần boot đầu ghi `config.yaml` từ secrets; các lần sau giữ nguyên. |
| `fly.toml` | Một máy `shared-cpu-1x` 256MB với 512MB swap, volume `/data`, health check `/healthz`. |

## Chi phí

Fly.io Free plan cho 5 USD usage mỗi tháng khi account có thẻ. Cấu hình này
dùng khoảng 3 đến 3,5 USD (máy 256MB ở Singapore, volume 2GB, băng thông), nên
hóa đơn là 0. Nếu một tháng vượt 5 USD thì Fly tính cả tháng đó từ đồng đầu.
Xem mức dùng ở Fly dashboard, mục Billing.

## Dựng lần đầu

1. Tạo account tại https://fly.io và thêm thẻ (bước này tự làm).
2. Cài flyctl rồi đăng nhập:

   ```powershell
   winget install Fly-io.flyctl
   ```

   ```sh
   brew install flyctl
   ```

   ```sh
   fly auth login
   ```

3. Deploy. Tên app phải duy nhất trên Fly.io, nó thành địa chỉ của proxy:

   ```sh
   bash deploy/fly/deploy.sh hibox-ten-cua-ban
   ```

   Trên Windows chạy lệnh này trong Git Bash. Region mặc định là `sin`; đổi
   bằng tham số thứ hai, ví dụ `bash deploy/fly/deploy.sh hibox-abc nrt`.

Script sinh một **management key** cho dashboard và một **client key** cho mỗi
máy (`desktop`, `laptop`; đổi bằng `FUSEBOX_CLIENTS="desktop laptop mac"`), lưu
vào `deploy/fly/.keys-<app>.txt`. File này bị git bỏ qua, giữ riêng.

## Sau khi deploy

1. Mở `https://<app>.fly.dev`, nhập management key, bấm **Connect account**.
   Duyệt trong trình duyệt xong, trang sẽ nhảy về một URL `localhost` không tải
   được: copy URL đó dán lại vào dashboard. Chỉ cần đăng nhập một lần cho cả
   hai máy.

2. Trên mỗi máy, `~/.codex/config.toml`:

   ```toml
   model = "gpt-6-astra"
   model_provider = "fusebox"

   [model_providers.fusebox]
   name = "Fusebox"
   base_url = "https://<app>.fly.dev/v1"
   wire_api = "responses"
   env_key = "FUSEBOX_KEY"
   ```

   và đặt `FUSEBOX_KEY` bằng client key của máy đó:

   ```powershell
   setx FUSEBOX_KEY <key>
   ```

   ```sh
   echo 'export FUSEBOX_KEY=<key>' >> ~/.zshrc
   ```

   Claude Code: `ANTHROPIC_BASE_URL=https://<app>.fly.dev` và
   `ANTHROPIC_AUTH_TOKEN=<client key>`.

3. Trang Requests của dashboard phải hiện IP thật của máy bạn. `deploy.sh` đã
   đưa địa chỉ công khai của app vào `trusted-proxies` cho việc này; nếu sau
   này cấp IP mới cho app (`fly ips allocate-...`) thì thêm IP đó vào
   `trusted-proxies` trong Config, không thì mọi request sẽ hiện chung một
   địa chỉ của Fly.

4. Không cần Fusebox local nữa thì gỡ service trên từng máy:
   `install.ps1 -Uninstall` hoặc `bash install/install.sh --uninstall`.

## Vận hành

```sh
fly logs -a <app>            # log
fly status -a <app>          # máy đang chạy không
fly ssh console -a <app>     # vào máy; dữ liệu ở /data
```

**Update:** chạy lại `deploy.sh`. Nó build lại image với release mới nhất của
fork; ghim một bản cụ thể bằng `FUSEBOX_VERSION=v0.14.0-hibox.1`.

**Đổi hoặc thêm key:** làm trong dashboard (Config, Clients). Secrets trên Fly
chỉ dùng cho lần boot đầu; `config.yaml` trên volume mới là nguồn thật.

**Sao lưu:** `fly ssh sftp get /data/config.yaml -a <app>`, tương tự với các
file trong `/data/auths`.

**Xóa hẳn:** `fly apps destroy <app>` xóa cả máy lẫn volume, mất token.

## Lưu ý

- **IP datacenter.** ChatGPT và Claude sẽ thấy request đi từ IP của Fly thay vì
  IP nhà. Nếu đăng nhập bị chặn, đặt `proxy-url` trong Config để đi qua một
  proxy khác, hoặc quay về chạy local.
- **Chỉ một máy.** Volume gắn với một máy; đừng `fly scale count 2`.
- **Free plan không có IPv4 riêng.** IPv4 shared mà script cấp là đủ cho HTTPS.
- Muốn tiết kiệm hơn nữa, đổi `auto_stop_machines = "stop"` trong `fly.toml`:
  máy tắt khi không có request và request đầu tiên chậm thêm 1 đến 2 giây.
