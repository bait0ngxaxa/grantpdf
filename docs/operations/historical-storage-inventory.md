# สำรวจไฟล์เก่าและจำลองโควตาแบบอ่านอย่างเดียว

เครื่องมือนี้รวบรวมหลักฐานว่าไฟล์เก่ารายการใดมีขนาดในฐานข้อมูลไม่ตรงกับไฟล์จริง ไฟล์ใดถูกอ้างร่วมกัน และยอดโควตาแต่ละบัญชีจะเป็นเท่าใดภายใต้นโยบายสองแบบ ผลใช้ประกอบการตัดสินใจของคนเท่านั้น **ไม่มีคำสั่งซ่อม และผลไม่ใช่การอนุมัติให้แก้ข้อมูล**

อ่านคู่กับ [คู่มือ diagnostics](data-integrity-diagnostics.md) และ [กติกาโควตา](storage-quota-and-user-purge-integrity.md)

## สิ่งที่รับประกัน

- ส่งเฉพาะ `SHOW GRANTS` กับ `SELECT` ไม่ล็อกแถว ไม่เปิด transaction ค้าง และหยุดทันทีถ้าบัญชีมีสิทธิ์อื่นนอกจาก USAGE หรือ SELECT
- อ่านเฉพาะข้อมูลกำกับไฟล์ (lstat และรายชื่อในโฟลเดอร์) ไม่เปิดเนื้อหา ไม่สร้าง ย้าย ลบ หรือแก้เวลาไฟล์
- ไม่เริ่มแอป worker, Redis, การแจ้งเตือน หรือ audit และไม่ทำงานเองตอน install, build, migrate หรือ reload
- พิมพ์รายงานทาง stdout ข้อความสถานะทาง stderr ไม่เขียนไฟล์เอง
- รายงานไม่มีชื่อคน อีเมล ชื่อเอกสาร path หรือข้อความผิดพลาดดิบ มีเฉพาะเลข ID และรหัส path แบบย่อ

## เตรียมก่อนรัน

| สิ่งที่ต้องมี | รายละเอียด |
|---|---|
| `DIAGNOSTICS_DATABASE_URL` | ตัวแปรเดิมของ diagnostics ไม่มีตัวแปรใหม่ และไม่ใช้ `DATABASE_URL` แทนให้ |
| สิทธิ์ MySQL | SELECT บน `User`, `UserFile`, `AttachmentFile`, `Project` บัญชี diagnostics เดิมใช้ได้เลย |
| Runtime | Node.js 24 กับ Prisma Client ที่ generate แล้วจากการติดตั้งปกติ |
| Storage | OS account ที่อ่าน `documents`, `attachments`, `reports` ได้ครบ ควรเป็น mount อ่านอย่างเดียว ค่าเริ่มต้นคือ `storage` ใต้โฟลเดอร์ปัจจุบัน หรือระบุ `--storage-root` เป็น absolute path |

ตรวจ mount ด้วย `readlink -f storage` และ `findmnt -T storage` ก่อน ห้ามสร้างโฟลเดอร์เปล่าเพื่อให้ตรวจผ่าน ควรรันช่วงที่มีผู้ใช้น้อย

## คำสั่ง

```bash
cd /opt/grant_online
set +x
umask 077
read -rs -p 'Diagnostics URL: ' DIAGNOSTICS_DATABASE_URL
echo
export DIAGNOSTICS_DATABASE_URL

REPORT="$HOME/grantpdf-storage-inventory-$(date +%Y%m%d-%H%M%S).json"

npm run --silent diagnostics:storage-inventory -- \
  --batch-size=100 \
  --sample-limit=500 \
  --include-records \
  --format=json \
  > "$REPORT"
EXIT_CODE=$?

unset DIAGNOSTICS_DATABASE_URL
echo "Exit code: $EXIT_CODE"
echo "Report: $REPORT"
```

ต้องใช้ `--silent` ไม่เช่นนั้นหัวข้อของ npm จะปนใน JSON

| ตัวเลือก | ค่า | ความหมาย |
|---|---|---|
| `--format` | text, json (text) | รูปแบบรายงาน |
| `--batch-size` | 1–1000 (100) | จำนวนแถวต่อคำสั่ง |
| `--concurrency` | 1–8 (2) | จำนวนไฟล์ที่ตรวจพร้อมกัน |
| `--sample-limit` | 0–1000 (100) | จำนวนรายการสูงสุดต่อรายการที่แสดง ไม่มีผลต่อยอดรวม |
| `--storage-root` | absolute path | ตำแหน่ง storage |
| `--user-id`, `--project-id` | เลข ID | จำกัดเฉพาะสิ่งที่แสดง |
| `--include-records` | ไม่มีค่า | แสดงรายละเอียดรายไฟล์ใน `recordAssessments` |
| `--include-consistent` | ไม่มีค่า | แสดงบัญชีและไฟล์ที่ปกติด้วย |

ตัวเลือกที่ไม่รู้จัก ซ้ำ หรือสื่อถึงการแก้ข้อมูล เช่น `--apply` ถูกปฏิเสธด้วย exit 2

### Exit code

| ค่า | ความหมาย |
|---|---|
| 0 | ตรวจครบ ไม่มีเรื่องต้องตัดสินใจ |
| 1 | ตรวจครบ มีสิ่งที่ต้องตรวจต่อหรือต้องตัดสินใจ |
| 2 | ตรวจไม่ครบ ตั้งค่าผิด เชื่อมต่อไม่ได้ หรือถูกหยุดกลางทาง มีลำดับเหนือ 1 เสมอ |

## ยอดสามแบบที่ห้ามใช้แทนกัน

| ยอด | ที่มา |
|---|---|
| recorded | `User.storage_used_bytes` ยอดที่ระบบใช้ตัดสินว่าอัปโหลดได้หรือไม่ |
| logical | ผลรวมขนาดใน metadata ของไฟล์หลักและไฟล์แนบที่ active หรือ deleting นับทุกรายการแม้ใช้ path เดียวกัน |
| physical | ขนาดไฟล์จริง นับ path ละครั้ง ถ้ามี hard link พื้นที่ดิสก์จริงอาจน้อยกว่านี้ |

`recordedMinusLogicalBytes` เป็นลบเมื่อยอดที่บันทึกน้อยกว่า metadata **ไม่ใช่จำนวนที่ต้องแก้**

## หลักฐานว่าเคยจองโควตา

ระบบไม่เก็บบัญชีการจองรายไฟล์ เครื่องมือจึงใช้ได้เพียงหลักฐานทางอ้อมจากประวัติโค้ด

- ทุกรุ่นที่บันทึกขนาดไฟล์หลัก (ตั้งแต่ `77b1ca3` สำหรับการอัปโหลดและรายงาน) จองยอดในขั้นตอนเดียวกัน
- เอกสารที่ระบบสร้างและไฟล์แนบเริ่มถูกจองใน `49d1f02` ซึ่งบันทึกขนาดของเอกสารหลักด้วย ก่อนหน้านั้นไฟล์แนบมีขนาดจริงแต่เอกสารหลักเป็นศูนย์
- ก่อน `2e76ff7` ไฟล์แนบชี้ path เดียวกับไฟล์ที่อัปโหลดไว้ ไม่ได้คัดลอก จึงเป็นที่มาของ path ร่วม

| `reservationEvidence` | ความหมาย |
|---|---|
| SUPPORTED_BY_METADATA | ขนาดไม่เป็นศูนย์และตรงกับไฟล์จริง หรือยังไม่พบข้อขัดแย้ง สำหรับไฟล์แนบ เอกสารหลักต้องมีขนาดด้วย |
| UNKNOWN | ขนาดเป็นศูนย์ หรือเป็นไฟล์แนบของเอกสารที่ขนาดเป็นศูนย์ พิสูจน์ไม่ได้ว่าเคยจองหรือไม่ |
| CONFLICTING | ขนาดบันทึกไม่ตรงกับไฟล์จริง |
| NOT_APPLICABLE | ลบแล้ว หรือเป็นไฟล์ว่างที่ยืนยันแล้ว |

วันที่สร้างไฟล์หรือวันที่ migration ไม่ถูกใช้ตัดสิน เพราะไม่รู้แน่ชัดว่าโค้ดแต่ละรุ่นขึ้น production เมื่อใด

ระดับบัญชีดู `historicalReservationEvidence.status`

- `BALANCE_MATCHES_SUPPORTED_RECORDS_ONLY` ยอดบันทึกเท่ากับไฟล์ที่มีหลักฐานพอดี ชี้ว่าไฟล์เก่าไม่น่าเคยถูกจอง
- `BALANCE_MATCHES_ALL_METADATA` ยอดบันทึกรวมไฟล์แนบเก่าด้วย ชี้ว่าอาจเคยถูกจอง
- `BALANCE_UNEXPLAINED` อธิบายไม่ได้ด้วยสองแบบข้างต้น
- `INCOMPLETE` หลักฐานไม่พอ และ `NOT_REQUIRED` ไม่มีไฟล์ที่น่าสงสัย

ยอดรวมที่ตรงกันไม่พิสูจน์รายไฟล์ `individuallyProven` จึงเป็น false เสมอ

## นโยบายจำลอง

ทั้งสองแบบคำนวณว่ายอดควรเป็นเท่าใด ไม่ใช่ควรบวกเพิ่มเท่าใด จึงไม่คิดซ้ำส่วนที่จองไว้แล้ว คิดยอดกับผู้อัปโหลดเสมอ ไม่ย้ายไปเจ้าของโครงการ

### Policy A คิดยอดไฟล์เก่า

- ไฟล์ active ที่ยืนยันแล้วคิดตามขนาดจริง ไฟล์ deleting ยังคิดตามขนาดที่บันทึกจนกว่าจะลบเสร็จ
- เมื่อมี path ร่วม จะไม่เลือกคำตอบให้ `proposedUsageBytes` เป็น null และแสดงสองทางเลือกใน `sharedOutcomes`

| ทางเลือก | สมมติฐาน | ระบบปัจจุบันรองรับ |
|---|---|---|
| A1_SHARED_ONCE | ใช้ไฟล์ร่วมต่อ คิดครั้งเดียวกับผู้อัปโหลดรายเดียว ถ้ามีหลายบัญชีจะเป็น null | ไม่ เพราะตอนลบระบบคืนยอดของทุกรายการ |
| A2_INDEPENDENT_COPIES | แยกสำเนาให้ทุกรายการที่ยังใช้อยู่ แล้วคิดแต่ละสำเนา | ใช่ แต่ต้องมีพื้นที่ดิสก์เพิ่ม |

### Policy B ยกเว้นไฟล์เก่า

- คิดเฉพาะรายการที่มีหลักฐานการจอง ไฟล์ `UNKNOWN` อยู่ใน `proposedExemptBytes`
- ถ้ายอดบันทึกไม่เท่ากับส่วนที่มีหลักฐาน ผลเป็น UNRESOLVED เพราะส่วนต่างอาจเป็นการจองจริงของไฟล์เก่า
- **ความเสี่ยงสำคัญ** การลบไฟล์คืนยอดตาม `file_size` รวมไฟล์แนบ ถ้าแก้ขนาดของไฟล์ที่ได้รับยกเว้นให้ถูกต้อง การลบภายหลังจะคืนยอดที่ไม่เคยจอง ดูจำนวนที่เสี่ยงใน `unreservedReleaseRiskBytes`
- ระบบปัจจุบันจึงยังใช้ Policy B ร่วมกับการแก้ขนาดไม่ได้ ต้องมีช่องเก็บยอดที่จองจริงรายไฟล์ เช่น `reservedBytes` ก่อน

### อ่านสถานะผลลัพธ์

| `status` | ความหมาย |
|---|---|
| COMPLETE | หลักฐานครบ ยอดตรง ไม่ต้องใช้สมมติฐาน |
| ASSUMPTION_DEPENDENT | มีตัวเลข แต่ถูกต้องเมื่อ `assumptions` เป็นจริงทุกข้อ |
| UNRESOLVED | สรุปไม่ได้ ตัวเลขเป็น null ดู `reasons` |

- null แปลว่าไม่ทราบ ไม่ใช่ศูนย์
- `knownSubtotalBytes` คือส่วนที่คำนวณได้เท่านั้น ไม่ใช่ค่าต่ำสุดหรือสูงสุด
- ยอดรวมทั้งระบบเป็น null ถ้ามีบัญชีที่สรุปไม่ได้แม้บัญชีเดียว
- `overLimit` เป็น true เมื่อเกิน 1 GiB เท่ากับ 1 GiB พอดียังไม่เกิน พื้นที่คงเหลือติดลบแสดงตามจริง
- `potentialOverLimit` เป็น true เมื่อมีอย่างน้อยหนึ่งทางเลือกที่เกิน และเป็น null เมื่อยังสรุปไม่ได้

บัญชีที่เกินโควตาไม่ได้เสียไฟล์เดิม แต่จะอัปโหลดหรือสร้างเอกสารเพิ่มไม่ได้หากนำยอดนั้นไปใช้จริง

### สมมติฐานและเหตุที่สรุปไม่ได้

| รหัสใน `assumptions` | ความหมาย |
|---|---|
| VERIFIED_PHYSICAL_SIZE_IS_CHARGED | คิดไฟล์เก่าตามขนาดจริง |
| EARLIER_RESERVATION_IS_UNPROVEN | ยังพิสูจน์ไม่ได้ว่ายอดปัจจุบันรวมไฟล์เก่าแล้วหรือไม่ |
| RECORDED_DIFFERENCE_IS_UNEXPLAINED | ยอดบันทึกต่างจาก metadata และผลจำลองใช้ยอดใหม่แทนทั้งหมด |
| PENDING_DELETION_REMAINS_CHARGED | ไฟล์ที่กำลังลบยังถูกคิดอยู่ |
| SHARED_BYTES_CHARGED_ONCE_TO_THE_ONLY_UPLOADER | A1 คิดไฟล์ร่วมครั้งเดียว |
| EVERY_LIVE_REFERENCE_GETS_ITS_OWN_COPY, EVERY_ACCOUNT_KEEPS_ITS_REFERENCE | A2 แยกสำเนาให้ทุกรายการ และทุกบัญชีมีสิทธิ์ใช้ต่อ |
| HISTORICAL_FILES_WERE_NEVER_RESERVED | Policy B ถือว่าไฟล์เก่าไม่เคยถูกจอง |
| SHARED_RESERVATIONS_ARE_KEPT_PER_REFERENCE | Policy B คงยอดจองเดิมของแต่ละรายการ |

| รหัสใน `reasons` ของนโยบาย | สิ่งที่ต้องทำ |
|---|---|
| INSPECTION_INCOMPLETE, EVIDENCE_CHANGED | แก้เหตุที่ตรวจไม่ครบหรือรันใหม่ |
| UNRESOLVED_RECORDS | ตรวจไฟล์ที่หาย อ่านไม่ได้ หรือขนาดไม่ตรงก่อน |
| SHARED_WITH_PENDING_DELETION | รอหรือตรวจงานลบของไฟล์ร่วมก่อน |
| SHARED_PATH_POLICY_DECISION_REQUIRED | เลือกระหว่าง A1 กับ A2 |
| CROSS_ACCOUNT_ALLOCATION_UNDECIDED | ตัดสินว่าบัญชีใดรับผิดชอบไฟล์ร่วม |
| HISTORICAL_RESERVATION_CANNOT_BE_SEPARATED | หาหลักฐานว่าส่วนต่างเป็นการจองของไฟล์เก่าหรือไม่ |

## โครงสร้าง JSON

| ส่วน | เนื้อหา |
|---|---|
| `coverage` | ตรวจครบหรือไม่ เหตุที่ไม่ครบ สถานะแต่ละโฟลเดอร์ และจำนวนข้อมูลที่เปลี่ยนระหว่างตรวจ |
| `summary` | ยอดรวมและจำนวนบัญชี พร้อม `omitted` ที่บอกจำนวนรายการที่ไม่ได้แสดง |
| `storageInventory` | จำนวนไฟล์แยกตามสถานะ เหตุ และหลักฐานการจอง |
| `policyComparison` | ผลรวมของ Policy A, A1, A2 และ B |
| `manualDecisions` | เรื่องที่คนต้องตัดสินใจ พร้อมจำนวนที่เกี่ยวข้อง |
| `accountAssessments` | รายละเอียดรายบัญชี เรียงตาม ID |
| `sharedReferenceGroups`, `hardLinkGroups` | กลุ่มที่ใช้ path เดียวกัน และ path ต่างกันที่เป็นไฟล์เดียวกันบนดิสก์ |
| `orphanInvestigation`, `orphanCandidates` | ไฟล์ที่ไม่พบรายการอ้างอิง |
| `recordAssessments` | รายละเอียดรายไฟล์ เมื่อใช้ `--include-records` |

จำนวนไบต์เป็นสตริงเพื่อไม่ให้เสียความแม่นยำ `pathId` และ `opaqueId` คือ SHA-256 ของ path 24 หลักแรก ตรงกับ `opaqueId` ใน D07 ใช้เทียบข้ามรายงานได้

เมื่อเทียบสองรายงาน ให้ใช้ตัวเลือกและ storage เดียวกัน ตรวจว่า `coverage.status` เป็น COMPLETE ทั้งคู่ แล้วเทียบตาม `userId`, `referenceId` และ `opaqueId`

## รหัสเหตุ

หนึ่งไฟล์มีได้หลายเหตุ `classification` แสดงเหตุที่สำคัญที่สุด ส่วน `reasons` แสดงทั้งหมด

| รหัส | ความหมาย |
|---|---|
| CONSISTENT_METADATA | ขนาดตรงกัน |
| LEGACY_ZERO_WITH_PHYSICAL_BYTES | ไฟล์หลักบันทึกเป็นศูนย์แต่ไฟล์จริงมีข้อมูล รูปแบบตรงกับข้อมูลเก่า แต่ไม่ได้พิสูจน์ที่มา |
| VERIFIED_EMPTY_FILE | ไฟล์จริงว่างเปล่า |
| ZERO_SIZE_WITH_ATTACHMENTS | ไฟล์หลักเป็นศูนย์และมีไฟล์แนบ |
| NONZERO_SIZE_MISMATCH, ATTACHMENT_ZERO_SIZE_MISMATCH | ขนาดไม่ตรงโดยไม่ใช่รูปแบบข้อมูลเก่า |
| SHARED_REFERENCE | มีรายการอื่นใช้ path เดียวกัน รวมรายการที่ลบแล้ว |
| CROSS_ACCOUNT_REFERENCE, CROSS_PROJECT_REFERENCE | ใช้ร่วมข้ามบัญชีหรือข้ามโครงการ |
| HARD_LINK_AMBIGUITY | ไฟล์มีหลายชื่อบนดิสก์ |
| MISSING_ACTIVE_FILE | ไม่พบไฟล์ และยืนยันโฟลเดอร์แล้ว |
| DELETING_FILE_MISSING | ไม่พบไฟล์ที่กำลังลบ มักเหลือเพียงขั้นตอนปิดงาน ไม่ใช่ความเสียหาย |
| DELETING_FILE_SIZE_MISMATCH, ZERO_SIZE_PENDING_DELETION | งานลบที่ยอดคืนไม่น่าเชื่อถือ |
| PENDING_DELETION, PENDING_ADMITTED, PENDING_RETRY, PENDING_RETENTION | งานลบที่ยังไม่เสร็จและขั้นที่ค้างอยู่ |
| MANUAL_REVIEW_REQUIRED, UNVERIFIED_DELETION | งานลบที่ติด REVIEW หรือไม่มีหลักฐานรับงาน |
| UNREADABLE_FILE, UNSAFE_FILESYSTEM_OBJECT, INVALID_STORAGE_PATH | อ่านไม่ได้ เป็น symlink หรือโฟลเดอร์ หรือ path ไม่ปลอดภัย |
| MISSING_PARENT, MISSING_OWNER, UNKNOWN_STATE, INVALID_METADATA_SIZE | ความสัมพันธ์หรือค่าในฐานข้อมูลผิดปกติ |
| EVIDENCE_CHANGED | ข้อมูลเปลี่ยนระหว่างตรวจ ให้รันใหม่ |
| INCOMPLETE_EVIDENCE | หลักฐานไม่พอ ห้ามสรุป |
| HISTORICAL_DELETED_REFERENCE, DELETED_FILE_RETAINED | รายการที่ลบแล้ว และไฟล์ยังอยู่บนดิสก์ |

`reasons` ระดับบัญชีรวมรหัสเดิมของ D09 ด้วย เช่น `SHARED_PATH` และ `RECORDED_BELOW_LOGICAL`

### ความพร้อม (`readiness`)

แยกเป็นการแก้ขนาด (`metadata`) นโยบายโควตา (`quota`) การแยกไฟล์ร่วม (`separation`) และประวัติการจอง (`reservation`) ไฟล์หนึ่งอาจพร้อมให้พิจารณาแก้ขนาด (`METADATA_REVIEW_CANDIDATE`) แต่ยังติดเรื่องโควตา ไม่มีค่าใดหมายความว่าซ่อมได้ทันที

`overall` แสดงข้อที่ติดหนักที่สุดตามลำดับนี้

1. `STORAGE_EVIDENCE_INCOMPLETE` หลักฐานไม่ครบ
2. `MANUAL_INVESTIGATION_REQUIRED` ข้อมูลขัดแย้ง ต้องสืบค้น
3. `PENDING_DELETION_BLOCKED` ติดงานลบ
4. `CROSS_OWNER_REVIEW_REQUIRED` ใช้ไฟล์ร่วมข้ามบัญชี
5. `SHARED_PATH_REVIEW_REQUIRED` ใช้ไฟล์ร่วม
6. `HISTORICAL_RESERVATION_UNKNOWN` ไม่รู้ว่าเคยจองหรือไม่
7. `QUOTA_POLICY_DECISION_REQUIRED` รอเลือกนโยบาย
8. `METADATA_REVIEW_CANDIDATE` พิจารณาแก้ขนาดได้
9. `NO_ACTION_REQUIRED` ไม่มีเรื่องต้องทำ

## วิธีตรวจแต่ละกรณี

**บัญชีเดียว** ใช้ `--user-id=ID --include-records` ดู `policyA`, `policyB` แล้วตามไฟล์จาก `referenceId` ตัวกรองจำกัดเฉพาะการแสดงผล ระบบยังอ่านรายการอ้างอิงทั้งหมด จึงพบไฟล์ที่ใช้ร่วมกับบัญชีอื่น ดู `referencesOutsideFilter` ถ้าไม่พบ ID จะได้ exit 2

**โครงการเดียว** ใช้ `--project-id=ID --include-records` ส่วน `accountAssessments` ยังเป็นยอดทั้งบัญชีของผู้อัปโหลด ไม่ใช่เฉพาะโครงการ

**ไฟล์ไร้รายการ** รันโดยไม่ใช้ตัวกรอง ไฟล์ที่เปลี่ยนภายใน 24 ชั่วโมงนับแยกใน `recentUnreferencedCount` ไม่ตรวจ `tmp` ไฟล์ที่ปรากฏ **ไม่ได้พิสูจน์ว่าไม่ใช้แล้ว** ให้เทียบ backup และประวัติก่อนเสมอ

**ตรวจไม่ครบ** ดู `coverage.incompleteReasons`

| เหตุ | สิ่งที่ต้องตรวจ |
|---|---|
| `directory.*`, `traversal.*` | mount สิทธิ์อ่าน symlink หรือไฟล์ที่อ่านไม่ได้ในโฟลเดอร์นั้น |
| `unresolvedReferences` | มี path ผิดรูปแบบในฐานข้อมูล จึงยืนยันไม่ได้ว่าไฟล์ใดไม่ถูกใช้ร่วม |
| `accounts`, `primaryReferences`, `attachmentReferences`, `revalidation` | การอ่านฐานข้อมูลล้มเหลวหรือเกิน 15 วินาทีต่อคำสั่ง ลองลด batch |
| `capacity` | เกิน 250,000 รายการ ต้องปรับเครื่องมือก่อน |
| `interrupted`, `disconnectFailed` | รันใหม่ |
| `filterMatchedNothing` | ไม่พบ ID ที่ระบุ |

เมื่ออ่านรายการอ้างอิงไม่ครบ ทุกบัญชีจะเป็น UNRESOLVED แม้ตรวจไปแล้วบางส่วน

## ข้อจำกัดระหว่างระบบทำงาน

- ฐานข้อมูลกับดิสก์ไม่ใช่ภาพ ณ เวลาเดียวกัน เครื่องมืออ่านสองรอบแล้วเทียบ รายการที่ต่างกันเป็น `EVIDENCE_CHANGED` และไม่ถูกใช้สรุป
- การเปลี่ยนที่กลับมาเหมือนเดิมก่อนรอบสองจะตรวจไม่พบ
- เก็บข้อมูลทุกรายการในหน่วยความจำ ที่เพดาน 250,000 รายการใช้ราว 0.5 GB
- ไม่อ่านเนื้อหา จึงไม่รู้ว่าสองไฟล์มีเนื้อหาซ้ำกันหรือไฟล์เสียหาย

## การเก็บรายงาน

รายงานมี ID ผู้ใช้ โครงการ และไฟล์ ให้เก็บนอก storage และ Git ด้วยสิทธิ์ `umask 077` ส่งผ่านช่องทางจำกัดสิทธิ์ และลบเมื่อหมดความจำเป็น

## ทำไมผลนี้จึงอนุมัติ backfill ไม่ได้

ผลเป็นภาพ ณ ช่วงเวลาหนึ่งที่อาจเปลี่ยนไปแล้ว ตัวเลขขึ้นกับนโยบายที่ยังไม่ได้เลือก และไม่มีหลักฐานการจองรายไฟล์ PR ซ่อมในอนาคตต้องมีอย่างน้อย

1. การตัดสินใจเรื่องคิดหรือยกเว้นไฟล์เก่า การจัดการไฟล์ร่วม และบัญชีที่จะเกินโควตา
2. แบบเก็บยอดที่จองจริงรายไฟล์ก่อนแก้ขนาด หากเลือก Policy B หรือ A1
3. backup ฐานข้อมูลและ storage ที่ทดสอบกู้คืนแล้ว
4. รายการแก้ที่คนอนุมัติรายบัญชี พร้อมค่าก่อนและหลัง
5. การล็อกบัญชีและตรวจค่าเดิมซ้ำใน transaction ยกเลิกทันทีเมื่อค่าไม่ตรงกับที่อนุมัติ
6. audit วิธีย้อนกลับ และรายงานนี้ก่อนกับหลังแก้เพื่อเทียบ
