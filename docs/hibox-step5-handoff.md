# Bước 5: làm tiếp từ máy khác

File này chỉ để chuyển việc giữa hai máy. **Xoá nó trước khi gộp nhánh vào `kiro`.**

Viết ngày 2026-12-25 trên máy Windows. Nhánh: `tool-lists`, tách từ `kiro` tại `1fb75a5`
(bản `v0.21.1-hibox.2`).

## Đang ở đâu

Code của bước 5 đã viết xong và đã push, nhưng **phần Rust chưa build và chưa chạy test lần
nào**. Bản build đầu tiên bị dừng giữa chừng. Coi như code có thể còn lỗi biên dịch và test mới
có thể còn sai số.

Đã chạy và qua: `node --test tests/ui-key-models.test.cjs tests/ui-i18n.test.cjs` (18/18).

Chưa làm: build, test Rust, `cargo fmt`, `cargo clippy`, toàn bộ test giao diện, CI, gộp.

## Lấy code về

Trong thư mục repo FuseBox trên máy lap (chưa có thì
`git clone https://github.com/hiepnhoc/FuseBox.git && cd FuseBox && git switch kiro`):

```sh
git fetch origin
git worktree add ../FuseBox-tool-lists tool-lists   # AGENTS.md: làm trong worktree riêng
cd ../FuseBox-tool-lists
```

Cần Rust (bản ghi trong `rust-toolchain.toml`, rustup tự lấy), Node và `gh` đã đăng nhập.
Trên macOS và Linux chạy `cargo` thẳng; `scripts\cargo-win.cmd` chỉ dành cho Windows.

Nếu dùng Claude Code trên máy lap, mở nó trong thư mục đó và nói:

> Đọc `docs/hibox-step5-handoff.md` rồi làm tiếp bước 5 theo đúng thứ tự trong đó.

## Việc còn lại, theo thứ tự

1. Build và chạy test của phần vừa sửa. Sửa cho tới khi qua (tối đa 3 vòng, không bỏ hay làm
   yếu test):

   ```sh
   cargo test --locked -- server:: hibox mcp:: policy:: pricing
   ```

2. Kiểm tra kiểu và lint như CI:

   ```sh
   cargo fmt            # rồi commit nếu có đổi
   cargo clippy --locked --all-targets -- -D warnings
   ```

3. Test giao diện và script:

   ```sh
   node --test tests/*.test.cjs
   ```

4. Commit từng phần nhỏ, push, rồi chạy CI trên nhánh (Linux, Windows, macOS, khoảng 10 phút;
   job macOS hay phải chờ máy):

   ```sh
   git push
   gh workflow run ci.yml -R hiepnhoc/FuseBox --ref tool-lists
   gh run watch -R hiepnhoc/FuseBox
   ```

5. Khi CI qua trên Linux và Windows (macOS nếu có máy chạy), xoá file này rồi gộp:

   ```sh
   git rm docs/hibox-step5-handoff.md && git commit -m "Remove the step 5 handoff note"
   git push
   cd ../FuseBox            # thư mục repo chính, đang ở nhánh kiro
   git pull --ff-only
   git merge --no-ff tool-lists -m "Merge tool-lists: model info, limit headers, a key's own use, Add all"
   git push origin kiro
   git worktree remove ../FuseBox-tool-lists
   git branch -d tool-lists && git push origin --delete tool-lists
   ```

   Trên máy Windows còn một worktree của nhánh này ở
   `F:\PROJECT GIT\ACB\ACBS\GITHUB\FuseBox-tool-lists`. Sau khi gộp, gỡ nó ở máy đó:
   `git worktree remove ../FuseBox-tool-lists` rồi `git branch -D tool-lists`.

6. **Phát hành và đưa lên Fly cần chủ repo nói rõ từng lần.** Không tự làm. Bản kế tiếp sẽ là
   `v0.21.1-hibox.3`; Fly đang chạy `v0.21.1-hibox.2`.

## Đã thêm gì

| Việc | Ở đâu |
|---|---|
| `GET /v1/model/info`, `/model/info`, `/v1/v1/model/info`: danh sách model kiểu LiteLLM, có kích thước và giá | `src/server/hibox.rs` (`model_info`, `info_entry`), `Catalogue::rate_now` trong `src/usage/pricing.rs` |
| `GET /v1/models/{id}`: một model, hoặc 404 `model_not_found` | `src/server/hibox.rs` (`model`, `model_object`) |
| Nhận key qua header `x-litellm-api-key` | `header_key` trong `src/server.rs` |
| Header hạn mức trên mọi response của key có `limits` | `limit_headers`, `limit_pairs` trong `src/server/hibox.rs`; gọi từ `client_auth` trong `src/server.rs` |
| 429 hết hạn mức ở `/v1/messages` kèm header để Claude Code hiểu | `claude_rejected` trong `src/policy/limits.rs`; dùng ở `denied_response` (`src/server.rs`) và `denied_reply` (`src/proxy.rs`) |
| `GET /v1/hibox/usage` (và `?format=line`): key tự xem usage | `usage`, `usage_line` trong `src/server/hibox.rs`; `key_usage` trong `src/mcp/tools.rs`; `headline`, `windows_line` trong `src/policy/limits.rs` |
| Nút "Add all" / "Remove all" ở hai chỗ chọn model | `ui/app.js` (`pickAllKeyModels`, `pickAllAccountModels`), `ui/style.css`, `ui/i18n-zh.js` |
| Tài liệu | `docs/hibox-client-limits.md`, `docs/hibox-connect.md`, `docs/api.md` |

Test mới:

- `src/server/hibox_tools_tests.rs`: 7 test thuần cho tên và giá trị header, và giá model.
- `src/feature_hibox_limits_tests.rs`: `tools_find_the_models_and_a_key_reads_what_it_has_left`,
  chạy qua proxy thật với nhà cung cấp giả.
- `tests/ui-key-models.test.cjs`: 3 test cho hai nút mới.

## Chỗ dễ hỏng khi build lần đầu

Mấy điểm này viết mà chưa được trình biên dịch kiểm, nên xem trước nếu có lỗi:

- `src/server/hibox.rs` dùng `use super::*;` để lấy `Path`, `Query`, `Request`, `HeaderName`,
  `Extension`, `State`... từ `src/server.rs`. Thiếu tên nào thì thêm `use` cho tên đó.
- `rate_now` trong `src/usage/pricing.rs` mượn `rebuilt` rồi trả `&Rate` của `self`.
- `client_windows_known` trong `src/mcp/tools.rs` dùng `Option::is_none_or` trên `as_array()`.
- Kiểu trả về của `app.pool.route(id)` (dùng phần thứ hai làm tên model để tra giá).

Trong test chạy qua proxy, các con số sau là suy ra chứ chưa thấy chạy. Nếu lệch, kiểm lại hành
vi trước khi sửa số:

- Sau một `POST /v1/chat/completions` không stream, header đã tính luôn request đó
  (`used=1`, `x-ratelimit-remaining-requests: 1`). Nếu request chỉ được ghi sau khi header đã
  gắn thì sẽ là `used=0` và còn `2`.
- `POST /v1/messages` với model `gpt-6-astra` đi qua nhà cung cấp giả (chỉ nói Responses) phải
  trả 200.
- Giá của `gpt-6-astra` phải có trong bảng giá dựng sẵn dưới nhà cung cấp `openai`.
- Dòng `?format=line` bắt đầu bằng `paced · 2/2 requests 5h 100% resets `.

## Quyết định đã chốt, đừng làm lại

- Header chỉ nói về các dòng `limits` áp cho mọi model, không nói dòng có `models`. Không gửi gì
  khi chưa đọc xong usage (vài giây đầu sau khi khởi động).
- Dòng `usd` không có header chuẩn của OpenAI hay Anthropic, nên nằm trong `x-hibox-quota` và
  trong bộ `anthropic-ratelimit-unified-*`.
- Claude Code chỉ có hai tên hạn mức. Hạn mức từ một ngày trở xuống dùng `five_hour`, dài hơn
  dùng `seven_day`. Giờ làm mới luôn là giờ thật.
- Trên response thành công, trạng thái cao nhất là `allowed_warning`. Chỉ response 429 mới nói
  `rejected`.
- `/v1/usage/me` (hợp đồng của Codex) giữ nguyên. Đường mới là `/v1/hibox/usage`.

Đã kiểm chứng ngày 2026-12-25:

- Đọc thẳng chương trình Claude Code 2.1 cài trên máy Windows: nó đọc
  `anthropic-ratelimit-unified-{5h,7d}-utilization` (phần từ 0 tới 1), `-reset` (giây Unix),
  `-status` (`allowed`, `allowed_warning`, `rejected`). Chưa thử với Claude Code đang chạy.
- Đọc mã nguồn Cline: bỏ `/v1` ở cuối base URL, gọi `/v1/model/info` rồi `/model/info`, gửi
  `x-litellm-api-key` trước rồi mới `Authorization: Bearer`.
- Đọc mã nguồn Roo Code: nối `/v1/model/info` vào base URL (không bỏ `/v1`), chỉ gửi Bearer, bỏ
  model nào thiếu `model_name`, `model_info` hoặc `litellm_params.model`.

## Chưa có trong nhánh

- Ảnh trước/sau của nút "Add all" chỉ nằm trên máy Windows (`.screenshots/add-all-models.html`,
  không theo dõi bằng git). Đó là bản dựng tĩnh, chưa thử trên dashboard đang chạy.
- Chưa thử các header với Claude Code, Codex, Cline hay Roo thật.
- Bước 6 (plugin, skill, lệnh cài) và bước 7 (giao diện, tiếng Việt, sửa `limits` trên
  dashboard, băm key) chưa bắt đầu.
