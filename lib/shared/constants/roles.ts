export const ROLES = {
    ADMIN: "admin",
    MEMBER: "member",
} as const;

export const ADMIN_ACCESS_REQUIRED_MESSAGE =
    "ไม่มีสิทธิ์เข้าถึง: สำหรับผู้ดูแลระบบเท่านั้น";

export type UserRole = (typeof ROLES)[keyof typeof ROLES];
