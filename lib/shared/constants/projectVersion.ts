/** Largest value MySQL INT columns such as ids and Project.version can hold. */
export const MAX_DATABASE_INT = 2_147_483_647;

/** Error code sent with HTTP 409 when the submitted project version is stale. */
export const PROJECT_VERSION_CONFLICT_CODE = "PROJECT_VERSION_CONFLICT";

export const PROJECT_VERSION_CONFLICT_MESSAGE =
    "ข้อมูลโครงการมีการเปลี่ยนแปลงโดยผู้ใช้อื่น กรุณาโหลดข้อมูลล่าสุดก่อนบันทึกอีกครั้ง";

/** Shown to pages opened before versions existed, which cannot send one. */
export const PROJECT_VERSION_REQUIRED_MESSAGE =
    "ไม่พบเวอร์ชันข้อมูลโครงการที่ถูกต้อง กรุณารีเฟรชหน้าแล้วลองใหม่อีกครั้ง";
