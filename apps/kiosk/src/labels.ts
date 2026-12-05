// What the person at the gate reads. Short, plain Vietnamese; the code stays visible for the guard.
import type { DenyReason } from "@tmc/domain";

export const DENY_TEXT: Record<DenyReason, string> = {
  MALFORMED_QR: "Không đọc được mã QR",
  INVALID_SIGNATURE: "Mã QR không hợp lệ",
  QR_EXPIRED: "Mã QR đã hết hạn, mở lại ứng dụng để lấy mã mới",
  CREDENTIAL_NOT_FOUND: "Mã chưa được đăng ký trong hệ thống",
  QR_REPLAYED: "Mã này đã được dùng rồi",
  CREDENTIAL_REVOKED: "Mã đã bị thu hồi, liên hệ phòng Nhân sự",
  CREDENTIAL_SUSPENDED: "Mã đang bị tạm khóa",
  CREDENTIAL_EXPIRED: "Mã đã hết hiệu lực, cần cấp lại",
  EMPLOYEE_INACTIVE: "Nhân viên không trong trạng thái làm việc",
  ANTI_PASSBACK: "Lượt vào/ra không khớp lượt trước",
  UNKNOWN_GATE: "Cổng chưa được cấu hình",
  GATE_UNAVAILABLE: "Cổng tạm ngưng, vui lòng sang cổng khác",
  TURNSTILE_FAILURE: "Lỗi bộ điều khiển cổng",
};

export const MODE_TEXT: Record<string, string> = {
  ENTRY: "Lối vào",
  EXIT: "Lối ra",
  BIDIRECTIONAL: "Hai chiều",
};

export const DIRECTION_TEXT: Record<string, string> = { IN: "VÀO", OUT: "RA" };

export const ANOMALY_TEXT: Record<string, string> = {
  REVOKED_CREDENTIAL_SCAN: "Quét mã đã thu hồi",
  REPLAYED_QR: "Mã QR bị dùng lại",
  RAPID_SUCCESSIVE_SCAN: "Quét liên tiếp bất thường",
  UNFULFILLED_PASSAGE: "Mở cổng nhưng không có người qua",
  FORCED_OPEN: "Cổng bị mở cưỡng bức",
  OFFLINE_ACCEPTANCE: "Chấp nhận khi mất kết nối",
};

export const pad2 = (n: number) => String(n).padStart(2, "0");

/** HH:MM:SS in the browser's local time (the factory runs on UTC+7 like the kiosk). */
export function clockText(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}
