# แผนตรวจทานพื้นที่เก็บไฟล์ย้อนหลังแบบอ่านอย่างเดียว (PR7)

> **PR8A** ดู [คู่มือยกเลิกโควตา](storage-quota-retirement.md) ยอดบัญชีเดิมหยุดเปลี่ยนแล้ว ข้อมูลโควตา การจำแนกและการจำลองนโยบายด้านล่างมีไว้เทียบประวัติเท่านั้น ห้ามใช้ผลหรือ manifest นี้สั่งซ่อม

ใช้หลังทบทวนโค้ด รวม PR และติดตั้งรุ่นนี้แล้วเท่านั้น นโยบาย `A2_INDEPENDENT_COPIES` ยังรออนุมัติทางธุรกิจ
[รายงาน inventory](historical-storage-inventory.md) เดิมอาจเก่า ตัดตัวอย่าง และไม่มี checksum เนื้อหาครบสำหรับงานนี้
ทุกครั้งที่เรียกเครื่องมือจะอ่านหลักฐานใหม่ ไม่มีคำสั่งดำเนินการซ่อม

## ก่อนรัน

- ใช้ Node.js 24.22.1 และ npm 11 จาก root ของโครงการ ตั้ง `DIAGNOSTICS_DATABASE_URL` ผ่านระบบจัดการความลับเท่านั้น ไม่ใช้ `DATABASE_URL` แทน
- บัญชี MySQL แยกมีเพียง USAGE และ SELECT บน User, UserFile, AttachmentFile และ Project ไม่มี GRANT OPTION เครื่องมือตรวจ SHOW GRANTS ก่อนอ่าน SELECT ไม่ล็อกแถว
- ให้สิทธิ์ระบบปฏิบัติการเฉพาะอ่านไฟล์และเปิดไดเรกทอรี ตรวจว่า mount ถูกต้อง ไม่มี symlink ตั้งแต่ต้นทาง ใช้พื้นที่เก็บที่ผู้ไม่เกี่ยวข้องเปลี่ยนโครงสร้างไม่ได้
- จัดช่วงงานเบา งดอัปโหลด ลบ และ purge ระหว่างตรวจหากทำได้ เริ่มที่ concurrency 1–2 การอ่าน SHA-256 ใช้ CPU และแบนด์วิดท์ดิสก์ตามขนาดจริง อาจกระทบ latency และ cache ระบบ บน Windows อ่านเนื้อหาเทียบสองรอบเพราะเวลาแก้ไขอาจอัปเดตช้า
- เครื่องมือไม่สร้างไฟล์ ไม่ย้าย ไม่ลบ ไม่แก้ข้อมูล โควตา หรือ schema การอ่านอาจทำให้ระบบปฏิบัติการปรับ atime ได้

## คำสั่ง

ใช้ Bash และกำหนด `REPORT_DIR` เป็น absolute path ของไดเรกทอรีส่วนตัวที่มีอยู่แล้วนอก storage, repository และ web root ใช้ชื่อใหม่แต่ละครั้ง ห้ามส่ง manifest เข้า log ส่วนกลางหรือแนบใน PR

```sh
umask 077
set -C
npm run --silent diagnostics:storage-repair-plan -- --policy=A2 --format=json --batch-size=100 --concurrency=2 --output=summary > "${REPORT_DIR:?}/a2-summary.json"
echo "$?"
npm run --silent diagnostics:storage-repair-plan -- --policy=A2 --format=json --batch-size=100 --concurrency=2 --output=manifest > "${REPORT_DIR:?}/a2-private.json"
echo "$?"
```

ตรวจ exit code และ JSON ของแต่ละรอบก่อนใช้ผลต่อ ค่า 1 เป็นผลปกติเมื่อมีข้อเสนอ ระวัง shell ที่เปิด `set -e` อ่าน stdout เป็น JSON และแยก stderr ไว้สำหรับข้อความสถานะ
หากต้องการตรวจบัญชีเดียว ให้แทน 42 ด้วยเลขบัญชีที่อนุญาต ตัวกรองยังอ่านทุกบัญชีและตรวจ path ร่วมทั่วระบบ

```sh
npm run --silent diagnostics:storage-repair-plan -- --policy=A2 --user-id=42 --output=manifest --concurrency=1 > "${REPORT_DIR:?}/a2-account.json"
```

| ตัวเลือก | ความหมาย |
| --- | --- |
| --policy=A2 | ต้องระบุ ยอมรับนโยบายนี้เท่านั้น |
| --output=summary หรือ --output=manifest | ค่าเริ่มต้นเป็นยอดรวมที่ตัดข้อมูลระบุตัวบุคคลออก ส่วน manifest เป็นข้อมูลจำกัดสิทธิ์ ไม่มีการสุ่มหรือตัดรายการ |
| --format=json | รูปแบบเดียวและเป็นค่าเริ่มต้น |
| --batch-size | จำนวนแถวต่อหน้า 1–1000 ค่าเริ่มต้น 100 |
| --concurrency | จำนวนงานอ่านพร้อมกัน 1–8 ค่าเริ่มต้น 2 |
| --storage-root | absolute path ค่าเริ่มต้นคือ storage ใต้ working directory |
| --user-id | 1–2147483647 หากไม่พบบัญชีจะหยุดด้วย ACCOUNT_NOT_FOUND |
| --help | ใช้เดี่ยว ๆ เพื่อดูวิธีเรียก |

ใช้รูปแบบ `--ชื่อ=ค่า` ห้ามระบุซ้ำ ไม่มีตัวเลือกเขียนไฟล์หรือสั่งซ่อม

## การอ่านผล

| Exit | การตัดสินใจ |
| --- | --- |
| 0 | ตรวจครบ NO_CHANGE และไม่มีสิ่งต้องทบทวน |
| 1 | ตรวจครบ มีข้อเสนอ REVIEWABLE_A2_PROPOSAL หรือ BLOCKED หรือพบรายการที่ผูกบัญชีไม่ได้หรือไฟล์เข้าเกณฑ์ตรวจสอบทั่วระบบ แม้บัญชีที่เลือกเป็น NO_CHANGE |
| 2 | พารามิเตอร์ สิทธิ์ การอ่าน หรือหลักฐานไม่พร้อม อาจไม่มี JSON หรือเป็น INCOMPLETE ไม่มีแผนใช้งาน ให้ทิ้งผลที่ขาดตอน |

ตัวอย่างบางฟิลด์จากข้อมูลจำลอง

```json
{"schemaVersion":1,"complete":true,"status":"REVIEWABLE_A2_PROPOSAL","businessApprovalRequired":true,"automaticRepairAllowed":false,"exitCode":1}
```

ตัวอย่างเมื่อข้อมูลเจ้าของโครงการขัดกัน แม้เลือกดูเพียงบัญชีเดียว

```json
{"complete":false,"status":"INCOMPLETE","blockingReasons":["INCONSISTENT_PROJECT_OWNER"],"orphanCandidates":null,"recentUnreferencedCount":null,"planDigest":null,"exitCode":2}
```

## ขอบเขตการตรวจและการแสดงผล

ตรวจ `coverage` ทั้งระบบก่อนเสมอ เครื่องมือตรวจเจ้าของของทุกโครงการข้ามหน้า ข้ามผู้ส่ง และระหว่างไฟล์แนบกับไฟล์หลักก่อนกรองบัญชี หากโครงการเดียวกันมีเจ้าของต่างกัน หรือบางแถวพบเจ้าของและบางแถวไม่พบ จะคืน INCONSISTENT_PROJECT_OWNER และระงับแผนทั้งรอบ หากไม่พบโครงการนั้นทุกแถวจะบล็อกบัญชีที่เกี่ยวข้องด้วย MISSING_PROJECT ไฟล์ที่ไม่มี projectId ตั้งแต่ต้นไม่เข้ากฎนี้ เจ้าของโครงการต่างจากผู้อัปโหลดได้

เมื่อหลักฐานครบ `status`, `blockingReasons`, `selectedAccounts`, `selectedReferences`, `blockedAccounts`, `proposals` และ `totals` ใช้ขอบเขตที่เลือก ส่วน `globalAccounts` และ `globalReferences` นับทั้งระบบ
ดู `globalUnattributedCount` และ `globalUnattributedReasons` สำหรับจำนวนและรหัสเหตุทั่วระบบ เช่น MISSING_OWNER หรือ MISSING_PARENT รายการที่ไม่เกี่ยวข้องไม่บล็อกข้อเสนอเฉพาะบัญชี แต่ยังทำให้ได้ exit 1
manifest เต็มรวมรายละเอียดใน `unattributed` และนับใน selectedReferences เมื่อกรองบัญชีจะให้รายการนี้ว่าง หากมี path ร่วม จะยังแสดงชนิดและรหัสสมาชิกภายนอกใน groups เพื่ออธิบายเหตุที่บล็อกบัญชี ห้ามตีความว่าไฟล์ร่วมสามารถแยกได้เมื่อไม่เห็นบัญชีอื่น
หาก path ไม่ถูกต้องหรือการตรวจซ้ำล้มเหลวแม้อยู่นอกบัญชีที่เลือก จะคืน exit 2 ทั้งรอบ

ตรวจ `blockingReasons` ก่อนดู `accounts` สถานะ BLOCKED ของรายงานอาจมีบัญชีอื่นที่ตรวจทานได้ บัญชีที่ติดเหตุจะไม่มี after หรือข้อเสนอแก้บางรายการ
ตัวเลขจำลองยังแสดงได้ถ้าคำนวณได้ ค่า null คือไม่ทราบ แยกยอดส่วนที่ทราบใน knownAccountsSubtotal และ knownUsageSubtotalBytes ห้ามแทนด้วยศูนย์ ปริมาณไบต์เป็นสตริงฐานสิบ

- recordedBytes คือยอดที่บันทึกในบัญชีผู้อัปโหลด logicalBytes รวม metadata ปัจจุบันทุก reference ที่ยังคิดโควตา รวมงานลบที่ยังไม่เสร็จ ยกเว้น deleted ส่วน distinctReferencedPhysicalBytes นับขนาดบนดิสก์ครั้งเดียวต่อ path
- A2 คิดขนาดจริงต่อ reference ใหม่ทั้งบัญชี รวมรายการ NO_CHANGE ไม่ย้ายภาระไปเจ้าของโครงการ ตรวจ proposedRecordedBytes, deltaBytes เทียบยอดบันทึก, proposedRemainingBytes, proposedPercent และ overLimit กับ quotaLimitBytes
- CORRECT_PRIMARY_METADATA เสนอเปลี่ยนศูนย์เป็นขนาดจริงที่มากกว่าศูนย์ การจองในอดีตยังพิสูจน์ไม่ได้ ตัวเลขที่ตรงเฉพาะรายการมีหลักฐานรองรับอาจอธิบายส่วนต่างของไฟล์แนบเก่าได้ ดู historicalReservationEvidence ประกอบ
- ใน groups ตรวจ members และ originalPrimaryId ต้องเป็นไฟล์หลักหนึ่งรายการกับไฟล์แนบหนึ่งรายการที่ active ในบัญชีและโครงการเดียวกัน เทียบ pathSha256 และ contentSha256 ต้นฉบับคงอยู่ ตรวจ before และ after ของ COPY_ATTACHMENT_TO_INDEPENDENT_PATH ว่า parentFileId ไม่เปลี่ยน แม้ต่างจาก sourcePrimaryId ค่า copyId เป็นรหัสเสนอเท่านั้น ยังไม่จองชื่อปลายทาง จึงให้ pathSha256 หลังแยกเป็น null ตรวจ additionalCopyBytes เพิ่มครั้งเดียวต่อสำเนา
- ตัวเลขไฟล์ที่ไม่พบการอ้างอิงเป็นของทั้งระบบเสมอ แม้กรองบัญชี ใช้เกณฑ์จาก inventory รอบเดียวกัน `orphanCandidates` นับเฉพาะไฟล์ที่เปลี่ยนล่าสุดเกิน 24 ชั่วโมง ส่วน `recentUnreferencedCount` นับไฟล์ที่ใหม่กว่าหรือเท่ากับจุดตัด ซึ่งอาจอยู่ระหว่างเผยแพร่ การพบเฉพาะไฟล์ใหม่ยังคง exit 0 หากไม่มีเหตุอื่น
- เมื่อผลเป็น INCOMPLETE ทั้งสองค่าจะเป็น null เช่น อ่านหน้าไม่ครบ สำรวจไดเรกทอรีไม่สำเร็จ เกินขีดจำกัด หรือพบการอ้างอิงใหม่ขณะตรวจซ้ำ เหตุทางธุรกิจที่ตรวจพบครบยังแสดงจำนวนได้ ทั้งสองประเภทไม่ได้พิสูจน์ว่าไม่มีการใช้งาน จึงไม่เสนอการซ่อมหรือลบ

## เหตุที่ต้องหยุด

| รหัสตัวอย่าง | สิ่งที่ต้องตรวจ |
| --- | --- |
| UNEXPLAINED_BALANCE, UNKNOWN_BALANCE, OVER_QUOTA | ประวัติการจองและเพดานโควตา ต้องตัดสินใจก่อน |
| UNSUPPORTED_SHARING, MISSING_PROJECT, MISSING_PARENT, MISSING_OWNER | ความสัมพันธ์หรือสิทธิ์ไม่ชัด ห้ามเลือกเจ้าของเอง |
| PENDING_DELETION, UNEXPECTED_LIFECYCLE, ACCOUNT_NOT_ACTIVE, ATTACHMENT_LIMIT | ตรวจงานลบและสถานะบัญชีตามคู่มือเดิม |
| EMPTY_SOURCE, NONZERO_SIZE_MISMATCH, MISSING_ACTIVE_FILE, UNRESOLVED_RECORDS | ตรวจหลักฐานรายไฟล์และสำรองข้อมูล ไม่ปรับขนาดอัตโนมัติ |
| EVIDENCE_CHANGED, INCONSISTENT_PARENT, CHECKSUM_FAILED, SOURCE_DISAPPEARED | ข้อมูลไม่คงที่หรืออ่านไม่ครบ ให้ตรวจสาเหตุแล้วเก็บใหม่ทั้งรอบ |
| INCOMPLETE_EVIDENCE, INVALID_STORAGE_PATH, HARD_LINK_AMBIGUITY, AMBIGUOUS_IDENTITY, UNREADABLE_FILE, capacity | ตรวจ mount สิทธิ์ ชื่อซ้ำ ลิงก์ และขีดจำกัด 250000 รายการต่อชุดที่ติดตาม ห้ามใช้ตัวกรองเพื่อข้ามปัญหา |

## เปรียบเทียบ manifest

ยังใช้ schemaVersion 1 เพราะเป็นการแก้สัญญาก่อนเผยแพร่ครั้งแรก ให้สร้างผลใหม่เพื่อเปรียบเทียบ digest หลังการแก้ไข รุ่นนี้ระบุ plannerVersion นโยบาย ขอบเขต requestedUserId หลักฐานแถว rowSha256 สถานะบัญชี ยอดและ references ก่อนและหลัง รวมรายการที่ไม่เปลี่ยน และ unattributed ที่ผูกบัญชีไม่ได้
pathSha256 ใช้ path ที่ normalize แล้ว ส่วน contentSha256 อ่านเนื้อหาจริงเฉพาะต้นทางที่เกี่ยวข้อง ตรวจ device/inode จำนวนลิงก์ ขนาด mtimeNs และ ctimeNs ของ handle และ path รอบการอ่าน นับไบต์แล้วอ่านฐานข้อมูลและ metadata ซ้ำ

เทียบ planDigest ของขอบเขตเดียวกัน คำนวณ SHA-256 บน JSON UTF-8 แบบไม่เว้นช่องของ manifest เต็ม ตัด generatedAt และ planDigest ออก เรียงชื่อ key ทุกระดับตาม UTF-16 ของ JavaScript เรียงบัญชีตามเลข id ไฟล์หลักก่อนไฟล์แนบแล้วตามเลข id กลุ่มตาม pathSha256 และรหัสเหตุตามตัวอักษร คงลำดับ array ที่เผยแพร่ ไม่มี batch size, concurrency หรือรูปแบบแสดงผลใน digest
หากค่าต่างกันให้เปรียบเทียบกลุ่ม ยอด ความสัมพันธ์ และหลักฐานต้นทางใหม่ ห้ามรวมผลต่างรอบ แม้ค่าตรงกันก็ไม่ใช่ลายเซ็นหรือการอนุมัติ

ฐานข้อมูลและดิสก์ไม่มี snapshot ร่วม การสลับไดเรกทอรีชั่วคราว การแก้แล้วเปลี่ยนกลับ ข้อจำกัดความละเอียดเวลา หรือการเปลี่ยนหลังตรวจรายการสุดท้ายอาจตรวจไม่พบ O_NOFOLLOW ช่วยเฉพาะองค์ประกอบสุดท้ายเมื่อระบบรองรับ PR8 ต้องได้รับอนุญาตแยกและตรวจเงื่อนไขทั้งหมดใหม่ก่อนใช้งานใด ๆ
